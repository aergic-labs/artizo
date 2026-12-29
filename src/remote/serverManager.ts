/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Server lifecycle manager for the remote extension host (REH) inside
 * dev containers.
 *
 * Path layout mirrors the official VS Code remote extension:
 *
 *   installRoot/serverDataFolderName/
 *   |-- bin/<reh-commit>/   <- installPath (tarball extracts here)
 *   |   |-- bin/<binaryName>
 *   |   |-- node
 *   |   |-- extensions/       <- built-ins (shipped in tarball)
 *   |   |-- product.json      <- REH's own product.json (commit source)
 *   |   `-- connection-token
 *   |-- extensions/           <- user-installed extensions
 *   `-- data/                 <- server user data (User, Machine, logs)
 *
 * The <reh-commit> is read from the extracted tarball's product.json,
 * NOT from the IDE's product.json. This matters when the REH commit
 * differs from the IDE commit (custom REH builds, vscode-oss using
 * vscodium REH, apex->remote-ssh->devcontainer chains where each hop
 * may have a different commit).
 */

import { randomBytes, randomUUID } from "node:crypto";
import { posix as pathPosix } from "node:path";
import * as vscode from "vscode";
import type { Host } from "../host/host";
import { type ProductInfo, buildServerDownloadUrl } from "./productInfo";
import { getPlatformAdapter } from "../platform";
import { getLogger } from "../utils/logger";
import { ExecutionTier, getTier } from "../host/state";
import { childPipes, dockerSpawn } from "../utils/dockerUtils";
import { getDockerPath } from "../docker/execPolicy.js";
import {
  parseShellFromGetent,
  probeUserEnv,
  type UserEnvProbe,
} from "./userEnvProbe";

import { BUNDLED_BUSYBOX_VERSION, ContainerBootstrap } from "./bootstrap";
import {
  buildMachineSettingsWriteScript,
  extractVscodeSettings,
  machineSettingsPaths,
  mergeMachineSettings,
  settingsHash,
} from "../config/machineSettings";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Validate a user value before it reaches `docker exec -u <value>`
 * or `docker run -u <value>`. The value is user-controlled (from
 * `devcontainer.json` `remoteUser` or `containerUser`) and passed as a
 * raw argv element. Without validation, values like `--privileged` or
 * `--user=root` could be interpreted by docker as flags rather than the
 * `-u` argument.
 *
 * Accepts:
 * - POSIX username: `^[a-z_][a-z0-9_-]*$` (IEEE Std 1003.1)
 * - Numeric uid: `^\d+$`
 * - Numeric uid:gid: `^\d+:\d+$`
 *
 * Rejects anything else, including empty strings, values starting
 * with `-`, and strings with shell metacharacters.
 */
export function isValidDockerUser(value: string): boolean {
  return /^[a-z_][a-z0-9_-]*$/.test(value) || /^\d+(:\d+)?$/.test(value);
}

export interface ServerInfo {
  commit: string;
  arch: string;
  installPath: string;
  port: number;
  connectionToken?: string;
  pid?: number;
}

export interface IServerManager {
  ensureInstalled(
    containerId: string,
    remoteUser?: string,
    onLog?: (text: string) => void,
  ): Promise<ServerInfo>;
  start(containerId: string, remoteUser?: string, config?: Record<string, unknown>): Promise<ServerInfo>;
  stop(containerId: string): Promise<void>;
  getStatus(containerId: string): Promise<ServerInfo | null>;
  getCompatibleVersion(): string;
  /**
   * Container-side directory for user-installed extensions.
   * Distinct from the server's built-in extensions (shipped in the
   * tarball under bin/<commit>/extensions/). The server discovers
   * this path itself via --server-data-dir; we do NOT pass
   * --extensions-dir.
   */
  getUserExtensionsDir(containerId: string): Promise<string>;
  /**
   * Container-side server install directory. The bundled node binary lives at
   * `<installPath>/node`. Optional so partial mocks stay valid.
   */
  getInstallPath?(containerId: string): Promise<string>;
  /**
   * Check if remoteUser exists in the container. Cached per container.
   * Returns the remoteUser if it exists (or is empty/numeric), undefined
   * if it doesn't (fallback to containerUser). When called without
   * remoteUser, returns the cached value from a prior call (if any).
   */
  preflightRemoteUser(containerId: string, remoteUser?: string): Promise<string | undefined>;
}

export function validateArch(unameArch: string): string {
  const trimmed = unameArch.trim();
  switch (trimmed) {
    case "x86_64":
      return "x64";
    case "aarch64":
    case "arm64":
      return "arm64";
    default:
      throw new Error(`Unsupported architecture: "${trimmed}"`);
  }
}

/** Maximum time (ms) to wait for the server to announce its listening port. */
const SERVER_START_TIMEOUT_MS = 30_000;

/** Polling interval (ms) when waiting for the server port announcement. */
const PORT_POLL_INTERVAL_MS = 250;

/** Min age (minutes) before a superseded install dir is pruned. Keeps a
 * concurrent window's fresh install from being removed by a later start(). */
const PRUNE_MIN_AGE_MIN = 24 * 60;

export function buildStartCommand(params: {
  installPath: string;
  binaryName: string;
  tokenFilePath: string;
  serverDataDir: string;
  telemetryLevel: string;
  logFile: string;
  pidFile: string;
}): string[] {
  const {
    installPath,
    binaryName,
    tokenFilePath,
    serverDataDir,
    telemetryLevel,
    logFile,
    pidFile,
  } = params;

  return [
    "sh",
    "-c",
    // PATH scoping: prepend /tmp/.artizo/bin only for the mkdir step that
    // needs our busybox on a stripped image. Restore the original PATH
    // before launching the server so the long-lived process (and the
    // integrated terminals, tasks, and debug adapters it parents) inherits
    // the user's real PATH, not our polyfill. Otherwise busybox tools
    // shadow system coreutils in the terminal (parallel of zygos issue #5:
    // BusyBox `readlink` lacks `-e` and clobbers coreutils `readlink -e`).
    //
    // `nohup` is invoked by absolute path from our busybox dir so it still
    // resolves on hosts that lack it; nohup does not modify PATH, so the
    // server still inherits the restored (user) PATH.
    //
    // --force-disable-user-env: the server's own env detection is disabled;
    // the probed login-shell env is injected via `docker exec --env`
    // (see ServerManager.start). This matches MS Remote-Containers.
    `__az_path=$PATH; export PATH=/tmp/.artizo/bin:$PATH; ` +
      `mkdir -m 700 -p "${installPath}" "${serverDataDir}"; ` +
      `export PATH=$__az_path; unset __az_path; ` +
      `/tmp/.artizo/bin/nohup "${installPath}/bin/${binaryName}" ` +
      `--host 127.0.0.1 ` +
      `--port 0 ` +
      `--connection-token-file "${tokenFilePath}" ` +
      `--server-data-dir "${serverDataDir}" ` +
      `--telemetry-level ${telemetryLevel} ` +
      `--accept-server-license-terms ` +
      `--force-disable-user-env ` +
      `--start-server ` +
      `> "${logFile}" 2>&1 & echo $! > "${pidFile}"`,
  ];
}

