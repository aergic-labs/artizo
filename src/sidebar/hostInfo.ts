/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Machine name and OS of the Docker host.
 *
 * Local windows report the local machine. Remote windows report the SSH host,
 * where Docker actually runs, by asking it through the ExecServer.
 */

import * as os from "node:os";
import { execFilePromise } from "../utils/dockerUtils";
import {
  getActiveExecServer,
  getExecServerUnavailable,
} from "../remote/execServerCache";
import type { ExecServer } from "../remote/execServerBridge";

export interface HostInfo {
  hostname: string;
  os: string;
}

const remoteHostInfoCache = new WeakMap<ExecServer, Promise<HostInfo>>();

function localOsName(): string {
  switch (process.platform) {
    case "win32":
      return "Windows";
    case "darwin":
      return "macOS";
    case "linux":
      return "Linux";
    default:
      return process.platform;
  }
}

export async function getDockerHostInfo(): Promise<HostInfo> {
  const execServer = getActiveExecServer();
  if (execServer) {
    const cached = remoteHostInfoCache.get(execServer);
    if (cached) return cached;
    const pending = Promise.all([
      execFilePromise("hostname", []),
      execFilePromise("uname", ["-s"]),
    ])
      .then(([h, u]) => ({
        hostname: h.exitCode === 0 ? h.stdout.trim() || "unknown" : "unknown",
        os: u.exitCode === 0 ? u.stdout.trim() || "unknown" : "unknown",
      }))
      .catch(() => {
        if (remoteHostInfoCache.get(execServer) === pending) {
          remoteHostInfoCache.delete(execServer);
        }
        return { hostname: "unknown", os: "unknown" };
      });
    remoteHostInfoCache.set(execServer, pending);
    return pending;
  }
  if (getExecServerUnavailable()) {
    return { hostname: "unknown", os: "unknown" };
  }
  return { hostname: os.hostname(), os: localOsName() };
}
