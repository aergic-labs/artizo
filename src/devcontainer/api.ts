/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Devcontainer API: direct programmatic access to the vendored CLI.
 *
 * The vendored CLI is loaded in-process via require(). Under
 * extensionKind ["workspace","ui"], the activating side always has Docker
 * locally, so there is no remote-dispatch path - the CLI runs wherever
 * the extension runs.
 */

import { ProvisionFailedError } from "./provisionError";
import { withRemoteCliHost } from "../remote/cliHostInjection";
import { getLogger } from "../utils/logger";

let _vendor: any;
let _vendorError: Error | undefined;

function vendor(): any {
  if (!_vendor) {
    // Intentional dynamic require: the vendored CLI is a large in-process
    // module loaded lazily on first use (not at import time), and is not an
    // ES module. A static import would eagerly pull it into activation.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      _vendor = require("../../vendor/devcontainers-cli/src/spec-node/devContainers");
      _vendorError = undefined;
    } catch (err: unknown) {
      // Reset so a later call can retry (e.g. after the user installs a
      // missing native dep). Without this, the first failure poisons the
      // lazy-load cache forever and surfaces raw loader errors on every call.
      _vendor = undefined;
      _vendorError = err instanceof Error ? err : new Error(String(err));
      throw new Error(
        `Vendored devcontainers CLI failed to load: ${_vendorError.message}`,
      );
    }
  }
  return _vendor;
}

export async function launch(
  options: ProvisionOptions,
  providedIdLabels: string[] | undefined,
  disposables: (() => Promise<unknown> | undefined)[],
): Promise<any> {
  // Remote tier: run the CLI against the SSH host via an injected CLIHost.
  // Local tier: withRemoteCliHost is a passthrough (no ExecServer).
  getLogger().info(
    `[launch] cwd=${options.workspaceFolder} configFile=${options.configFile?.toString() ?? "(none)"} override=${options.overrideConfigFile?.toString() ?? "(none)"}`,
  );
  // Setting artizo.useLegacyBuilder: the legacy Docker builder reads
  // Dockerfiles client side and ignores BuildKit build contexts, so disable
  // BuildKit for the CLI and for the Docker processes it spawns.
  const legacyBuilder = isLegacyBuilderEnabled();
  const effective = applyLegacyBuilder(options, legacyBuilder);
  const envOverrides = legacyBuilder
    ? ({ DOCKER_BUILDKIT: "0" } as NodeJS.ProcessEnv)
    : undefined;
  // The local CLI host takes its env from process.env, so scope the override
  // to this call. Remote hosts get it via the injected host instead.
  const previousBuildkit = process.env.DOCKER_BUILDKIT;
  if (envOverrides) {
    process.env.DOCKER_BUILDKIT = "0";
  }
  try {
    return await withRemoteCliHost(
      options.workspaceFolder,
      () => vendor().launch(effective, providedIdLabels, disposables),
      envOverrides,
    );
  } finally {
    if (envOverrides) {
      if (previousBuildkit === undefined) {
        delete process.env.DOCKER_BUILDKIT;
      } else {
        process.env.DOCKER_BUILDKIT = previousBuildkit;
      }
    }
  }
}

export function applyLegacyBuilder(
  options: ProvisionOptions,
  legacy: boolean,
): ProvisionOptions {
  return legacy ? { ...options, useBuildKit: "never" } : options;
}

/**
 * Build the human-readable provision failure text. Prefers the underlying
 * cause (ContainerError.message) over the generic description, and appends
 * docker cmd/cmdOutput/stderr/stdout when present. Exported for tests.
 */
export function formatProvisionFailure(
  err: unknown,
  failureMessage: string,
): string {
  const orig = (err as any)?.originalError;
  const description = (err as any)?.description as string | undefined;
  const message = err instanceof Error ? err.message : String(err);
  const head =
    description && description !== message
      ? `${description}: ${message}`
      : message;
  const cmd = orig?.cmd
    ? `\n[cmd] ${Array.isArray(orig.cmd) ? orig.cmd.join(" ") : orig.cmd}`
    : "";
  const cmdOutput = orig?.cmdOutput
    ? `\n[cmdOutput]\n${String(orig.cmdOutput)}`
    : "";
  const stderr = orig?.stderr ? `\n[stderr]\n${String(orig.stderr)}` : "";
  const stdout = orig?.stdout ? `\n[stdout]\n${String(orig.stdout)}` : "";
  const text = `${failureMessage}: ${head}${cmd}${cmdOutput}${stderr}${stdout}`;
  return text + composeFsReadHint(text);
}

/**
 * Docker Compose may refuse to read a Dockerfile outside the build context
 * (the feature-extended Dockerfile the CLI generates in its cache). Compose
 * spends this as "additional privileges requested: pass --allow=fs.read=...",
 * which says nothing actionable to a user. Append the two fixes.
 */
