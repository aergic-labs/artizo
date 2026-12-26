/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Attach to Running Container workflow.
 *
 * Lists running containers, user selects one, installs the server, then
 * connects with attached-container authority. Persists attach configuration
 * to `~/.config/artizo/attachConfigs/<container-name>.json`
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { BRAND, BRAND_PREFIX } from "../utils/constants";
import type { WorkflowDependencies, WorkflowUI } from "./types";
import {
  buildAuthorityAndOpen,
  throwIfCancelled,
  CancelledError,
} from "./postLaunch";
import { getDockerPath } from "../docker/execPolicy.js";
import { getActiveExecServer } from "../remote/execServerCache";
import { readConfigFileBuffer } from "../config/configFileIO";

/**
 * Information about a running container for selection.
 */
export interface RunningContainer {
  id: string;
  name: string;
  image: string;
  status: string;
}

/**
 * Persisted attach configuration for a container.
 */
export interface AttachConfig {
  containerName: string;
  containerId: string;
  workspaceFolder?: string;
  remoteUser?: string;
  extensions?: string[];
  settings?: Record<string, unknown>;
}

/**
 * Extended UI interface for the attach workflow.
 */
export interface AttachToContainerUI extends WorkflowUI {
  pickContainer(
    containers: RunningContainer[],
  ): Promise<RunningContainer | undefined>;
}

/**
 * Dependencies for listing containers (uses docker CLI directly).
 */
export interface DockerListDependency {
  listRunningContainers(): Promise<RunningContainer[]>;
}

/**
 * Attach configs belong to the machine that owns Docker. artizo is UI-only, so
 * on an SSH host that is the remote side: the config has to follow the host,
 * not the apex. Returns undefined when there is no ExecServer.
 */
async function remoteAttachConfigDir(): Promise<string | undefined> {
  const execServer = getActiveExecServer();
  if (!execServer?.fs) return undefined;
  const home = (await execServer.env?.())?.env.HOME;
  return home ? path.posix.join(home, ".config", "artizo", "attachConfigs") : undefined;
}

function localAttachConfigDir(): string {
  return path.join(os.homedir(), ".config", "artizo", "attachConfigs");
}

export async function getAttachConfigDir(): Promise<string> {
  return (await remoteAttachConfigDir()) ?? localAttachConfigDir();
}

