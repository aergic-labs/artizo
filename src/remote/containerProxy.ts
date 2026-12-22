/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Apex-side relay daemon launcher for devcontainer-over-SSH.
 *
 * The relay runs on the SSH host and bridges the apex to the container's
 * server. It listens on `127.0.0.1:<port>` (TCP) and, per connection, spawns
 * `docker exec -i <container> <nodePath> -e <inner>` to pipe bytes to the
 * container's `server-main.js`. It replaces the apex's first PersistentProtocol
 * auth frame with the container's real connection token, read from
 * `<installPath>/connection-token` on every connection.
 *
 * The relay is spawned through the ExecServer (the standard remote contract),
 * not a local `child_process`. The apex reads the relay's port from its meta
 * file and reaches it with `tcpConnect("127.0.0.1", port)`.
 *
 * Lifecycle:
 * - Private per-user dir `/tmp/artizo-<uid>` (0700, owner verified).
 * - PID file at `/tmp/artizo-<uid>/<hash>.pid` (0600) for stale detection.
 * - Meta file at `/tmp/artizo-<uid>/<hash>.meta.json` (0600) for the apex heal path.
 * - Idle timeout: exits after 30 min with no connections.
 * - Container-down: exits after 5 consecutive `docker exec` failures.
 */

import * as path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { getLogger } from "../utils/logger";
import type { ExecServer } from "./execServerBridge";
import { isUnsupportedExecServerError } from "./execServerErrors";

/**
 * Fields that make up a workspace's stable identity in devcontainer-over-SSH.
 * The relay's meta and pid paths are derived from these; nothing volatile
 * belongs here.
 *
 * Paths only: relay files live on the SSH host, so they are already scoped to
 * one host and one user's reachable filesystem. The parent authority stays out
 * so any remote-ssh scheme can chain in.
 */
export interface StableWorkspaceIdentity {
  hostWorkspacePath: string;
  workspacePath: string;
  /** Set for attached-container so two attached containers with "/" workspace do not collide. */
  containerId?: string;
}

/**
 * Canonical JSON for the stable identity. Both the apex (which spawns the
 * relay) and the resolver (which connects to it) hash this exact string, so
 * the key order is fixed.
 */
export function canonicalIdentityJSON(
  identity: StableWorkspaceIdentity,
): string {
  if (identity.containerId) {
    return JSON.stringify({
      hostWorkspacePath: identity.hostWorkspacePath,
      workspacePath: identity.workspacePath,
      containerId: identity.containerId,
    });
  }
  return JSON.stringify({
    hostWorkspacePath: identity.hostWorkspacePath,
    workspacePath: identity.workspacePath,
  });
}

function identityHash(identity: StableWorkspaceIdentity): string {
  return createHash("sha256")
    .update(canonicalIdentityJSON(identity))
    .digest("hex")
    .slice(0, 16);
}

/** Private per-user base directory for relay files on the SSH host. */
export function relayBaseDir(uid: number): string {
  return `/tmp/artizo-${uid}`;
}

/** Bundled relay daemon path inside the per-user relay directory. */
export function relayScriptPath(uid: number): string {
  return path.posix.join(relayBaseDir(uid), "relay.cjs");
}

/** Fallback relay log path inside the per-user relay directory. */
export function relayLogPath(uid: number): string {
  return path.posix.join(relayBaseDir(uid), "relay.log");
}

/** Heal-info file the relay writes, keyed by the same stable hash. */
export function stableMetaPath(
  identity: StableWorkspaceIdentity,
  uid: number,
): string {
  return path.posix.join(
    relayBaseDir(uid),
    `${identityHash(identity)}.meta.json`,
  );
}

