/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Apex-side relay heal for State 4 (devcontainer over SSH).
 *
 * When a container window is reloaded after the relay daemon on the SSH host
 * has died (30-min idle timeout, ssh-host reboot, crash), the cached
 * `relayPort` in the authority payload points at nothing. The resolver gets
 * `Connection refused` and times out.
 *
 * This module re-spawns the relay through the zygos ExecServer, then returns
 * the new port so the resolver can bridge to it. Gated on the ExecServer
 * path (zygos experimental transport); the default `ssh -L` fallback is
 * unchanged.
 */

import * as path from "node:path";
import type { ExecServer } from "./execServerBridge";
import {
  buildRelayScript,
  relayBaseDir,
  relayFileStem,
  IDLE_TIMEOUT_MS,
  MAX_CONSECUTIVE_FAILURES,
} from "./containerProxy";

export type HealResult =
  | { kind: "ok"; relayPort: number }
  | { kind: "container-missing"; message: string }
  | { kind: "no-heal-info" }
  | { kind: "error"; message: string };

export interface HealParams {
  /** SSH host container ID (from the authority payload). */
  containerId: string;
  /**
   * Port server-main.js listens on inside the container. Optional: when
   * omitted, the value is read from the relay meta file.
   */
  containerPort?: number;
  /**
   * Server install path inside the container; `<installPath>/node` is exec'd.
   * Optional: when omitted, it is derived from the meta file's nodePath.
   */
  installPath?: string;
  /** Friendly workspace path for error messages (e.g. /home/ubuntu/foo). */
  hostWorkspacePath: string;
  /** Max wait for the relay to write its meta file. Default 10s. */
  metaFileTimeoutMs?: number;
}

/** Parsed relay meta file contents. */
export interface RelayMeta {
  port: number;
  /** SSH-host node binary that launched the relay (meta's `nodePath`). */
  hostNodePath: string;
  /** Port server-main.js listens on inside the container. */
  containerPort?: number;
  /** Server install path inside the container. */
  installPath?: string;
}

type LogFn = (msg: string) => void;

/** Remote user id on the SSH host; relay files live in /tmp/artizo-<uid>. */
async function remoteUid(
  execServer: ExecServer,
  log: LogFn,
): Promise<number | undefined> {
  const r = await remoteExec(execServer, "id", ["-u"], log);
  if (r.status !== 0) return undefined;
  const uid = parseInt(r.stdout.trim(), 10);
  return Number.isInteger(uid) && uid >= 0 ? uid : undefined;
}

/** Run a command on the SSH host via ExecServer spawn; capture stdout. */
async function remoteExec(
  execServer: ExecServer,
  command: string,
  args: string[],
  log: LogFn,
): Promise<{ stdout: string; status: number; stderr: string }> {
  if (typeof execServer.spawn !== "function") {
    throw new Error("ExecServer has no spawn");
  }
  const spawned = (await execServer.spawn(command, args)) as {
    stdout: { onDidReceiveMessage(cb: (d: Uint8Array) => void): void };
    stderr: { onDidReceiveMessage(cb: (d: Uint8Array) => void): void };
    onExit: Promise<{ status: number; message?: string }>;
  };
  const outChunks: Uint8Array[] = [];
  const errChunks: Uint8Array[] = [];
  spawned.stdout.onDidReceiveMessage((d) => outChunks.push(d));
  spawned.stderr.onDidReceiveMessage((d) => errChunks.push(d));
  const exit = await spawned.onExit;
  const stdout = Buffer.concat(outChunks).toString("utf-8");
  const stderr = Buffer.concat(errChunks).toString("utf-8").trim();
  log(
    `[relay-heal] exec ${command} ${args.join(" ")} -> status=${exit.status} stdout=${stdout.length}b stderr=${stderr.slice(0, 200)}`,
  );
  return { stdout, status: exit.status, stderr };
}