function attachConfigFileName(containerName: string): string {
  // Sanitize container name for use as filename
  const safeName = containerName.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${safeName}.json`;
}

export async function getAttachConfigPath(
  containerName: string,
): Promise<string> {
  const remoteDir = await remoteAttachConfigDir();
  return remoteDir
    ? path.posix.join(remoteDir, attachConfigFileName(containerName))
    : path.join(localAttachConfigDir(), attachConfigFileName(containerName));
}

export async function loadAttachConfig(
  containerName: string,
): Promise<AttachConfig | null> {
  try {
    const content = await readConfigFileBuffer(
      await getAttachConfigPath(containerName),
    );
    return JSON.parse(content.toString("utf-8")) as AttachConfig;
  } catch {
    return null;
  }
}

export async function saveAttachConfig(config: AttachConfig): Promise<void> {
  const body = JSON.stringify(config, null, 2);
  const execServer = getActiveExecServer();

  if (execServer?.fs) {
    const remoteDir = await remoteAttachConfigDir();
    if (!remoteDir) {
      throw new Error(
        "ExecServer did not report HOME; cannot save remote attach config.",
      );
    }
    await execServer.fs.mkdirp(remoteDir);
    const { stream, done } = await execServer.fs.write(
      path.posix.join(remoteDir, attachConfigFileName(config.containerName)),
    );
    stream.write(new Uint8Array(Buffer.from(body, "utf-8")));
    stream.end();
    await done;
    return;
  }

  const configDir = localAttachConfigDir();
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, attachConfigFileName(config.containerName)),
    body,
    "utf-8",
  );
}

/**
 * Parameters for the attach-to-container workflow.
 */
export interface AttachToContainerParams {
  /** Pre-selected container ID. If not provided, user picks from list. */
  containerId?: string;
  /** Open the container in a new window instead of reusing the current one. */
  forceNewWindow?: boolean;
}

/**
 * Attach to a running container: list, select, install server, connect,
 * and persist the attach configuration.
 */
export async function attachToContainer(
  deps: WorkflowDependencies,
  ui: AttachToContainerUI,
  docker: DockerListDependency,
  params: AttachToContainerParams,
): Promise<void> {
  const forceNewWindow = params.forceNewWindow ?? false;
  const { serverManager, gitConfigCopier } = deps;

  try {
    let selectedContainer: RunningContainer | undefined;

    if (params.containerId) {
      // Pre-selected: inspect to get the real container name. Using the raw
      // ID as the name would persist the attach config under a key that never
      // matches an attach-by-name flow, so the two flows never share a config.
      try {
        const { dockerInspect } = await import("../utils/dockerUtils.js");
        const info = await dockerInspect(params.containerId, {
          dockerPath: getDockerPath(),
        });
        selectedContainer = {
          id: params.containerId,
          name: info.name || params.containerId,
          image: info.config.image,
          status: info.state.status,
        };
      } catch {
        // Inspect failed (container gone, docker unavailable). Fall back to
        // the ID so the user still gets a useful error from the start step.
        selectedContainer = {
          id: params.containerId,
          name: params.containerId,
          image: "",
          status: "running",
        };
      }
    } else {
      const containers = await docker.listRunningContainers();

      if (containers.length === 0) {
        await ui.showInfo(`${BRAND_PREFIX} No running containers found.`);
        return;
      }

      selectedContainer = await ui.pickContainer(containers);
      if (!selectedContainer) {
        return;
      }
    }

    const existingConfig = await loadAttachConfig(selectedContainer.name);
    const workspaceFolder = existingConfig?.workspaceFolder ?? "/";

    // Captured from the progress callback so we can build the authority
    // with the server port + installPath + connectionToken afterwards.
    let serverPort = 0;
    let serverInstallPath = "";
    let serverConnectionToken: string | undefined;

    await ui.showProgress(
      `${BRAND}: Attaching to Container`,
      async (progress, token) => {
        progress.report({ message: "Ensuring server is installed..." });
        throwIfCancelled(token);

        await serverManager.ensureInstalled(selectedContainer!.id, existingConfig?.remoteUser);
        throwIfCancelled(token);

        // Resolve remoteUser via preflight (cached from ensureInstalled).
        // Falls back to undefined if the user doesn't exist.
        const attachRemoteUser =
          await serverManager.preflightRemoteUser(selectedContainer!.id, existingConfig?.remoteUser);
        throwIfCancelled(token);

        // Install extensions declared in the attach config (if any).
        // Downloads on the host, then docker cp + unzip into the
        // server's extensions directory.
        if (
          existingConfig?.extensions &&
          existingConfig.extensions.length > 0
        ) {
          progress.report({ message: "Installing extensions..." });
          await deps.extensionInstaller.installExtensions(
            selectedContainer!.id,
            existingConfig.extensions,
            attachRemoteUser,
          );
          throwIfCancelled(token);
        }

        const serverInfo = await serverManager.start(selectedContainer!.id, attachRemoteUser);
        serverPort = serverInfo.port;
        serverInstallPath = serverInfo.installPath;
        serverConnectionToken = serverInfo.connectionToken;
        throwIfCancelled(token);

        await gitConfigCopier.copyGitConfig(selectedContainer!.id, undefined, attachRemoteUser);
        throwIfCancelled(token);
      },
    );

    const attachConfig: AttachConfig = {
      containerName: selectedContainer.name,
      containerId: selectedContainer.id,
      workspaceFolder,
      ...(existingConfig?.remoteUser && {
        remoteUser: existingConfig.remoteUser,
      }),
      ...(existingConfig?.extensions && {
        extensions: existingConfig.extensions,
      }),
      ...(existingConfig?.settings && { settings: existingConfig.settings }),
    };
    await saveAttachConfig(attachConfig);

    // Build the container authority. For a devcontainer over SSH
    // (workspace-side on the SSH host), this starts the relay daemon and
    // encodes a proxy payload so the apex host can reach the container
    // through an ssh -L tunnel. Otherwise it emits a plain
    // attached-container+<name> authority.
    //
    // The name, not the id: a replaced container keeps its name and gets a new
    // id, so re-attaching to the same workspace must find it by name (#22).
    // Docker accepts either, so existing authorities that carry an id still
    // resolve.
    await buildAuthorityAndOpen({
      deps,
      ui,
      scheme: "attached-container",
      id: selectedContainer.name || selectedContainer.id,
      containerId: selectedContainer.id,
      containerPort: serverPort,
      installPath: serverInstallPath,
      connectionToken: serverConnectionToken,
      workspaceFolder,
      workspacePath: workspaceFolder,
      // URI path must start with / and use forward slashes
      uriPath: workspaceFolder.startsWith("/")
        ? workspaceFolder
        : "/" + workspaceFolder.replace(/\\/g, "/"),
      windowOptions: forceNewWindow
        ? { forceNewWindow: true }
        : { forceReuseWindow: true },
    });
  } catch (err: unknown) {
    const error = err instanceof Error ? err : new Error(String(err));

    if (error instanceof CancelledError) {
      return;
    }

    const action = await ui.showError(
      `${BRAND_PREFIX} Failed to attach to container: ${error.message}`,
      "Retry",
      "Cancel",
    );

    if (action === "Retry") {
      return attachToContainer(deps, ui, docker, params);
    }

    throw error;
  }
}
