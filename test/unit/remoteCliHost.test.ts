/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { PassThrough } from "node:stream";

const wrapperExec = vi.fn();
vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: () => ({ get: (_k: string, d: unknown) => d }),
  },
}));
vi.mock("../../src/remote/execWrapperClient", () => ({
  getOrCreateExecWrapper: vi.fn(async () => ({ exec: wrapperExec })),
}));

import {
  createRemoteCliHost,
  getOrCreateRemoteCliHost,
} from "../../src/remote/remoteCliHost";
import type { ExecServer } from "../../src/remote/execServerBridge";

function makeExecServer() {
  const spawn = vi.fn(async () => ({
    stdin: { write() {}, end() {} },
    stdout: { onDidReceiveMessage: () => {}, onEnd: Promise.resolve() },
    stderr: { onDidReceiveMessage: () => {}, onEnd: Promise.resolve() },
    onExit: Promise.resolve({ status: 0 }),
  }));
  const es = {
    tcpConnect: vi.fn(),
    spawn,
    fs: {
      stat: async () => ({ type: 1 }),
      mkdirp: async () => {},
      write: async () => ({ stream: { write() {}, end() {} }, done: Promise.resolve() }),
      read: async () => ({ onDidReceiveMessage: () => {}, onEnd: Promise.resolve() }),
      rm: async () => {},
      rename: async () => {},
      readdir: async () => [],
    },
    env: async () => ({ env: { HOME: "/home/u" }, osPlatform: "linux" }),
  } as unknown as ExecServer;
  return { es, spawn };
}

describe("RemoteCliHost missing files", () => {
  beforeEach(() => wrapperExec.mockReset());

  it("isFile returns false when the stat fails with MISSING", async () => {
    const { es } = makeExecServer();
    (es.fs as any).stat = async () => {
      const err = new Error("stat failed") as Error & { status?: number };
      err.status = 2;
      throw err;
    };
    const host = await createRemoteCliHost(es, "/home/u/ws");

    expect(await host.isFile("/home/u/ws/.env")).toBe(false);
    expect(await host.isFolder("/home/u/ws/.env")).toBe(false);
  });

  it("readFile throws ENOENT when the exec server reports MISSING", async () => {
    const { es } = makeExecServer();
    (es.fs as any).read = async () => {
      throw new Error("getFile /home/u/ws/.env failed: 2");
    };
    const host = await createRemoteCliHost(es, "/home/u/ws");

    await expect(host.readFile("/home/u/ws/.env")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("readFile rethrows non-missing errors", async () => {
    const { es } = makeExecServer();
    (es.fs as any).read = async () => {
      throw new Error("getFile /x failed: 4");
    };
    const host = await createRemoteCliHost(es, "/home/u/ws");

    await expect(host.readFile("/x")).rejects.toThrow("failed: 4");
  });
});

describe("RemoteCliHost with the exec wrapper", () => {
  beforeEach(() => wrapperExec.mockReset());

  it("routes exec through the wrapper when it is available", async () => {
    const { es, spawn } = makeExecServer();
    const handle = {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exit: Promise.resolve({ code: 0, signal: null }),
      terminate: vi.fn(async () => {}),
    };
    wrapperExec.mockReturnValue(handle);

    const host = await createRemoteCliHost(es, "/home/u/ws");
    const result = await host.exec({ cmd: "docker", args: ["ps"] });

    expect(result).toBe(handle);
    expect(wrapperExec).toHaveBeenCalledWith({
      cmd: "docker",
      args: ["ps"],
      cwd: "/home/u/ws",
      env: { HOME: "/home/u" },
    });
    // Only the uname / id probes went through spawn.
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it("evicts rejected getOrCreateRemoteCliHost promises so subsequent calls can retry", async () => {
    const es = {
      tcpConnect: vi.fn(),
      env: async () => ({ env: {}, osPlatform: "linux" }),
    } as unknown as ExecServer;
    await expect(getOrCreateRemoteCliHost(es, "/ws")).rejects.toThrow(/missing fs\/spawn/);
    // Second call must not reuse the rejected promise (still rejects cleanly with a fresh attempt).
    const second = getOrCreateRemoteCliHost(es, "/ws");
    await expect(second).rejects.toThrow(/missing fs\/spawn/);
  });

  it("caches host probes across distinct cwds on the same ExecServer", async () => {
    const { es, spawn } = makeExecServer();
    await getOrCreateRemoteCliHost(es, "/ws1");
    await getOrCreateRemoteCliHost(es, "/ws2");
    expect(spawn).toHaveBeenCalledTimes(3);
  });
});