/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  setActiveExecServer,
  getActiveExecServer,
  setExecServerUnavailable,
  getExecServerUnavailable,
} from "../../src/remote/execServerCache";
import type { ExecServer } from "../../src/remote/execServerBridge";

describe("execServerCache", () => {
  beforeEach(() => {
    setActiveExecServer(undefined);
    setExecServerUnavailable(undefined);
  });

  it("returns undefined by default", () => {
    expect(getActiveExecServer()).toBeUndefined();
  });

  it("returns the cached ExecServer", () => {
    const es = { tcpConnect: vi.fn() } as unknown as ExecServer;
    setActiveExecServer(es);
    expect(getActiveExecServer()).toBe(es);
  });

  it("clears when set to undefined", () => {
    setActiveExecServer({ tcpConnect: vi.fn() } as unknown as ExecServer);
    setActiveExecServer(undefined);
    expect(getActiveExecServer()).toBeUndefined();
  });

  it("records and clears the unavailable reason", () => {
    setExecServerUnavailable("no exec server");
    expect(getExecServerUnavailable()).toBe("no exec server");
    setExecServerUnavailable(undefined);
    expect(getExecServerUnavailable()).toBeUndefined();
  });

  it("clears the unavailable reason when an ExecServer is set", () => {
    setExecServerUnavailable("no exec server");
    setActiveExecServer({ tcpConnect: vi.fn() } as unknown as ExecServer);
    expect(getExecServerUnavailable()).toBeUndefined();
  });
});