export type ProbeStatus =
  | "none"
  | "dead"
  | "noport"
  | "unresponsive"
  | "reuse";

export interface ProbeResult {
  status: ProbeStatus;
  pid?: string;
  port?: number;
}

/** Parse the probe script's stdout into a ProbeResult. Pure; exported for tests. */
export function parseProbeOutput(out: string): ProbeResult {
  const trimmed = out.trim();
  if (trimmed.startsWith("REUSE:")) {
    const [, pid, portStr] = trimmed.split(":");
    const port = parseInt(portStr, 10);
    if (pid && !isNaN(port) && port > 0) {
      return { status: "reuse", pid, port };
    }
    return { status: "none" };
  }
  if (trimmed.startsWith("DEAD:")) {
    return { status: "dead", pid: trimmed.slice(5) || undefined };
  }
  if (trimmed.startsWith("NOPORT:")) {
    return { status: "noport", pid: trimmed.slice(7) || undefined };
  }
  if (trimmed.startsWith("UNRESPONSIVE:")) {
    const [, pid, portStr] = trimmed.split(":");
    const port = parseInt(portStr, 10);
    return {
      status: "unresponsive",
      pid: pid || undefined,
      port: isNaN(port) ? undefined : port,
    };
  }
  return { status: "none" };
}

export interface ServerManagerOptions {
  dockerPath?: string;
  productInfo?: ProductInfo;
  telemetryLevel?: string;
  extensionPath?: string;
  host: Host;
  /** Remembers per-host auth-forwarding decisions. */
  globalState?: vscode.Memento;
}

/** Human-readable display label for an SSH authority string (modal copy only). */
function formatSshAuthorityLabel(authority: string): string {
  const plus = authority.indexOf("+");
  const raw = plus === -1 ? authority : authority.substring(plus + 1);
  if (raw.length > 0 && raw.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(raw)) {
    try {
      const decoded = Buffer.from(raw, "hex").toString("utf-8");
      const parsed = JSON.parse(decoded) as Record<string, unknown>;
      if (typeof parsed.hostName === "string" && parsed.hostName) {
        const user =
          typeof parsed.user === "string" && parsed.user
            ? `${parsed.user}@`
            : "";
        const port =
          typeof parsed.port === "number" && parsed.port !== 22
            ? `:${parsed.port}`
            : "";
        return `${user}${parsed.hostName}${port}`;
      }
    } catch {
      // Not a JSON-encoded SSH authority; fall through to raw.
    }
  }
  return raw || authority;
}

/**
 * Stable per-Docker-host key and human-readable label for auth-forwarding
 * consent. Local Docker tiers share `"local"`; SSH tiers key on the parent
 * SSH authority (never per container).
 */
export function resolveAuthHost(): { key: string; label: string } {
  const tier = getTier();
  let sshAuthority: string | undefined;
  if (tier.tier === ExecutionTier.RemoteSSH) {
    sshAuthority = tier.remoteAuthority;
  } else if (
    tier.tier === ExecutionTier.RemoteSSHDevContainer &&
    tier.remoteAuthority
  ) {
    const at = tier.remoteAuthority.indexOf("@");
    if (at !== -1) {
      sshAuthority = tier.remoteAuthority.substring(at + 1);
    }
  }
  if (!sshAuthority) {
    return { key: "local", label: "local Docker" };
  }
  return {
    key: sshAuthority,
    label: formatSshAuthorityLabel(sshAuthority),
  };
}

/** Server lifecycle manager implementation. */
export class ServerManager implements IServerManager {
  private readonly dockerPathOverride: string | undefined;
  private readonly host: Host;
  private readonly productInfo: ProductInfo;
  private readonly telemetryLevel: string;
  private readonly bootstrap: ContainerBootstrap | null;
  private readonly globalState: vscode.Memento | undefined;

  /**
   * Cached REH commit, resolved from the extracted tarball's product.json.
   * Set after installServer() completes, or after resolveServerCommit()
   * discovers an existing install via glob. Falls back to the IDE's
   * product.json commit when no install exists yet.
   */
  private resolvedCommit: string | undefined;
  /** Cached container arch. Avoids re-running `uname -m` on every start. */
  private resolvedArch: string | undefined;
  /**
   * Cached remoteUser preflight result per container: { user, exists, shell }.
   * `shell` is parsed from `getent passwd` field 7 - no extra round-trip.
   */
  private remoteUserChecked = new Map<
    string,
    { user: string; exists: boolean; shell?: string }
  >();
  /** Container PATH captured by `probeContainer` (5th field). For `mergePaths`. */
  private probedContainerPath: string | undefined;

  constructor(options: ServerManagerOptions) {
    this.dockerPathOverride = options?.dockerPath;
    this.host = options.host;
    this.productInfo = options?.productInfo ?? {
      commit: "unknown",
      quality: "stable",
      version: "",
      release: "unknown",
      serverApplicationName: "server",
      serverDataFolderName: ".server",
      verifyChecksum: false,
      onNoChecksum: "warn",
    };
    this.telemetryLevel = options?.telemetryLevel ?? "off";
    this.globalState = options?.globalState;
    this.bootstrap = options?.extensionPath
      ? new ContainerBootstrap({
          dockerPath: this.dockerPathOverride,
          extensionPath: options.extensionPath,
        })
      : null;
  }

  getCompatibleVersion(): string {
    return this.productInfo.commit;
  }

