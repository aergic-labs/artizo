/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Module-level cache for the active remote ExecServer.
 *
 * Set at activation in SSH-class windows (RemoteSSH, or the chained
 * devcontainer-over-SSH window's parent). Read by the docker exec helpers so
 * apex-side code drives Docker on the SSH host instead of the local machine.
 * Undefined in local windows.
 */

import type { ExecServer } from "./execServerBridge";

let _active: ExecServer | undefined;
let _unavailableReason: string | undefined;

export function setActiveExecServer(execServer: ExecServer | undefined): void {
  _active = execServer;
  if (execServer) {
    _unavailableReason = undefined;
  }
}

export function getActiveExecServer(): ExecServer | undefined {
  return _active;
}

/**
 * Record why the remote ExecServer is unavailable in an SSH-class window.
 * Cleared when an ExecServer is set. Read by the docker helpers so they fail
 * with a clear message instead of silently running on the local machine.
 */
export function setExecServerUnavailable(reason: string | undefined): void {
  _unavailableReason = reason;
}

export function getExecServerUnavailable(): string | undefined {
  return _unavailableReason;
}