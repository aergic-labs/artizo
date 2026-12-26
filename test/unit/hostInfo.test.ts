/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockExecFilePromise,
  mockGetActiveExecServer,
  mockGetExecServerUnavailable,
} = vi.hoisted(() => ({
  mockExecFilePromise: vi.fn(),
  mockGetActiveExecServer: vi.fn(),
  mockGetExecServerUnavailable: vi.fn(),
}));

vi.mock("../../src/utils/dockerUtils.js", () => ({
  execFilePromise: mockExecFilePromise,
}));

vi.mock("../../src/remote/execServerCache", () => ({
  getActiveExecServer: mockGetActiveExecServer,
  getExecServerUnavailable: mockGetExecServerUnavailable,
}));

import { getDockerHostInfo } from "../../src/sidebar/hostInfo";

describe("getDockerHostInfo", () => {
  beforeEach(() => {
    mockExecFilePromise.mockReset();
    mockGetActiveExecServer.mockReset();
    mockGetExecServerUnavailable.mockReset();
  });

  it("reports the local machine when no ExecServer is active", async () => {
    mockGetActiveExecServer.mockReturnValue(undefined);
    mockGetExecServerUnavailable.mockReturnValue(undefined);
    const info = await getDockerHostInfo();
    expect(info.hostname).toBeTruthy();
    expect(info.os).toBeTruthy();
    expect(mockExecFilePromise).not.toHaveBeenCalled();
  });

  it("returns unknown when ExecServer is unavailable in an SSH window", async () => {
    mockGetActiveExecServer.mockReturnValue(undefined);
    mockGetExecServerUnavailable.mockReturnValue("no exec server");
    const info = await getDockerHostInfo();
    expect(info).toEqual({ hostname: "unknown", os: "unknown" });
    expect(mockExecFilePromise).not.toHaveBeenCalled();
  });

  it("asks the SSH host when an ExecServer is active", async () => {
    mockGetActiveExecServer.mockReturnValue({ spawn: vi.fn() });
    mockExecFilePromise.mockImplementation(async (cmd: string) => ({
      exitCode: 0,
      stdout: cmd === "hostname" ? "remote-box\n" : "Linux\n",
      stderr: "",
    }));

    const info = await getDockerHostInfo();

    expect(info).toEqual({ hostname: "remote-box", os: "Linux" });
    expect(mockExecFilePromise).toHaveBeenCalledWith("hostname", []);
    expect(mockExecFilePromise).toHaveBeenCalledWith("uname", ["-s"]);
  });

  it("returns unknown when the remote commands fail", async () => {
    mockGetActiveExecServer.mockReturnValue({ spawn: vi.fn() });
    mockExecFilePromise.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "boom",
    });

    const info = await getDockerHostInfo();

    expect(info).toEqual({ hostname: "unknown", os: "unknown" });
  });
});