  /**
   * Decide whether to copy the IDE's sign-in credentials into the container.
   *
   * `artizo.forwardAuthToken` is "prompt" (default), "always", "never", or a
   * legacy boolean. "prompt" asks once per remote host and remembers the
   * answer: the files stay on the host after disconnect, so the question is
   * worth asking exactly once.
   */
  private async resolveAuthFiles(
    adapter: Awaited<ReturnType<typeof getPlatformAdapter>>,
  ): Promise<{ path: string; content: string }[]> {
    if (!adapter.readAuthFiles) return [];

    const setting = vscode.workspace
      .getConfiguration("artizo")
      .get<string | boolean>("forwardAuthToken", "prompt");
    if (setting === false || setting === "never") {
      getLogger().info("[install] auth files not forwarded (setting is off)");
      return [];
    }
    if (setting === true || setting === "always") {
      return adapter.readAuthFiles?.() ?? [];
    }

    const files = adapter.readAuthFiles?.() ?? [];
    if (files.length === 0) return [];

    const host = resolveAuthHost();
    const stateKey = "artizo.forwardAuthTokenHosts";
    const remembered =
      this.globalState?.get<Record<string, "allow" | "deny">>(stateKey) ?? {};
    if (remembered[host.key] === "allow") return files;
    if (remembered[host.key] === "deny") return [];

    const choice = await vscode.window.showInformationMessage(
      `Copy your IDE sign-in credentials (${files
        .map((f) => f.path)
        .join(", ")}) to ${host.label}? These files stay in the container after you disconnect.`,
      { modal: true },
      "Allow for This Host",
      "Deny for This Host",
    );
    if (choice === undefined) return [];
    const decision = choice === "Allow for This Host" ? "allow" : "deny";
    await this.globalState?.update(stateKey, {
      ...remembered,
      [host.key]: decision,
    });
    return decision === "allow" ? files : [];
  }

  /**
   * Uses /tmp because it is mandated by FHS, always writable (sticky bit 1777),
   * and works regardless of whether the container runs as root or a non-root user.
   * This avoids fragile home-directory detection across diverse container images.
   */
  async getServerInstallRoot(_containerId: string): Promise<string> {
    getLogger().debug(`[install] getServerInstallRoot...`);
    const adapter = await getPlatformAdapter();
    return adapter.getServerInstallRoot?.() ?? "/tmp";
  }

  /**
   * The server data directory, passed to the server via --server-data-dir.
   * This is installRoot/serverDataFolderName, the root that
   * contains bin/, extensions/, data/, etc. Matches the official
   * extension's tp() (serverDataFolder) and MW() (--server-data-dir).
   */
  private getServerDataDir(installRoot: string): string {
    return pathPosix.join(
      installRoot,
      this.productInfo.serverDataFolderName,
    );
  }

  /**
   * Directory where the REH tarball is extracted (the server binary,
   * node, built-in extensions, and product.json all live here).
   *
   * serverDataDir/bin/<commit> matches the official extension's
   * convention. The commit is the IDE's commit (product.json commit
   * is patched to match after extraction when it differs).
   */
  getInstallPathWithRoot(installRoot: string, commit: string): string {
    return pathPosix.join(
      this.getServerDataDir(installRoot),
      "bin",
      commit,
    );
  }

  private getTokenFilePath(installRoot: string, commit: string): string {
    return pathPosix.join(
      this.getInstallPathWithRoot(installRoot, commit),
      "connection-token",
    );
  }

  /**
   * Container-side directory for user-installed extensions.
   *
   * serverDataDir/extensions matches the official extension's
   * NW() function. Distinct from built-in extensions at
   * installPath/extensions (inside bin/<commit>/). The server
   * discovers this path itself via --server-data-dir; we do NOT pass
   * --extensions-dir.
   */
  getUserExtensionsDir(containerId: string): Promise<string> {
    return this.getServerInstallRoot(containerId).then((installRoot) =>
      pathPosix.join(this.getServerDataDir(installRoot), "extensions"),
    );
  }

  /**
   * Resolve the actual REH commit.
   *
   * Returns the cached value if already set. Otherwise, when the IDE
   * commit is known, reads bin/<ide-commit>/product.json directly so a
   * stale install from a previous IDE version is never adopted. Falls
   * back to globbing only when the commit is unknown.
   */
  private async resolveServerCommit(containerId: string): Promise<string> {
    if (this.resolvedCommit) return this.resolvedCommit;

    const installRoot = await this.getServerInstallRoot(containerId);
    const serverDataDir = this.getServerDataDir(installRoot);
    const ideCommit = this.productInfo.commit;
    const knownCommit = /^[0-9a-f]+$/.test(ideCommit);

    const catCmd = knownCommit
      ? `cat "${pathPosix.join(serverDataDir, "bin", ideCommit, "product.json")}" 2>/dev/null`
      : `for f in ${pathPosix.join(serverDataDir, "bin", "*", "product.json")}; do [ -f "$f" ] && { cat "$f"; break; }; done`;

    getLogger().debug(`[install] resolveServerCommit: ${catCmd}`);
    const result = await this.host.dockerExec(containerId, [
      "sh",
      "-c",
      catCmd,
    ]);

    if (result.exitCode === 0 && result.stdout.trim()) {
      try {
        const product = JSON.parse(result.stdout);
        if (typeof product.commit === "string" && product.commit) {
          this.resolvedCommit = product.commit;
          getLogger().info(
            `[install] resolveServerCommit: commit=${product.commit}`,
          );
          return product.commit;
        }
      } catch {
        // Fall through to IDE commit fallback.
      }
    }

    getLogger().debug(
      `[install] resolveServerCommit: no install found, using ide commit`,
    );
    this.resolvedCommit = this.productInfo.commit;
    return this.resolvedCommit;
  }

  async detectArch(containerId: string): Promise<string> {
    if (this.resolvedArch) return this.resolvedArch;
    getLogger().debug(`[install] detectArch: exec uname...`);
    const result = await this.host.dockerExec(containerId, ["uname", "-m"]);

    if (result.exitCode !== 0) {
      throw new Error(
        `Failed to detect container architecture (exit ${result.exitCode}): ${result.stderr}`,
      );
    }

    this.resolvedArch = validateArch(result.stdout);
    return this.resolvedArch;
  }

  /**
   * Container-side server install directory (`<serverDataDir>/bin/<commit>`).
   * The bundled node binary lives at `<installPath>/node`.
   */
  async getInstallPath(containerId: string): Promise<string> {
    const installRoot = await this.getServerInstallRoot(containerId);
    const commit = await this.resolveServerCommit(containerId);
    return this.getInstallPathWithRoot(installRoot, commit);
  }