function composeFsReadHint(text: string): string {
  if (!/additional privileges requested/i.test(text)) return "";
  if (!/fs\.read/i.test(text)) return "";
  return (
    "\n[hint] Docker Compose blocked reading a generated Dockerfile outside the build context. " +
    "Update Docker Compose, or set artizo.useLegacyBuilder to true, then rebuild."
  );
}

/**
 * Run a provision (`launch`) and normalize failures to ProvisionFailedError,
 * carrying the devcontainer.json path.
 */
export async function launchProvision(
  options: ProvisionOptions,
  configPath: string | null | undefined,
  failureMessage = "Build failed",
  idLabels?: string[],
): Promise<any> {
  try {
    return await launch(options, idLabels, []);
  } catch (err: unknown) {
    // The original stack rides on the ProvisionFailedError so commandRunner
    // writes it to the build log TTY and the file appender.
    throw new ProvisionFailedError(
      formatProvisionFailure(err, failureMessage),
      configPath ?? undefined,
      err,
    );
  }
}

// ---------------------------------------------------------------------------
// Options defaults
// ---------------------------------------------------------------------------

export interface ProvisionOptions {
  workspaceFolder: string;
  log: (text: string) => void;
  [key: string]: unknown;
}

// Runtime kind + path come from execPolicy live. getDockerPath() reads
// the setting on every call; isWslcRuntime() reflects the activation-time
// probe (re-run on config change). wslc has no buildx subcommand, so
// withDefaults forces useBuildKit 'never' for wslc to skip the vendored
// CLI's `<dockerPath> buildx version` probe (exits 1, dumps ~35 help lines).
import { getDockerPath, isLegacyBuilderEnabled, isWslcRuntime } from "../docker/execPolicy.js";

const defaults: Record<string, unknown> = {
  logLevel: 1,
  logFormat: "json",
  defaultUserEnvProbe: "loginInteractiveShell",
  removeExistingContainer: false,
  buildNoCache: false,
  expectExistingContainer: false,
  postCreateEnabled: true,
  skipNonBlocking: false,
  prebuild: false,
  additionalMounts: [],
  updateRemoteUserUIDDefault: "on",
  remoteEnv: {},
  additionalCacheFroms: [],
  useBuildKit: "auto",
  buildxPush: false,
  additionalLabels: [],
  additionalFeatures: {},
  skipFeatureAutoMapping: false,
  skipPostAttach: false,
  skipPersistingCustomizationsFromFeatures: false,
  omitConfigRemotEnvFromMetadata: false,
  dotfiles: { targetPath: "~/dotfiles" },
  noLockfile: false,
  frozenLockfile: false,
  omitSyntaxDirective: false,
  includeConfig: false,
  includeMergedConfig: false,
  // Deliberate divergence from the MS extension, which always passes
  // `--mount-workspace-git-root`. Mounting the git root drags the whole repo
  // (and worktrees) into the container and moves the workspace to
  // `/workspaces/<git-root>/<relative>`; mounting the workspace folder gives
  // `/workspaces/<basename>` and the same working result.
  // `containerWorkspacePath` (workflows/postLaunch.ts) relies on this being
  // false: changing it changes the container workspace path for every build.
  mountWorkspaceGitRoot: false,
  mountGitWorktreeCommonDir: false,
};

export function withDefaults(
  overrides: Partial<ProvisionOptions> & {
    workspaceFolder: string;
    log: ProvisionOptions["log"];
  },
): ProvisionOptions {
  // dockerPath + useBuildKit read live from execPolicy so setting changes
  // (toggle wslc, swap docker for podman) take effect without a reload.
  const runtimeDefaults =
    isWslcRuntime() ? { useBuildKit: "never" as const } : {};
  return {
    ...defaults,
    dockerPath: getDockerPath(),
    ...runtimeDefaults,
    ...overrides,
  };
}

/**
 * Read dotfiles config from VS Code settings. Returns an object suitable
 * for spreading into `withDefaults` overrides. When no repository is set,
 * returns an empty object - the CLI's built-in default (targetPath
 * "~/dotfiles") is used, and no dotfiles install runs.
 *
 * Decouples the settings read from the pure defaults logic so callers
 * that already import vscode can pass the config in without forcing
 * api.ts to depend on the vscode API.
 */
export function dotfilesFromConfig(
  config: { get<T>(section: string): T | undefined },
): Partial<Pick<ProvisionOptions, "dotfiles">> {
  const repository = config.get<string>("artizo.dotfiles.repository");
  if (!repository) return {};
  const installCommand = config.get<string>("artizo.dotfiles.installCommand");
  const targetPath = config.get<string>("artizo.dotfiles.targetPath");
  return {
    dotfiles: {
      repository,
      ...(installCommand ? { installCommand } : {}),
      targetPath: targetPath || "~/dotfiles",
    },
  };
}