/**
 * Read and parse the relay meta file for a container via the ExecServer.
 * Returns undefined when the file is missing, unparseable, or lacks a usable
 * port/nodePath.
 */
export async function readRelayMeta(
  execServer: ExecServer,
  containerId: string,
  log: LogFn,
  uid?: number,
): Promise<RelayMeta | undefined> {
  const id = uid ?? (await remoteUid(execServer, log));
  if (id === undefined) return undefined;
  const base = relayBaseDir(id);
  const metaFile = `${base}/relay-${relayFileStem(containerId)}.meta.json`;
  // Verify the directory is a plain 0700 dir owned by the remote user and
  // the meta file is a plain 0600 file owned by them, then print it. One
  // round trip; anything else is not our file.
  const check = [
    `d=${shQuote(base)}`,
    `f=${shQuote(metaFile)}`,
    `[ -d "$d" ] && [ ! -L "$d" ] && [ -O "$d" ] || exit 1`,
    `[ "$(ls -ld "$d" | cut -c1-10)" = "drwx------" ] || exit 1`,
    `[ -f "$f" ] && [ ! -L "$f" ] && [ -O "$f" ] || exit 1`,
    `[ "$(ls -l "$f" | cut -c1-10)" = "-rw-------" ] || exit 1`,
    `cat "$f"`,
  ].join("\n");
  const meta = await remoteExec(execServer, "sh", ["-c", check], log);
  if (meta.status !== 0 || !meta.stdout.trim()) return undefined;
  try {
    const parsed = JSON.parse(meta.stdout) as {
      port?: unknown;
      nodePath?: unknown;
      containerPort?: unknown;
      installPath?: unknown;
    };
    if (typeof parsed.nodePath !== "string" || !parsed.nodePath.trim()) {
      return undefined;
    }
    // The daemon records an absolute host node path; anything else is not
    // a binary we are willing to exec.
    if (!parsed.nodePath.trim().startsWith("/")) return undefined;
    const port = Number(parsed.port);
    if (!Number.isFinite(port) || port <= 0) return undefined;
    const containerPort =
      typeof parsed.containerPort === "number" && parsed.containerPort > 0
        ? parsed.containerPort
        : undefined;
    const installPath =
      typeof parsed.installPath === "string" && parsed.installPath.trim()
        ? parsed.installPath.trim()
        : undefined;
    return {
      port,
      hostNodePath: parsed.nodePath.trim(),
      containerPort,
      installPath,
    };
  } catch {
    return undefined;
  }
}

/**
 * Quick liveness probe for the cached relay port via the ExecServer's
 * tcpConnect. Returns true if the port accepted a connection.
 */