  // resolveServerCommit gates on the IDE commit, so a stale install
  // from a previous IDE version is never adopted.
  async isServerBinaryPresent(containerId: string): Promise<boolean> {
    const installRoot = await this.getServerInstallRoot(containerId);
    const commit = await this.resolveServerCommit(containerId);
    const installPath = this.getInstallPathWithRoot(installRoot, commit);
    const binaryName = this.productInfo.serverApplicationName;
    const binaryPath = pathPosix.join(installPath, "bin", binaryName);
    getLogger().debug(`[install] isServerBinaryPresent: test -f ${binaryPath}`);

    const result = await this.host.dockerExec(containerId, [
      "test",
      "-f",
      binaryPath,
    ]);

    return result.exitCode === 0;
  }

  /**
   * Single-call probe: container arch, REH commit, whether the server
   * binary is present, whether our bootstrap nohup is present, and the
   * container's current PATH.
   *
   * When the IDE commit is known, look at bin/<ide-commit>/ directly so
   * a stale install from a previous IDE version is never adopted. Only
   * glob as a fallback when the commit is unknown.
   *
   * Output protocol: a per-invocation nonce marker line, then one field
   * per line (arch, commit, present, nohup, PATH).
   */
  private async probeContainer(containerId: string): Promise<{
    arch: string;
    commit: string;
    binaryPresent: boolean;
    nohupPresent: boolean;
    busyboxCurrent: boolean;
  }> {
    const installRoot = await this.getServerInstallRoot(containerId);
    const serverDataDir = this.getServerDataDir(installRoot);
    const binaryName = this.productInfo.serverApplicationName;
    const marker = `ARTPROBE-${randomBytes(8).toString("hex")}`;
    const ideCommit = this.productInfo.commit;
    const knownCommit = /^[0-9a-f]+$/.test(ideCommit);

    const commitResolution = knownCommit
      ? `c="${ideCommit}"; `
      : (() => {
          const glob = pathPosix.join(serverDataDir, "bin", "*", "product.json");
          return (
            `c=$(for f in ${glob}; do [ -f "$f" ] && { sed -n 's/.*"commit": "\\([0-9a-f]*\\)".*/\\1/p' "$f"; break; }; done); ` +
            `[ -n "$c" ] || c="${ideCommit}"; `
          );
        })();

    const cmd =
      `a=$(uname -m); ` +
      commitResolution +
      `p=no; [ -f "${serverDataDir}/bin/$c/bin/${binaryName}" ] && p=yes; ` +
      `n=no; [ -x /tmp/.artizo/bin/nohup ] && n=yes; ` +
      `b=no; [ "$(cat /tmp/.artizo/bin/.bb-version 2>/dev/null)" = "${BUNDLED_BUSYBOX_VERSION}" ] && b=yes; ` +
      `printf '%s\\n' '${marker}'; ` +
      `printf '%s\\n' "$a" "$c" "$p" "$n" "$b" "$PATH"`;

    getLogger().debug(`[install] probeContainer: ${cmd}`);
    const result = await this.host.dockerExec(containerId, [
      "sh",
      "-c",
      cmd,
    ]);
    if (result.exitCode !== 0) {
      throw new Error(
        `Container probe failed (exit ${result.exitCode}): ${result.stderr || result.stdout.slice(0, 200)}`,
      );
    }

    const lines = result.stdout.split("\n").map((l) => l.replace(/\r$/, ""));
    const markerIdx = lines.indexOf(marker);
    if (markerIdx === -1) {
      throw new Error(
        `Container probe: marker not found in output: ${result.stdout.slice(0, 200)}`,
      );
    }
    const fields = lines.slice(markerIdx + 1, markerIdx + 7);
    if (fields.length < 6) {
      throw new Error(
        `Container probe: expected 6 fields after marker, got ${fields.length}: ${result.stdout.slice(0, 200)}`,
      );
    }

    const arch = validateArch(fields[0].trim());
    const commit = fields[1].trim() || this.productInfo.commit;
    const binaryPresent = fields[2].trim() === "yes";
    const nohupPresent = fields[3].trim() === "yes";
    const busyboxCurrent = fields[4].trim() === "yes";
    this.probedContainerPath = fields[5].trim() || undefined;

    // Cache for subsequent resolveServerCommit / detectArch calls.
    this.resolvedArch = arch;
    this.resolvedCommit = commit;

    return { arch, commit, binaryPresent, nohupPresent, busyboxCurrent };
  }

  async preflightRemoteUser(containerId: string, remoteUser?: string): Promise<string | undefined> {
    // No remoteUser provided - return cached value (for resolver re-attach path)
    if (!remoteUser) {
      const cached = this.remoteUserChecked.get(containerId);
      return cached?.exists ? cached.user : undefined;
    }
    // Validate before any docker exec. remoteUser is user-controlled
    // (devcontainer.json) and reaches `docker exec -u <user>` as a raw
    // argv element. Reject anything that isn't a POSIX username, a
    // numeric uid, or a uid:gid pair - prevents argument injection
    // (e.g. "--privileged") and garbage from crashing docker or worse.
    if (!isValidDockerUser(remoteUser)) {
      getLogger().warn(
        `[remote-user] remoteUser "${remoteUser}" is not a valid username or uid; ignoring.`,
      );
      return undefined;
    }
    // Numeric (uid or uid:gid) - Docker accepts these, no need to check existence.
    // No shell from getent for numeric users; probe falls back to /bin/sh.
    if (/^\d+(:\d+)?$/.test(remoteUser)) {
      this.remoteUserChecked.set(containerId, {
        user: remoteUser,
        exists: true,
      });
      return remoteUser;
    }
    // Check cache - if same user already preflighted, return cached result
    const cached = this.remoteUserChecked.get(containerId);
    if (cached?.user === remoteUser) {
      return cached.exists ? cached.user : undefined;
    }
    // Run preflight: getent passwd <remoteUser> as containerUser (no -u).
    // Field 7 of the output is the login shell - parse it here so the env
    // probe doesn't need a separate round-trip to resolve the shell.
    const result = await this.host.dockerExec(containerId, ["getent", "passwd", remoteUser]);
    const exists = result.exitCode === 0 && result.stdout.trim().length > 0;
    if (!exists) {
      getLogger().warn(
        `[remote-user] remoteUser "${remoteUser}" does not exist in the container. ` +
          `Falling back to containerUser. Either add the user to the image ` +
          `(Dockerfile RUN useradd) or set containerUser to a user that exists.`,
      );
    }
    const shell = exists ? parseShellFromGetent(result.stdout) : undefined;
    this.remoteUserChecked.set(containerId, { user: remoteUser, exists, shell });
    return exists ? remoteUser : undefined;
  }