/** PID file the relay writes, keyed by the same stable hash. */
export function stablePidPath(
  identity: StableWorkspaceIdentity,
  uid: number,
): string {
  return path.posix.join(relayBaseDir(uid), `${identityHash(identity)}.pid`);
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** Run a short command on the SSH host via ExecServer.spawn; capture stdout. */
async function execCapture(
  execServer: ExecServer,
  command: string,
  args: string[],
): Promise<{ stdout: string; status: number }> {
  const spawn = execServer.spawn?.bind(execServer);
  if (!spawn) return { stdout: "", status: -1 };
  const spawned = await spawn(command, args);
  const chunks: Uint8Array[] = [];
  spawned.stdout.onDidReceiveMessage((d) => chunks.push(d));
  spawned.stderr.onDidReceiveMessage(() => {});
  const exit = await spawned.onExit;
  return {
    stdout: Buffer.concat(chunks).toString("utf-8"),
    status: exit.status,
  };
}

/** Remote user id on the SSH host; relay files live in /tmp/artizo-<uid>. */
export async function remoteUid(
  execServer: ExecServer,
): Promise<number | undefined> {
  try {
    const r = await execCapture(execServer, "id", ["-u"]);
    if (r.status !== 0) return undefined;
    const uid = parseInt(r.stdout.trim(), 10);
    return Number.isInteger(uid) && uid >= 0 ? uid : undefined;
  } catch (err) {
    if (isUnsupportedExecServerError(err)) throw err;
    return undefined;
  }
}

/**
 * Create the per-user relay directory on the SSH host if needed and verify it
 * is a real 0700 directory owned by the remote user.
 */
export async function ensureRemoteRelayDir(
  execServer: ExecServer,
  dir: string,
): Promise<void> {
  const script = [
    `d=${shQuote(dir)}`,
    `mkdir -p -m 700 "$d" || exit 1`,
    `[ -d "$d" ] && [ ! -L "$d" ] && [ -O "$d" ] || exit 1`,
    `[ "$(ls -ld "$d" | cut -c1-10)" = "drwx------" ] || exit 1`,
  ].join("\n");
  const r = await execCapture(execServer, "sh", ["-c", script]);
  if (r.status !== 0) {
    throw new Error(
      `Relay dir ${dir} is not a private 0700 directory owned by the remote user`,
    );
  }
}

/** Result of starting the relay daemon. */
export interface RelayDaemonInfo {
  /** TCP port the relay is listening on (on the SSH host, 127.0.0.1). */
  port: number;
  /** Meta file path the relay maintains for the apex heal path. */
  metaFile: string;
  /** PID file path (for stale detection / cleanup). */
  pidFile: string;
}

/** Idle timeout in ms (30 min). No connections -> daemon exits. */
export const IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/** Max consecutive docker exec failures before daemon exits. */
export const MAX_CONSECUTIVE_FAILURES = 5;

/** Heal info the relay writes at startup. */
export interface RelayMeta {
  /** SSH-host node that launched the relay. */
  hostNodePath?: string;
  /** Node binary inside the container. */
  nodePath?: string;
  /** Docker container ID. */
  containerId?: string;
  /** Port server-main.js listens on inside the container. */
  containerPort?: number;
  /** Docker binary path on the SSH host. */
  dockerPath?: string;
  /** TCP port the relay is listening on. */
  port?: number;
  /** Daemon bundle hash the relay was started with. */
  daemonHash?: string;
  /** Log file the relay writes to. */
  logFile?: string;
}

/**
 * Start the relay daemon on the SSH host through the ExecServer.
 *
 * Writes the bundled relay script to `/tmp/artizo-<uid>/relay.cjs`, spawns it
 * with the SSH host's node, waits for the meta file to report a port, and
 * returns the port plus the meta and pid paths.
 *
 * The daemon writes `{nodePath, installPath, dockerPath, port, daemonHash,
 * logFile, containerId, containerPort}` to its meta file so the apex-side
 * `healRelay` can re-spawn it. The meta file is NOT cleaned up by the daemon -
 * it must survive idle timeout, SIGTERM, SIGKILL, and remote reboot so a later
 * reload can read it. Only the PID file is cleaned up (the PID file is the
 * stale-detection signal).
 *
 * @param params.execServer         - ExecServer for the SSH host
 * @param params.hostNodePath       - SSH-host node binary that runs the relay
 * @param params.logFile            - Relay log file on the SSH host
 * @param params.containerId        - Docker container ID
 * @param params.containerPort      - Port server-main.js listens on inside the container
 * @param params.nodePath           - Full path to node binary inside the container
 * @param params.dockerPath         - Docker binary path (on the SSH host)
 * @param params.identity           - Stable identity; keys the meta + pid paths
 * @param params.timeoutMs          - Max wait for the relay to report a port
 * @param params.relayScriptPath    - Override for the bundled daemon (tests)
 * @param params.relayScriptTargetPath - Override for the daemon copy (tests)
 */
export async function startRelayDaemon(params: {
  execServer: ExecServer;
  hostNodePath: string;
  logFile: string;
  containerId: string;
  containerPort: number;
  nodePath: string;
  dockerPath: string;
  identity: StableWorkspaceIdentity;
  timeoutMs?: number;
  relayScriptPath?: string;
  relayScriptTargetPath?: string;
}): Promise<RelayDaemonInfo> {
  const {
    execServer,
    hostNodePath,
    logFile,
    containerId,
    containerPort,
    nodePath,
    dockerPath,
    identity,
    timeoutMs = 10_000,
  } = params;
  const log = getLogger();

  const remoteFs = execServer.fs;
  // ExecServer methods are class methods on the other side; calling a
  // destructured reference loses `this`.
  const spawn = execServer.spawn?.bind(execServer);
  if (!remoteFs || !spawn) {
    throw new Error("ExecServer is missing fs or spawn; cannot start relay");
  }

  const uid = await remoteUid(execServer);
  if (uid === undefined) {
    throw new Error("Could not determine remote uid; cannot start relay");
  }

  const metaFile = stableMetaPath(identity, uid);
  const pidFile = stablePidPath(identity, uid);

  const daemonSource = await readLocalDaemon(params.relayScriptPath);
  const daemonHash = createHash("sha256")
    .update(daemonSource)
    .digest("hex")
    .slice(0, 16);

  // Reuse a live relay only when it runs the current daemon and points at the
  // current container. An older build would keep serving stale code after an
  // extension update, and a relay left behind by a rebuilt container would
  // exec into a container that no longer exists.
  const existing = await readRelayMeta(execServer, metaFile);
  const existingMatches =
    existing?.daemonHash === daemonHash &&
    existing.containerId === containerId &&
    existing.containerPort === containerPort &&
    typeof existing.port === "number" &&
    existing.port > 0;
  let existingLive = false;
  if (typeof existing?.port === "number" && existing.port > 0) {
    if (existingMatches) {
      existingLive = await isRelayLive(execServer, existing.port);
    } else {
      // Only probe a mismatched relay when its pidFile still exists; a relay
      // that exited cleanly on idle timeout already unlinked pidFile.
      let hasPidFile = false;
      try {
        await remoteFs.stat(pidFile);
        hasPidFile = true;
      } catch {
        /* missing */
      }
      if (hasPidFile) {
        existingLive = await isRelayLive(execServer, existing.port);
      }
    }
  }
  if (existingMatches && existingLive && typeof existing?.port === "number") {
    log.info(`[relay] reusing live daemon on 127.0.0.1:${existing.port}`);
    return { port: existing.port, metaFile, pidFile };
  }
  if (existing) {
    log.info(
      `[relay] replacing stale daemon (meta=${existing.daemonHash ?? "none"} current=${daemonHash}, container=${existing.containerId ?? "none"}:${existing.containerPort ?? "?"} -> ${containerId}:${containerPort})`,
    );
  }

  const scriptPath = params.relayScriptTargetPath ?? relayScriptPath(uid);
  await ensureRemoteRelayDir(execServer, relayBaseDir(uid));
  if (path.posix.dirname(scriptPath) !== relayBaseDir(uid)) {
    await ensureRemoteRelayDir(execServer, path.posix.dirname(scriptPath));
  }

  // Only SIGTERM when the old relay is actually listening; sending kill to a
  // stale pidFile after a crash risks hitting a recycled PID.
  if (existingLive) {
    await stopOldRelay(execServer, pidFile);
  }
  await rmQuiet(remoteFs, metaFile);
  await rmQuiet(remoteFs, pidFile);

  // Stage to a sibling temp file and rename so concurrent opens across
  // workspaces never see a missing or half-written relay.cjs.
  const tmpScript = `${scriptPath}.tmp.${randomBytes(4).toString("hex")}`;
  try {
    const writer = await remoteFs.write(tmpScript);
    writer.stream.write(new Uint8Array(daemonSource));
    writer.stream.end();
    await writer.done;
    await remoteFs.rename(tmpScript, scriptPath);
  } catch (err) {
    await rmQuiet(remoteFs, tmpScript);
    throw err;
  }
  log.info(`[relay] wrote relay daemon to ${scriptPath}`);

  const config = {
    containerId,
    containerPort,
    nodePath,
    dockerPath,
    port: 0,
    pidFile,
    metaFile,
    hostNodePath,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    maxFailures: MAX_CONSECUTIVE_FAILURES,
    logFile,
    spawnedBy: "extension",
    daemonHash,
  };

  const spawned = await spawn(hostNodePath, [
    scriptPath,
    JSON.stringify(config),
  ]);
  // Drain stdout and capture stderr so launcher errors surface instead of
  // disappearing behind a bare exit code or timeout.
  spawned.stdout.onDidReceiveMessage(() => {});
  const stderrChunks: Uint8Array[] = [];
  spawned.stderr.onDidReceiveMessage((d) => stderrChunks.push(d));
  let exitStatus: number | undefined;
  void spawned.onExit
    .then((e) => {
      exitStatus = e.status;
    })
    .catch(() => {});

  const port = await waitForRelayPort(
    execServer,
    metaFile,
    timeoutMs,
    () => exitStatus,
    () => Buffer.concat(stderrChunks).toString("utf-8").trim(),
  );
  log.info(`[relay] daemon listening on 127.0.0.1:${port}`);
  return { port, metaFile, pidFile };
}

/** Read the bundled relay daemon source. */
async function readLocalDaemon(override?: string): Promise<Buffer> {
  const fs = await import("node:fs/promises");
  return fs.readFile(override ?? defaultRelayScriptPath());
}

/**
 * Read and parse the relay's meta file after verifying the directory is a
 * plain 0700 dir owned by the remote user and the meta file is a plain 0600
 * file owned by them. Returns undefined when missing, unowned, or unparseable.
 */
export async function readRelayMeta(
  execServer: ExecServer,
  metaFile: string,
): Promise<RelayMeta | undefined> {
  if (typeof execServer.spawn !== "function") return undefined;
  const dir = path.posix.dirname(metaFile);
  const check = [
    `d=${shQuote(dir)}`,
    `f=${shQuote(metaFile)}`,
    `[ -d "$d" ] && [ ! -L "$d" ] && [ -O "$d" ] || exit 1`,
    `[ "$(ls -ld "$d" | cut -c1-10)" = "drwx------" ] || exit 1`,
    `[ -f "$f" ] && [ ! -L "$f" ] && [ -O "$f" ] || exit 1`,
    `[ "$(ls -l "$f" | cut -c1-10)" = "-rw-------" ] || exit 1`,
    `cat "$f"`,
  ].join("\n");
  try {
    const r = await execCapture(execServer, "sh", ["-c", check]);
    if (r.status !== 0 || !r.stdout.trim()) return undefined;
    return JSON.parse(r.stdout) as RelayMeta;
  } catch (err) {
    if (isUnsupportedExecServerError(err)) throw err;
    return undefined;
  }
}

/** True when something is accepting connections on `127.0.0.1:port`. */
export async function isRelayLive(
  execServer: ExecServer,
  port: number,
  timeoutMs = 2_000,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const connectPromise = execServer.tcpConnect("127.0.0.1", port);
  try {
    const conn = await Promise.race([
      connectPromise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(undefined);
        }, timeoutMs);
      }),
    ]);
    if (!conn) {
      // Silence late resolution/rejection if the underlying tcpConnect settles
      // after the loopback probe timed out.
      void connectPromise
        .then(({ stream, done }) => {
          try {
            stream.end();
          } catch {
            /* best effort */
          }
          void done.catch(() => {});
        })
        .catch(() => {});
      return false;
    }
    try {
      conn.stream.end();
    } catch {
      /* best effort */
    }
    void conn.done.catch(() => {});
    return true;
  } catch (err) {
    // A partial exec server (e.g. Kiro's SageMaker-derived one) rejects
    // tcpConnect outright. That is not "relay is down"; surface it so the
    // resolver reports the real cause instead of silently failing.
    if (!timedOut && isUnsupportedExecServerError(err)) throw err;
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Best-effort SIGTERM to a previous relay recorded in `pidFile`. */
async function stopOldRelay(
  execServer: ExecServer,
  pidFile: string,
): Promise<void> {
  const remoteFs = execServer.fs;
  if (!remoteFs) return;
  try {
    const stream = await remoteFs.read(pidFile);
    const chunks: Uint8Array[] = [];
    stream.onDidReceiveMessage((d) => chunks.push(d));
    await stream.onEnd;
    const pid = Buffer.concat(chunks).toString("utf-8").trim();
    if (/^\d+$/.test(pid) && Number(pid) > 1) {
      await execCapture(execServer, "kill", ["-TERM", pid]);
    }
  } catch {
    /* missing or already dead */
  }
}

async function rmQuiet(
  remoteFs: NonNullable<ExecServer["fs"]>,
  p: string,
): Promise<void> {
  try {
    await remoteFs.rm(p);
  } catch {
    /* missing */
  }
}

/**
 * Poll the meta file until the relay reports a port. Throws on timeout or if
 * the spawned process exits non-zero first.
 */
async function waitForRelayPort(
  execServer: ExecServer,
  metaFile: string,
  timeoutMs: number,
  getExitStatus: () => number | undefined,
  getStderr: () => string,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = getExitStatus();
    if (status !== undefined && status !== 0) {
      const stderr = getStderr();
      throw new Error(
        stderr
          ? `Relay daemon exited with status ${status}: ${stderr}`
          : `Relay daemon exited with status ${status}`,
      );
    }
    const meta = await readRelayMeta(execServer, metaFile);
    if (meta && typeof meta.port === "number" && meta.port > 0) {
      return meta.port;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const stderr = getStderr();
  throw new Error(
    stderr
      ? `Relay daemon did not write a port to ${metaFile} within ${timeoutMs}ms: ${stderr}`
      : `Relay daemon did not write a port to ${metaFile} within ${timeoutMs}ms`,
  );
}

/**
 * Bundled daemon path. The extension runs as CJS (`__dirname` is set); tests
 * import this module as ESM and pass `relayScriptPath` explicitly.
 */
function defaultRelayScriptPath(): string {
  if (typeof __dirname !== "undefined") {
    return path.join(__dirname, "..", "relay-daemon.cjs");
  }
  return path.join(process.cwd(), "dist", "relay-daemon.cjs");
}