export async function probeRelayPort(
  execServer: ExecServer,
  port: number,
  log: LogFn,
  timeoutMs = 2_000,
): Promise<boolean> {
  const timer = new Promise<boolean>((resolve) =>
    setTimeout(() => resolve(false), timeoutMs),
  );
  try {
    const connect = Promise.race([
      execServer.tcpConnect("127.0.0.1", port).then(({ stream, done }) => {
        try { stream.end(); } catch { /* best effort */ }
        void done.catch(() => { /* expected on refused */ });
        return true;
      }),
      timer,
    ]);
    const result = await connect;
    log(`[relay-heal] probe 127.0.0.1:${port} -> ${result ? "alive" : "no-response"}`);
    return result;
  } catch (err: unknown) {
    log(
      `[relay-heal] probe 127.0.0.1:${port} threw: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/**
 * Re-spawn the relay daemon on the SSH host. Returns the new port on success
 * or a typed error. Does NOT touch `execServer.tcpConnect`; the caller
 * probes first and bridges after.
 */
export async function healRelay(
  execServer: ExecServer,
  params: HealParams,
  log: LogFn,
): Promise<HealResult> {
  const {
    containerId,
    containerPort: suppliedContainerPort,
    installPath: suppliedInstallPath,
    hostWorkspacePath,
    metaFileTimeoutMs = 10_000,
  } = params;

  const friendly = friendlyName(hostWorkspacePath, containerId);

  if (typeof execServer.spawn !== "function") {
    return { kind: "error", message: "ExecServer has no spawn; cannot heal relay" };
  }

  // 1. Verify the container is still present and running.
  const inspect = await remoteExec(
    execServer,
    "docker",
    ["inspect", containerId, "--format", "{{.State.Running}}"],
    log,
  );
  if (inspect.status !== 0 || inspect.stdout.trim() !== "true") {
    return {
      kind: "container-missing",
      message: `Container for ${friendly} has been removed or stopped; rebuild required.`,
    };
  }

  // 2. Build the relay script content (same generator the workspace side uses).
  //    We re-use the meta file from the prior daemon: its `nodePath` is the
  //    exact host binary (process.execPath of the prior workspace extension
  //    host) that can re-spawn the relay, and it also carries the container
  //    port and install path. The SSH host's bundled node is NOT on PATH, so
  //    bare `node` fails. If the meta file is missing or unparseable we error
  //    clearly instead of guessing.
  const uid = await remoteUid(execServer, log);
  if (uid === undefined) {
    return {
      kind: "error",
      message: "Cannot determine the SSH host user id; cannot heal the relay.",
    };
  }
  const baseDir = relayBaseDir(uid);
  const stem = relayFileStem(containerId);
  const scriptPath = `${baseDir}/relay.mjs`;
  const pidFile = `${baseDir}/relay-${stem}.pid`;
  const metaFile = `${baseDir}/relay-${stem}.meta.json`;

  // Read nodePath from the meta file. Required: the SSH host has no `node` on
  // PATH, and `<installPath>/node` is a container path that doesn't exist on
  // the host. No fallback.
  const meta = await readRelayMeta(execServer, containerId, log, uid);
  if (!meta) {
    return {
      kind: "error",
      message: `Relay meta file missing, unparseable, or has no nodePath at ${metaFile}; cannot re-spawn. Rebuild the container.`,
    };
  }
  const hostNodePath = meta.hostNodePath;
  log(`[relay-heal] using host nodePath from meta: ${hostNodePath}`);

  // New payloads omit containerPort/installPath; take them from the meta
  // file. installPath is the container path, never derived from the host
  // node binary.
  const containerPort = suppliedContainerPort ?? meta.containerPort;
  const installPath = suppliedInstallPath ?? meta.installPath;
  if (!containerPort) {
    return {
      kind: "error",
      message: `Relay meta file at ${metaFile} has no containerPort; cannot re-spawn. Rebuild the container.`,
    };
  }
  if (!installPath) {
    return {
      kind: "error",
      message: `Relay meta file at ${metaFile} has no installPath; cannot re-spawn. Rebuild the container.`,
    };
  }

  const script = buildRelayScript({
    containerId,
    containerPort,
    nodePath: `${installPath}/node`,
    dockerPath: "docker",
    pidFile,
    metaFile,
    hostNodePath,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    maxFailures: MAX_CONSECUTIVE_FAILURES,
  });

  // 3. Ship the script to the SSH host via stdin.
  if (typeof execServer.spawn !== "function") {
    return { kind: "error", message: "ExecServer has no spawn; cannot ship relay script" };
  }
  const writeProc = (await execServer.spawn("sh", [
    "-c",
    `cat > ${shQuote(scriptPath)} && chmod 700 ${shQuote(scriptPath)}`,
  ])) as {
    stdin: { write(data: Uint8Array): void; end(): void };
    stderr: { onDidReceiveMessage(cb: (d: Uint8Array) => void): void };
    onExit: Promise<{ status: number; message?: string }>;
  };
  const writeErr: Uint8Array[] = [];
  writeProc.stderr.onDidReceiveMessage((d) => writeErr.push(d));
  const scriptBytes = Buffer.from(script, "utf-8");
  writeProc.stdin.write(new Uint8Array(scriptBytes.buffer, scriptBytes.byteOffset, scriptBytes.byteLength));
  writeProc.stdin.end();
  const writeExit = await writeProc.onExit;
  if (writeExit.status !== 0) {
    const stderr = Buffer.concat(writeErr).toString("utf-8").trim();
    log(`[relay-heal] script write failed: status=${writeExit.status} stderr=${stderr.slice(0, 200)}`);
    return {
      kind: "error",
      message: `Failed to ship relay script to SSH host: ${stderr || `exit ${writeExit.status}`}`,
    };
  }
  log(`[relay-heal] relay script shipped (${scriptBytes.length}b)`);

  // 4. Clean stale pid file, spawn the daemon detached with the nodePath
  //    from the meta file (NOT bare `node` - that's not on PATH on the SSH
  //    host). We do NOT delete the meta file: if the spawn fails, the meta
  //    file must survive so a retry can read nodePath again ("reload always
  //    works"). To detect the new daemon's write, we create a marker file
  //    after spawn and poll for the meta file to be newer than the marker.
  //    This handles the rare race where the new daemon picks the same port as
  //    the dead one (meta content would be identical, so a content compare
  //    would never fire).
  const pollTicks = Math.max(10, Math.floor(metaFileTimeoutMs / 100));
  const marker = `${baseDir}/heal-marker.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  // Build the spawn command as a single string. Use newlines instead of `;`
  // between the backgrounded nohup and the marker creation: `&;` is a syntax
  // error in dash (which is /usr/bin/sh on Ubuntu), and the apex's ExecServer
  // spawn runs `sh -c`. `&` is itself a command separator, so `nohup ... &\n:`
  // works in both bash and dash.
  const spawnCmd = [
    `rm -f ${shQuote(pidFile)}`,
    `nohup ${shQuote(hostNodePath)} ${shQuote(scriptPath)} >${shQuote(`${baseDir}/relay.log`)} 2>&1 &`,
    `: > ${shQuote(marker)}`,
    `for i in $(seq 1 ${pollTicks}); do`,
    `  [ ${shQuote(metaFile)} -nt ${shQuote(marker)} ] && cat ${shQuote(metaFile)} && rm -f ${shQuote(marker)} && exit 0`,
    `  sleep 0.1`,
    `done`,
    `rm -f ${shQuote(marker)}`,
    `echo TIMEOUT >&2`,
    `exit 1`,
  ].join("\n");
  const spawn = await remoteExec(execServer, "sh", ["-c", spawnCmd], log);
  if (spawn.status !== 0) {
    return {
      kind: "error",
      message: `Relay daemon did not report a port within ${metaFileTimeoutMs}ms (stderr: ${spawn.stderr || "none"})`,
    };
  }
  // The shell's stdout is the contents of the meta file (JSON). Parse it.
  let port: number;
  try {
    const parsed = JSON.parse(spawn.stdout.trim()) as { port?: unknown };
    port = Number(parsed.port);
  } catch (e) {
    return {
      kind: "error",
      message: `Relay reported unparseable meta: ${JSON.stringify(spawn.stdout)} (${e instanceof Error ? e.message : String(e)})`,
    };
  }
  if (!Number.isFinite(port) || port <= 0) {
    return {
      kind: "error",
      message: `Relay reported invalid port: ${JSON.stringify(spawn.stdout)}`,
    };
  }
  log(`[relay-heal] relay respawned on 127.0.0.1:${port}`);
  return { kind: "ok", relayPort: port };
}

function friendlyName(hostWorkspacePath: string, containerId: string): string {
  const trimmed = (hostWorkspacePath ?? "").trim();
  if (trimmed) {
    const base = path.posix.basename(trimmed);
    if (base) return base;
    return trimmed;
  }
  return containerId.slice(0, 12);
}

/** Single-quote a path for safe shell interpolation. */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}