  /**
   * Get the cached login shell for a container's resolved user.
   * Returns `/bin/sh` if the user wasn't preflighted, was numeric (no
   * getent), or has no shell field. No round-trip - reads from the
   * `preflightRemoteUser` cache.
   */
  private getResolvedShell(containerId: string): string {
    const cached = this.remoteUserChecked.get(containerId);
    return cached?.shell || "/bin/sh";
  }

  async ensureInstalled(
    containerId: string,
    remoteUser?: string,
    onLog?: (text: string) => void,
  ): Promise<ServerInfo> {
    const log = (msg: string) => {
      getLogger().info(msg);
      onLog?.(msg);
    };
    // Resolve remoteUser early so the result is cached before extension
    // install. The resolved user is threaded through installServer so the
    // install dir is owned by remoteUser, matching how start runs.
    const resolvedUser = remoteUser
      ? await this.preflightRemoteUser(containerId, remoteUser)
      : undefined;
    log(`[install] probing container...`);
    const { arch, commit, binaryPresent, nohupPresent, busyboxCurrent } =
      await this.probeContainer(containerId);
    log(
      `[install] arch=${arch} commit=${commit} installed=${binaryPresent} nohup=${nohupPresent} busybox=${busyboxCurrent ? "current" : "stale"}`,
    );

    if (!binaryPresent) {
      await this.installServer(containerId, arch, resolvedUser, onLog);
    } else {
      log(`[install] already installed, skipping download`);
      // Fast path skips installServer, which is also what bootstraps
      // /tmp/.artizo/bin. That dir is ephemeral; on a persistent install
      // root (bind mount) it can be gone while the server binary survives,
      // and start() fails on the missing nohup. Re-bootstrap only then.
      if (!nohupPresent || !busyboxCurrent) {
        log(
          `[install] ${!nohupPresent ? "nohup missing" : "busybox version changed"}, re-bootstrapping`,
        );
        await this.bootstrapBusyboxAndDeployTools(containerId, arch, resolvedUser, onLog);
      }
    }

    const installRoot = await this.getServerInstallRoot(containerId);
    const installPath = this.getInstallPathWithRoot(installRoot, commit);

    return {
      commit,
      arch,
      installPath,
      port: 0,
    };
  }

  private async bootstrapBusyboxAndDeployTools(
    containerId: string,
    arch: string,
    user?: string,
    onLog?: (text: string) => void,
  ): Promise<void> {
    if (!this.bootstrap) {
      throw new Error(
        "ServerManager has no bootstrap, extensionPath not provided",
      );
    }
    const log = (msg: string) => {
      getLogger().info(msg);
      onLog?.(msg);
    };
    log(`[install] bootstrapping busybox...`);
    await this.bootstrap.bootstrapBusybox(containerId, arch, user);
    log(`[install] deploying tools...`);
    await this.bootstrap.deployTools(containerId, user);
  }

  private async installServer(
    containerId: string,
    arch: string,
    user?: string,
    onLog?: (text: string) => void,
  ): Promise<void> {
    if (!this.bootstrap) {
      throw new Error(
        "ServerManager has no bootstrap, extensionPath not provided",
      );
    }
    const log = (msg: string) => {
      getLogger().info(msg);
      onLog?.(msg);
    };

    const { url } = await buildServerDownloadUrl(this.productInfo, arch);
    const installRoot = await this.getServerInstallRoot(containerId);
    const serverDataDir = this.getServerDataDir(installRoot);

    // Extract to a staging directory first so we can read the actual REH
    // commit from product.json before moving to the final bin/<commit>/
    // path. The staging dir is under serverDataDir so the mv is a rename
    // (same filesystem, atomic).
    const stagingDir = pathPosix.join(
      serverDataDir,
      `.staging-${randomUUID()}`,
    );

    getLogger().debug(`[install] staging at ${stagingDir}`);
    // No `rm -rf stagingDir` here: the dir name includes a fresh UUID, so
    // it cannot pre-exist. setup.sh mkdir's it.

    await this.bootstrapBusyboxAndDeployTools(containerId, arch, user, onLog);

    const adapter = await getPlatformAdapter();
    const authFiles = await this.resolveAuthFiles(adapter);

    // Download server tarball client-side and verify checksum before
    // streaming it into the container. The cache write is deferred until
    // verification passes so rejected bytes are never persisted.
    log(`[install] downloading server from ${url}...`);
    const { downloadToBuffer, putDownloadCache, evictDownloadCache } =
      await import("./download.js");
    const serverBuffer = await downloadToBuffer(
      url,
      (received, total) => {
        getLogger().debug(`[install] download progress: ${received}/${total ?? "?"} bytes`);
      },
      { skipCacheWrite: this.productInfo.verifyChecksum },
    );
    log(`[install] downloaded ${serverBuffer.length} bytes`);

    // Verify checksum if enabled.
    if (this.productInfo.verifyChecksum) {
      const { fetchExpectedChecksum, verifyHash, computeHash } = await import("./checksum.js");
      const result = await fetchExpectedChecksum(
        url,
        this.productInfo,
        "linux",
        arch,
        getLogger(),
      );

      if ("expectedHash" in result) {
        const ok = verifyHash(serverBuffer, result.expectedHash, result.algo);
        if (!ok) {
          await evictDownloadCache(url);
          const actual = computeHash(serverBuffer, result.algo);
          throw new Error(
            `Server tarball checksum mismatch (${result.source}, ${result.algo}).\n` +
              `Expected: ${result.expectedHash}\n` +
              `Actual:   ${actual}\n` +
              `Aborting installation. Disable artizo.serverDownload.verifyChecksum to bypass.`,
          );
        }
        log(`[install] checksum verified (${result.algo}, ${result.source})`);
        await putDownloadCache(url, serverBuffer);
      } else if (result.reason === "fetch-failed") {
        // A failed checksum fetch is not the same as "this fork publishes no
        // checksums". Abort rather than install unverified.
        throw new Error(
          `Failed to fetch expected server tarball checksum (${result.detail ?? "network error"}). ` +
            `Aborting installation rather than skipping verification.`,
        );
      } else {
        // No checksum source available
        const policy = this.productInfo.onNoChecksum;
        if (policy === "abort") {
          throw new Error(
            `Server tarball checksum not available (${result.reason}) and ` +
              `artizo.serverDownload.onNoChecksum is set to "abort".`,
          );
        }
        if (policy === "warn") {
          log(
            `[install] warning: no checksum available (${result.reason}), proceeding without checksum verification`,
          );
        }
        // "allow": proceed silently
        await putDownloadCache(url, serverBuffer);
      }
    } else {
      log(`[install] checksum verification disabled by setting`);
    }

    log(`[install] installing server...`);
    await this.bootstrap.runSetup(
      containerId,
      url,
      stagingDir,
      authFiles,
      serverBuffer,
      user,
      onLog,
    );


    // Read the actual REH commit from the extracted product.json, patch it
    // to match the IDE commit if they differ, and move staging to the
    // final bin/<commit>/ path - all in one docker exec to save two calls.
    // The install dir is named after the IDE commit (matching the official
    // extension), so only the tarball's product.json needs aligning. VS
    // Code's client/server commit check fails when they differ (always the
    // case for vscode-oss using VSCodium REH, and any cross-fork custom
    // download).
    //
    // Exit code is from the last command (mv); stderr from any failing
    // step propagates.
    if (!/^[0-9a-f]+$/.test(this.productInfo.commit)) {
      throw new Error(`Invalid commit id: ${this.productInfo.commit}`);
    }
    const productJsonPath = pathPosix.join(stagingDir, "product.json");
    const finalDir = this.getInstallPathWithRoot(
      installRoot,
      this.productInfo.commit,
    );
    log(`[install] patching commit + finalizing...`);
    const finalizeCmd =
      `reh=$(sed -n 's/.*"commit": "\\([0-9a-f]*\\)".*/\\1/p' "${productJsonPath}"); ` +
      `if [ -n "$reh" ] && [ "$reh" != "${this.productInfo.commit}" ]; then ` +
      `sed -i 's/"commit": "[0-9a-f]*"/"commit": "${this.productInfo.commit}"/' "${productJsonPath}"; ` +
      `fi; ` +
      `rm -rf "${finalDir}" && ` +
      `mkdir -p "${pathPosix.dirname(finalDir)}" && ` +
      `mv "${stagingDir}" "${finalDir}"`;
    const finalizeResult = await this.host.dockerExec(
      containerId,
      ["sh", "-c", finalizeCmd],
      user ? { user } : undefined,
    );
    if (finalizeResult.exitCode !== 0) {
      throw new Error(
        `Commit patch + move failed (exit ${finalizeResult.exitCode}): ${finalizeResult.stderr || finalizeResult.stdout}`,
      );
    }

    // Use the IDE commit for the install dir, matching the official
    // extension convention and zygos.
    this.resolvedCommit = this.productInfo.commit;
    log(`[install] done: ${finalDir}`);
  }

