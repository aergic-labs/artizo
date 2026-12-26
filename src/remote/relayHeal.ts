/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Apex-side relay heal for devcontainer-over-SSH.
 *
 * When a container window is reloaded after the relay daemon on the SSH host
 * has died (30-min idle timeout, ssh-host reboot, crash), nothing listens on
 * the relay's port and the resolver's probe fails.
 *
 * This module re-spawns the relay through the ExecServer. The relay writes
 * `{nodePath, installPath, dockerPath, port, daemonHash, logFile, containerId,
 * containerPort}` to its meta file at startup, keyed by the workspace's stable
 * identity, so the apex can re-spawn it without those fields being in the
 * authority.
 */

import * as path from "node:path";
import type { ExecServer } from "./execServerBridge";
import { getDockerPath } from "../docker/execPolicy.js";
import {
  stableMetaPath,
  stablePidPath,
  relayScriptPath,
  relayLogPath,
  remoteUid,
  readRelayMeta,
  IDLE_TIMEOUT_MS,
  MAX_CONSECUTIVE_FAILURES,
  type StableWorkspaceIdentity,
} from "./containerProxy";

export type HealResult =
  | { kind: "ok" }
  | { kind: "container-missing"; message: string }
  | { kind: "no-heal-info" }
  | { kind: "error"; message: string };

export interface HealParams {
  /** Stable workspace identity; keys the meta and pid paths. */
  identity: StableWorkspaceIdentity;
  /** Max wait for the relay to report a port. Default 10s. */
  metaFileTimeoutMs?: number;
}

type LogFn = (msg: string) => void;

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
  const spawned = await execServer.spawn(command, args);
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
 * Re-spawn the relay daemon on the SSH host from the heal info in its meta
 * file. Returns a typed result; the caller probes before and bridges after.
 */
export async function healRelay(
  execServer: ExecServer,
  params: HealParams,
  log: LogFn,
): Promise<HealResult> {
  const { identity, metaFileTimeoutMs = 10_000 } = params;

  if (typeof execServer.spawn !== "function" || !execServer.fs) {
    return {
      kind: "error",
      message: "ExecServer has no spawn/fs; cannot heal relay",
    };
  }

  const uid = await remoteUid(execServer);
  if (uid === undefined) {
    return {
      kind: "error",
      message: "Could not determine remote uid; cannot heal relay",
    };
  }
  const metaFile = stableMetaPath(identity, uid);
  const pidFile = stablePidPath(identity, uid);
  const scriptPath = relayScriptPath(uid);

  // 1. Read the heal info the relay wrote at startup.
  const relayMeta = await readRelayMeta(execServer, metaFile);
  if (!relayMeta) {
    return { kind: "no-heal-info" };
  }
  if (
    typeof relayMeta.hostNodePath !== "string" ||
    !relayMeta.hostNodePath.trim() ||
    !relayMeta.hostNodePath.trim().startsWith("/") ||
    typeof relayMeta.nodePath !== "string" ||
    !relayMeta.nodePath.trim() ||
    typeof relayMeta.containerId !== "string" ||
    !relayMeta.containerId.trim() ||
    typeof relayMeta.containerPort !== "number" ||
    relayMeta.containerPort <= 0
  ) {
    return {
      kind: "error",
      message: `Relay meta file at ${metaFile} is incomplete; cannot re-spawn. Rebuild the container.`,
    };
  }
  log(`[relay-heal] using host node from meta: ${relayMeta.hostNodePath}`);

  const friendly = friendlyName(
    identity.hostWorkspacePath,
    relayMeta.containerId,
  );

  // 2. Verify the container is still present and running.
  const dockerPath = relayMeta.dockerPath ?? getDockerPath();
  const inspect = await remoteExec(
    execServer,
    dockerPath,
    ["inspect", relayMeta.containerId, "--format", "{{.State.Running}}"],
    log,
  );
  if (inspect.status !== 0 || inspect.stdout.trim() !== "true") {
    return {
      kind: "container-missing",
      message: `Container for ${friendly} has been removed or stopped; rebuild required.`,
    };
  }

  // 3. Re-spawn the daemon the extension already copied to the host.
  const config = {
    containerId: relayMeta.containerId,
    containerPort: relayMeta.containerPort,
    nodePath: relayMeta.nodePath,
    dockerPath,
    port: 0,
    pidFile,
    metaFile,
    hostNodePath: relayMeta.hostNodePath,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    maxFailures: MAX_CONSECUTIVE_FAILURES,
    logFile: relayMeta.logFile ?? relayLogPath(uid),
    spawnedBy: "heal",
    daemonHash: relayMeta.daemonHash ?? "",
  };

  // Delete the pid file first so its reappearance is the readiness signal
  // (relayDaemon writes metaFile atomically before writing pidFile).
  try {
    await execServer.fs.rm(pidFile);
  } catch {
    /* missing */
  }

  const spawned = await execServer.spawn(relayMeta.hostNodePath, [
    scriptPath,
    JSON.stringify(config),
  ]);
  spawned.stdout.onDidReceiveMessage(() => {});
  const stderrChunks: Uint8Array[] = [];
  spawned.stderr.onDidReceiveMessage((d) => stderrChunks.push(d));
  let exitStatus: number | undefined;
  void spawned.onExit
    .then((e) => {
      exitStatus = e.status;
    })
    .catch(() => {});

  // 4. Wait for the relay to write its pid file (it does so once listening).
  const error = await waitForPidFile(
    execServer,
    pidFile,
    metaFileTimeoutMs,
    () => exitStatus,
    () => Buffer.concat(stderrChunks).toString("utf-8").trim(),
  );
  if (error) {
    return {
      kind: "error",
      message: error,
    };
  }
  log(`[relay-heal] relay respawned`);
  return { kind: "ok" };
}

async function waitForPidFile(
  execServer: ExecServer,
  pidFile: string,
  timeoutMs: number,
  getExitStatus: () => number | undefined,
  getStderr: () => string,
): Promise<string | undefined> {
  const remoteFs = execServer.fs;
  if (!remoteFs) return "ExecServer has no fs";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await remoteFs.stat(pidFile);
      return undefined;
    } catch {
      /* not yet */
    }
    const status = getExitStatus();
    if (status !== undefined && status !== 0) {
      const stderr = getStderr();
      return stderr
        ? `Relay launcher exited with status ${status}: ${stderr}`
        : `Relay launcher exited with status ${status}`;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const stderr = getStderr();
  return stderr
    ? `Relay did not start within ${timeoutMs}ms: ${stderr}`
    : `Relay did not start within ${timeoutMs}ms`;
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
