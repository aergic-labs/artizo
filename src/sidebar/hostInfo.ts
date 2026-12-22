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
import { getActiveExecServer } from "../remote/execServerCache";

export interface HostInfo {
  hostname: string;
  os: string;
}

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
  if (getActiveExecServer()) {
    try {
      const [h, u] = await Promise.all([
        execFilePromise("hostname", []),
        execFilePromise("uname", ["-s"]),
      ]);
      return {
        hostname: h.exitCode === 0 ? h.stdout.trim() || "unknown" : "unknown",
        os: u.exitCode === 0 ? u.stdout.trim() || "unknown" : "unknown",
      };
    } catch {
      return { hostname: "unknown", os: "unknown" };
    }
  }
  return { hostname: os.hostname(), os: localOsName() };
}