  /**
   * Create or read the connection token file atomically.
   *
   * Uses umask 377 for restrictive permissions (0400) and mv -n for
   * race-condition safety.
   */
  async ensureConnectionToken(
    containerId: string,
    remoteUser?: string,
  ): Promise<string> {
    const installRoot = await this.getServerInstallRoot(containerId);
    const commit = await this.resolveServerCommit(containerId);
    const tokenPath = this.getTokenFilePath(installRoot, commit);
    const uuid = randomUUID();

    const tokenCmd = [
      "sh",
      "-c",
      `cat '${tokenPath}' 2>/dev/null || ` +
        `(umask 377 && echo '${uuid}' >'${tokenPath}-${uuid}' && ` +
        `mv -n '${tokenPath}-${uuid}' '${tokenPath}' && ` +
        `rm -f '${tokenPath}-${uuid}' && cat '${tokenPath}')`,
    ];

    const result = await this.host.dockerExec(
      containerId,
      tokenCmd,
      remoteUser ? { user: remoteUser } : undefined,
    );

    if (result.exitCode !== 0) {
      throw new Error(
        `Failed to create connection token (exit ${result.exitCode}): ${result.stderr}`,
      );
    }

    const token = result.stdout.trim();
    if (!token) {
      throw new Error("Connection token file is empty");
    }

    return token;
  }

  parsePortFromOutput(stdout: string): number {
    const patterns = [
      /Extension host agent listening on (\d+)/,
      /listeningOn:\s*(\d+)/,
      /listening on port (\d+)/i,
    ];

    for (const pattern of patterns) {
      const match = stdout.match(pattern);
      if (match && match[1]) {
        const port = parseInt(match[1], 10);
        if (port > 0) {
          return port;
        }
      }
    }

    return 0;
  }

  /**
   * Merge `customizations.vscode.settings` from the devcontainer config into
   * the container's remote (machine) settings file.
   *
   * The server reads remote settings from `data/Machine/settings.json` under
   * its data dir. Values are merged as JSONC edits so other settings and
   * comments are kept. A hash of the applied values is stored next to the
   * file: while it matches, the merge is skipped so edits the user made in
   * Remote Settings survive reconnects until the config's settings change.
   *
   * Best-effort: a failure is logged and does not block the connect.
   */
  private async applyMachineSettings(
    containerId: string,
    serverDataDir: string,
    config: Record<string, unknown> | undefined,
    remoteUser?: string,
  ): Promise<void> {
    const settings = extractVscodeSettings(config);
    if (Object.keys(settings).length === 0) return;

    const paths = machineSettingsPaths(serverDataDir);
    const hash = settingsHash(settings);
    const options = remoteUser ? { user: remoteUser } : undefined;
    const log = getLogger();

    try {
      const marker = await this.host.dockerExec(
        containerId,
        ["cat", paths.marker],
        options,
      );
      if (marker.exitCode === 0 && marker.stdout.trim() === hash) {
        log.debug(
          `[settings] devcontainer settings already applied in ${containerId.slice(0, 12)}`,
        );
        return;
      }

      const existing = await this.host.dockerExec(
        containerId,
        ["cat", paths.settings],
        options,
      );
      const existingText = existing.exitCode === 0 ? existing.stdout : "";
      const merged = mergeMachineSettings(existingText, settings);

      const writeArgs = ["exec", "-i"];
      if (remoteUser) writeArgs.push("-u", remoteUser);
      writeArgs.push(
        containerId,
        "sh",
        "-c",
        buildMachineSettingsWriteScript(paths, hash),
      );
      const child = await dockerSpawn(
        this.dockerPathOverride ?? getDockerPath(),
        writeArgs,
      );
      const pipes = childPipes(child);
      let stderr = "";
      pipes.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
      const exit = new Promise<number>((resolve, reject) => {
        child.on("close", (code) => resolve(code ?? 0));
        child.on("error", reject);
        pipes.stdin.on("error", reject);
      });
      void exit.catch(() => undefined);
      pipes.stdin.write(merged);
      pipes.stdin.end();
      const exitCode = await exit;
      if (exitCode !== 0) {
        log.warn(
          `[settings] failed to write ${paths.settings} (exit ${exitCode}): ${stderr.trim()}`,
        );
        return;
      }
      log.info(
        `[settings] applied ${Object.keys(settings).length} devcontainer setting(s) to ${paths.settings}`,
      );
    } catch (err: unknown) {
      log.warn(
        `[settings] could not apply devcontainer settings: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Start the server in the container.
   *
   * Launches the server binary in the background using nohup/setsid,
   * redirecting stdout to a log file. Then polls the log file until the
   * server announces its listening port.
   */
  async start(
    containerId: string,
    remoteUser?: string,
    config?: Record<string, unknown>,
  ): Promise<ServerInfo> {
    const arch = await this.detectArch(containerId);
    const installRoot = await this.getServerInstallRoot(containerId);
    const commit = await this.resolveServerCommit(containerId);
    const resolvedUser = await this.preflightRemoteUser(containerId, remoteUser);
    const connectionToken = await this.ensureConnectionToken(
      containerId,
      resolvedUser,
    );
    const installPath = this.getInstallPathWithRoot(installRoot, commit);
    const tokenFilePath = this.getTokenFilePath(installRoot, commit);
    const serverDataDir = this.getServerDataDir(installRoot);
    const binaryName = this.productInfo.serverApplicationName;
    const logFile = pathPosix.join(installPath, "server.log");
    const pidFile = pathPosix.join(installPath, "server.pid");

    await this.applyMachineSettings(
      containerId,
      serverDataDir,
      config,
      resolvedUser,
    );

    const log = getLogger();
    const probe = await this.probeRunningServer(containerId, pidFile, logFile);
    log.info(
      `[server] probe ${containerId.slice(0, 12)}: ${probe.status}` +
        (probe.port ? ` port=${probe.port}` : "") +
        (probe.pid ? ` pid=${probe.pid}` : ""),
    );

    if (probe.status === "reuse" && probe.port) {
      log.info(
        `[server] reusing running server in ${containerId.slice(0, 12)} on port ${probe.port} (no stop/start)`,
      );
      return { commit, arch, installPath, port: probe.port, connectionToken };
    }

    log.info(
      `[server] not reusing (${probe.status}); stopping and starting fresh in ${containerId.slice(0, 12)}`,
    );
    await this.stop(containerId);

    // Probe the user's login-shell env so the server (and the integrated
    // terminals, tasks, and debug adapters it parents) inherits a proper
    // env instead of the bare image env. Mirrors MS Remote-Containers'
    // userEnvProbe pattern. The shell comes from the preflightRemoteUser
    // getent call (no new round-trip); the container PATH comes from
    // probeContainer (no new round-trip). Only runs on cold start - the
    // reuse path above returns before reaching here.
    const userEnvProbe =
      (config?.userEnvProbe as UserEnvProbe) ?? "loginInteractiveShell";
    const shell = this.getResolvedShell(containerId);
    const probedEnv = await probeUserEnv({
      host: this.host,
      containerId,
      user: resolvedUser,
      shell,
      probe: userEnvProbe,
      containerPath: this.probedContainerPath,
    });
    log.debug(
      `[userEnvProbe] probed ${Object.keys(probedEnv).length} vars, ` +
        `shell=${shell}, containerPath=${this.probedContainerPath ?? "(none)"}`,
    );

    // SHELL tells the server which shell to use for integrated terminals.
    // remoteEnv from devcontainer.json overrides probed values.
    const remoteEnv =
      (config?.remoteEnv as Record<string, string>) ?? {};
    const injectEnv: Record<string, string> = {
      SHELL: shell,
      ...probedEnv,
      ...remoteEnv,
    };
    log.debug(
      `[userEnvProbe] injecting ${Object.keys(injectEnv).length} env vars ` +
        `(SHELL=${injectEnv.SHELL}, PATH=${injectEnv.PATH?.slice(0, 80) ?? "(none)"})`,
    );

    const startCmd = buildStartCommand({
      installPath,
      binaryName,
      tokenFilePath,
      serverDataDir,
      telemetryLevel: this.telemetryLevel,
      logFile,
      pidFile,
    });

    const startResult = await this.host.dockerExec(
      containerId,
      startCmd,
      resolvedUser ? { user: resolvedUser, env: injectEnv } : { env: injectEnv },
    );

    if (startResult.exitCode !== 0) {
      throw new Error(
        `Failed to start server (exit ${startResult.exitCode}): ${startResult.stderr}`,
      );
    }

    const port = await this.waitForPort(containerId, logFile);

    if (port === 0) {
      const logResult = await this.host.dockerExec(containerId, [
        "cat",
        logFile,
      ]);
      throw new Error(
        `Server did not announce a listening port within ${SERVER_START_TIMEOUT_MS}ms. ` +
          `Log output:\n${logResult.stdout}\n${logResult.stderr}`,
      );
    }

    // Server is up from the current commit dir. Drop sibling dirs left
    // by older IDE versions so a persistent install root doesn't bloat.
    await this.pruneSupersededInstalls(containerId, commit, resolvedUser);

    return {
      commit,
      arch,
      installPath,
      port,
      connectionToken,
    };
  }

  /**
   * Drop sibling install dirs under bin/ that aren't the running commit.
   *
   * Runs after start() confirms a listening port, so the active dir is
   * verifiably live before anything is touched. Only dirs containing a
   * product.json are removed (the install marker); the active commit is
   * always kept. A dir younger than PRUNE_MIN_AGE_MIN is also skipped, so
   * a concurrent window's fresh install is never removed by a later
   * start(). Failures are logged, never thrown: bloat is not a connect
   * error.
   */
  private async pruneSupersededInstalls(
    containerId: string,
    activeCommit: string,
    user?: string,
  ): Promise<void> {
    if (!/^[0-9a-f]+$/.test(activeCommit)) return;
    const installRoot = await this.getServerInstallRoot(containerId);
    const binDir = pathPosix.join(this.getServerDataDir(installRoot), "bin");

    const script =
      `[ -d "${binDir}" ] || exit 0; ` +
      `for d in "${binDir}"/*/; do ` +
      `[ -d "$d" ] || continue; ` +
      `name=${'${d%/}'}; name=${'${name##*/}'}; ` +
      `[ "$name" = "${activeCommit}" ] && continue; ` +
      `[ -f "$d/product.json" ] || continue; ` +
      `[ -n "$(find "$d" -maxdepth 0 -mmin +${PRUNE_MIN_AGE_MIN} 2>/dev/null)" ] || continue; ` +
      `rm -rf -- "$d" && echo "removed:$name"; ` +
      `done; ` +
      `exit 0`;

    try {
      const result = await this.host.dockerExec(
        containerId,
        ["sh", "-c", script],
        user ? { user } : undefined,
      );
      if (result.exitCode !== 0) {
        getLogger().warn(
          `[install] prune superseded installs failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
        );
      } else if (result.stdout.trim()) {
        getLogger().info(
          `[install] pruned superseded installs: ${result.stdout.trim().split("\n").join(", ")}`,
        );
      }
    } catch (err) {
      getLogger().warn(
        `[install] prune superseded installs error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Probe for a running server on the current install path.
   *
   * Single docker exec sh script:
   * - no pidFile            -> "none"
   * - pid dead              -> "dead" (stale pidFile removed)
   * - pid alive, no port in log -> "noport" (stale pidFile removed)
   * - pid alive, port found, /version responds -> "reuse"
   * - pid alive, port found, /version fails    -> "unresponsive"
   *
   * The port is parsed from server.log (the server announces it there;
   * there is no dedicated port file). The /version check uses wget or curl,
   * whichever the image has; if neither exists we fall back to trusting the
   * live pid + announced port ("reuse"), since a hung server is rare and
   * the connection attempt will fail fast anyway.
   */
  private async probeRunningServer(
    containerId: string,
    pidFile: string,
    logFile: string,
  ): Promise<ProbeResult> {
    const script =
      `pid=$(cat "${pidFile}" 2>/dev/null); ` +
      `if [ -z "$pid" ]; then echo NONE; exit 0; fi; ` +
      `if ! kill -0 "$pid" 2>/dev/null; then rm -f "${pidFile}"; echo "DEAD:$pid"; exit 0; fi; ` +
      `port=$(grep -oE 'Extension host agent listening on [0-9]+|listeningOn: *[0-9]+|listening on port [0-9]+' "${logFile}" 2>/dev/null | grep -oE '[0-9]+' | tail -1); ` +
      `if [ -z "$port" ]; then rm -f "${pidFile}"; echo "NOPORT:$pid"; exit 0; fi; ` +
      `if command -v curl >/dev/null 2>&1; then ` +
      `  if curl -s -f -o /dev/null --max-time 3 "http://127.0.0.1:$port/version"; then echo "REUSE:$pid:$port"; else echo "UNRESPONSIVE:$pid:$port"; fi; ` +
      `elif command -v wget >/dev/null 2>&1; then ` +
      `  if wget -q -T 3 -O /dev/null "http://127.0.0.1:$port/version"; then echo "REUSE:$pid:$port"; else echo "UNRESPONSIVE:$pid:$port"; fi; ` +
      `else echo "REUSE:$pid:$port"; fi`;

    let out: string;
    try {
      const result = await this.host.dockerExec(containerId, [
        "sh",
        "-c",
        script,
      ]);
      if (result.exitCode !== 0) {
        getLogger().warn(
          `[server] probe exec failed (exit ${result.exitCode}): ${result.stderr}`,
        );
        return { status: "none" };
      }
      out = result.stdout;
    } catch (err) {
      getLogger().warn(
        `[server] probe error: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { status: "none" };
    }

    return parseProbeOutput(out);
  }

  private async waitForPort(
    containerId: string,
    logFile: string,
  ): Promise<number> {
    const deadline = Date.now() + SERVER_START_TIMEOUT_MS;

    while (Date.now() < deadline) {
      const result = await this.host.dockerExec(containerId, ["cat", logFile]);

      if (result.exitCode === 0 && result.stdout) {
        const port = this.parsePortFromOutput(result.stdout);
        if (port > 0) {
          return port;
        }

        // Check if the server crashed (process exited with error in log)
        if (
          result.stdout.includes("EADDRINUSE") ||
          result.stdout.includes("Error:")
        ) {
          return 0;
        }
      }

      await sleep(PORT_POLL_INTERVAL_MS);
    }

    return 0;
  }

  async stop(containerId: string): Promise<void> {
    const installRoot = await this.getServerInstallRoot(containerId);
    const commit = await this.resolveServerCommit(containerId);
    const installPath = this.getInstallPathWithRoot(installRoot, commit);
    const binaryName = this.productInfo.serverApplicationName;
    const pidFile = pathPosix.join(installPath, "server.pid");

    // Single sh -c: if a pidFile exists, kill that pid and remove the
    // file; otherwise fall back to pgrep for orphaned servers with no
    // pidFile. Combines the prior 2-call sequence (cat + kill + rm, then
    // pgrep + kill) into one round-trip.
    const script =
      `pid=$(cat "${pidFile}" 2>/dev/null); ` +
      `if [ -n "$pid" ]; then ` +
      `kill -TERM "$pid" 2>/dev/null; rm -f "${pidFile}"; ` +
      `else ` +
      `pids=$(pgrep -f '${binaryName}.*--connection-token-file' 2>/dev/null); ` +
      `[ -n "$pids" ] && kill -TERM $pids 2>/dev/null; ` +
      `fi`;

    await this.host.dockerExec(containerId, ["sh", "-c", script]);
  }

  async getStatus(containerId: string): Promise<ServerInfo | null> {
    const binaryName = this.productInfo.serverApplicationName;

    // Check if the server process is running
    const findResult = await this.host.dockerExec(containerId, [
      "pgrep",
      "-f",
      `${binaryName}.*--connection-token-file`,
    ]);

    if (findResult.exitCode !== 0 || !findResult.stdout.trim()) {
      return null;
    }

    const pid = parseInt(findResult.stdout.trim().split("\n")[0], 10);

    let arch: string;
    try {
      arch = await this.detectArch(containerId);
    } catch {
      arch = "unknown";
    }

    const installRoot = await this.getServerInstallRoot(containerId);
    const commit = await this.resolveServerCommit(containerId);
    const installPath = this.getInstallPathWithRoot(installRoot, commit);

    return {
      commit,
      arch,
      installPath,
      port: 0,
      pid: isNaN(pid) ? undefined : pid,
    };
  }
}
