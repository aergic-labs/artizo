/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: () => ({ get: (_k: string, d: unknown) => d }),
  },
  window: {
    createOutputChannel: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
      appendLine: vi.fn(),
    }),
  },
}));
import {
  ExecWrapperClient,
  getOrCreateExecWrapper,
  setExecWrapperExtensionPath,
  startExecWrapper,
} from "../../src/remote/execWrapperClient";
import { createRemoteCliHost } from "../../src/remote/remoteCliHost";
import type { ExecServer, SpawnedCommand } from "../../src/remote/execServerBridge";

/**
 * Fake spawned exec-wrapper process: decodes frames written to stdin and lets the test
 * push frames back through stdout.
 */
function fakeWrapper() {
  const frames: Array<{ type: number; id: number; payload: Buffer }> = [];
  const stdoutCbs: Array<(d: Uint8Array) => void> = [];
  const stderrCbs: Array<(d: Uint8Array) => void> = [];
  let buf = Buffer.alloc(0);
  let exitResolve!: (v: { status: number }) => void;
  const onExit = new Promise<{ status: number }>((r) => (exitResolve = r));

  const proc: SpawnedCommand = {
    stdin: {
      write(data: Uint8Array) {
        buf = Buffer.concat([buf, Buffer.from(data)]);
        while (buf.length >= 9) {
          const type = buf[0];
          const id = buf.readUInt32BE(1);
          const len = buf.readUInt32BE(5);
          if (buf.length < 9 + len) return;
          frames.push({ type, id, payload: buf.subarray(9, 9 + len) });
          buf = buf.subarray(9 + len);
        }
      },
      end() {},
    },
    stdout: { onDidReceiveMessage: (cb) => stdoutCbs.push(cb), onEnd: Promise.resolve() },
    stderr: { onDidReceiveMessage: (cb) => stderrCbs.push(cb), onEnd: Promise.resolve() },
    onExit,
  };

  const sendFrame = (type: number, id: number, payload: Buffer, split = false) => {
    const hdr = Buffer.alloc(9);
    hdr[0] = type;
    hdr.writeUInt32BE(id, 1);
    hdr.writeUInt32BE(payload.length, 5);
    const all = Buffer.concat([hdr, payload]);
    if (split) {
      for (const chunk of [all.subarray(0, 4), all.subarray(4, 11), all.subarray(11)]) {
        for (const cb of stdoutCbs) cb(new Uint8Array(chunk));
      }
    } else {
      for (const cb of stdoutCbs) cb(new Uint8Array(all));
    }
  };

  return { proc, frames, sendFrame, exitResolve };
}

const flush = () => new Promise((r) => setImmediate(r));

describe("ExecWrapperClient", () => {
  it("sends EXEC and routes stdout/stderr/exit back", async () => {
    const wrapper = fakeWrapper();
    const client = new ExecWrapperClient(wrapper.proc);

    const handle = client.exec({ cmd: "ls", args: ["-l"], cwd: "/tmp", env: { A: "1" } });
    await flush();

    expect(wrapper.frames).toHaveLength(1);
    expect(wrapper.frames[0].type).toBe(1);
    expect(wrapper.frames[0].id).toBe(1);
    expect(JSON.parse(wrapper.frames[0].payload.toString())).toEqual({
      cmd: "ls",
      args: ["-l"],
      cwd: "/tmp",
      env: { A: "1" },
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    handle.stdout.on("data", (d: Buffer) => out.push(d));
    handle.stderr.on("data", (d: Buffer) => err.push(d));

    // Deliberately split the frames across reads to exercise buffering.
    wrapper.sendFrame(101, 1, Buffer.from("hello"), true);
    wrapper.sendFrame(102, 1, Buffer.from("oops"), true);
    wrapper.sendFrame(103, 1, Buffer.from(JSON.stringify({ code: 3 })), true);
    await flush();

    expect(Buffer.concat(out).toString()).toBe("hello");
    expect(Buffer.concat(err).toString()).toBe("oops");
    await expect(handle.exit).resolves.toEqual({ code: 3, signal: null });
  });

  it("writes STDIN and STDIN_END frames", async () => {
    const wrapper = fakeWrapper();
    const client = new ExecWrapperClient(wrapper.proc);
    const handle = client.exec({ cmd: "cat" });
    await flush();

    handle.stdin.write(Buffer.from("abc"));
    handle.stdin.end();
    await flush();

    const types = wrapper.frames.map((f) => f.type);
    expect(types).toEqual([1, 2, 3]);
    expect(wrapper.frames[1].payload.toString()).toBe("abc");
  });

  it("sends TERMINATE for terminate()", async () => {
    const wrapper = fakeWrapper();
    const client = new ExecWrapperClient(wrapper.proc);
    const handle = client.exec({ cmd: "sleep", args: ["10"] });
    await flush();

    await handle.terminate();
    await flush();

    expect(wrapper.frames.map((f) => f.type)).toEqual([1, 4]);
    expect(wrapper.frames[1].id).toBe(1);
  });

  it("rejects pending execs when the wrapper exits", async () => {
    const wrapper = fakeWrapper();
    const client = new ExecWrapperClient(wrapper.proc);
    const handle = client.exec({ cmd: "sleep", args: ["10"] });
    const settled = handle.exit.catch((e: Error) => e);
    await flush();

    wrapper.exitResolve({ status: 1 });
    await flush();

    expect((await settled as Error).message).toMatch(/exec wrapper exited/);
  });

  it("surfaces wrapper ERROR frames as rejection with the parsed message", async () => {
    const wrapper = fakeWrapper();
    const client = new ExecWrapperClient(wrapper.proc);
    const handle = client.exec({ cmd: "nope" });
    const settled = handle.exit.catch((e: Error) => e);
    await flush();

    wrapper.sendFrame(104, 1, Buffer.from(JSON.stringify({ message: "no such file" })));
    await flush();

    expect(((await settled) as Error).message).toBe("no such file");
  });

  it("rejects exec() after the wrapper exits", async () => {
    const wrapper = fakeWrapper();
    const client = new ExecWrapperClient(wrapper.proc);
    wrapper.exitResolve({ status: 0 });
    await flush();

    expect(client.isClosed()).toBe(true);
    expect(() => client.exec({ cmd: "ls" })).toThrow(/closed/);
  });

  it("marks closed and rejects pending execs on shutdown()", async () => {
    const wrapper = fakeWrapper();
    const client = new ExecWrapperClient(wrapper.proc);
    const handle = client.exec({ cmd: "sleep", args: ["10"] });
    const settled = handle.exit.catch((e: Error) => e);
    await flush();

    client.shutdown();
    expect(client.isClosed()).toBe(true);
    expect(((await settled) as Error).message).toMatch(/shut down/);
    expect(() => client.exec({ cmd: "ls" })).toThrow(/closed/);
  });
});

describe("getOrCreateExecWrapper", () => {
  it("returns undefined and does not cache without an extension path", async () => {
    setExecWrapperExtensionPath(undefined);
    const es = { tcpConnect: vi.fn() } as unknown as ExecServer;
    await expect(getOrCreateExecWrapper(es)).resolves.toBeUndefined();
  });

  it("caches one promise per ExecServer", async () => {
    setExecWrapperExtensionPath("/nonexistent-extension");
    const es = {
      tcpConnect: vi.fn(),
      spawn: vi.fn(),
      fs: {},
      env: async () => ({ env: {}, osPlatform: "linux" }),
    } as unknown as ExecServer;
    const a = getOrCreateExecWrapper(es);
    const b = getOrCreateExecWrapper(es);
    expect(a).toBe(b);
    // Binary is missing, so the wrapper is unavailable.
    await expect(a).resolves.toBeUndefined();
  });
});

describe("startExecWrapper install", () => {
  function makeTempExt(payload: Buffer): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "exec-wrapper-test-"));
    const binDir = path.join(dir, "tools", "exec-wrapper");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "exec-wrapper-linux-x64"), payload);
    return dir;
  }

  function makeInstallExecServer(remoteStat: { type: number; size: number } | Error) {
    const writtenPaths: string[] = [];
    const renamed: Array<[string, string]> = [];
    const spawnedCmds: Array<{ cmd: string; args: string[] }> = [];
    const es: ExecServer = {
      tcpConnect: vi.fn(),
      env: async () => ({ env: { HOME: "/home/dev" }, osPlatform: "linux" }),
      spawn: vi.fn(async (cmd: string, args: string[]) => {
        spawnedCmds.push({ cmd, args });
        if (cmd === "uname") {
          return {
            stdin: { write() {}, end() {} },
            stdout: {
              onDidReceiveMessage: (cb) => cb(new Uint8Array(Buffer.from("x86_64\n"))),
              onEnd: Promise.resolve(),
            },
            stderr: { onDidReceiveMessage() {}, onEnd: Promise.resolve() },
            onExit: Promise.resolve({ status: 0 }),
          };
        }
        if (cmd === "chmod") {
          return {
            stdin: { write() {}, end() {} },
            stdout: { onDidReceiveMessage() {}, onEnd: Promise.resolve() },
            stderr: { onDidReceiveMessage() {}, onEnd: Promise.resolve() },
            onExit: Promise.resolve({ status: 0 }),
          };
        }
        return {
          stdin: { write() {}, end() {} },
          stdout: { onDidReceiveMessage() {}, onEnd: Promise.resolve() },
          stderr: { onDidReceiveMessage() {}, onEnd: Promise.resolve() },
          onExit: new Promise<{ status: number }>(() => {}),
        };
      }),
      fs: {
        stat: vi.fn(async () => {
          if (remoteStat instanceof Error) throw remoteStat;
          return { ...remoteStat, mtime: 0, ctime: 0 };
        }),
        mkdirp: vi.fn(async () => {}),
        write: vi.fn(async (p: string) => {
          writtenPaths.push(p);
          return {
            stream: { write() {}, end() {} },
            done: Promise.resolve(),
          };
        }),
        read: vi.fn(),
        rm: vi.fn(),
        rename: vi.fn(async (from: string, to: string) => {
          renamed.push([from, to]);
        }),
        readdir: vi.fn(async () => []),
      },
    };
    return { es, writtenPaths, renamed, spawnedCmds };
  }

  it("skips upload when the remote binary already has the same size", async () => {
    const payload = Buffer.from("wrapper-binary-bytes");
    const extDir = makeTempExt(payload);
    try {
      const { es, writtenPaths, renamed, spawnedCmds } = makeInstallExecServer({
        type: 1,
        size: payload.length,
      });
      const client = await startExecWrapper(es, extDir);
      expect(client).toBeDefined();
      expect(writtenPaths).toEqual([]);
      expect(renamed).toEqual([]);
      expect(spawnedCmds.map((c) => c.cmd)).toEqual([
        "uname",
        "/home/dev/.artizo/exec-wrapper/exec-wrapper-linux-x64",
      ]);
    } finally {
      fs.rmSync(extDir, { recursive: true, force: true });
    }
  });

  it("stages to a sibling temp file, chmods it, and renames into place when missing or different size", async () => {
    const payload = Buffer.from("wrapper-binary-bytes");
    const extDir = makeTempExt(payload);
    try {
      const { es, writtenPaths, renamed, spawnedCmds } = makeInstallExecServer({
        type: 1,
        size: payload.length + 10,
      });
      const client = await startExecWrapper(es, extDir);
      expect(client).toBeDefined();
      const target = "/home/dev/.artizo/exec-wrapper/exec-wrapper-linux-x64";
      expect(writtenPaths).toHaveLength(1);
      expect(writtenPaths[0]).toMatch(
        /^\/home\/dev\/\.artizo\/exec-wrapper\/exec-wrapper-linux-x64\.tmp\.[0-9a-f]{8}$/,
      );
      expect(renamed).toEqual([[writtenPaths[0], target]]);
      expect(spawnedCmds).toContainEqual({
        cmd: "chmod",
        args: ["+x", writtenPaths[0]],
      });
    } finally {
      fs.rmSync(extDir, { recursive: true, force: true });
    }
  });

  it("aborts install and removes temp file when chmod +x exits non-zero", async () => {
    const payload = Buffer.from("wrapper-binary-bytes");
    const extDir = makeTempExt(payload);
    try {
      const { es, writtenPaths, renamed } = makeInstallExecServer(new Error("ENOENT"));
      const origSpawn = es.spawn!;
      es.spawn = vi.fn(async (cmd: string, args: string[]) => {
        if (cmd === "chmod") {
          return {
            stdin: { write() {}, end() {} },
            stdout: { onDidReceiveMessage() {}, onEnd: Promise.resolve() },
            stderr: { onDidReceiveMessage() {}, onEnd: Promise.resolve() },
            onExit: Promise.resolve({ status: 1 }),
          };
        }
        return origSpawn(cmd, args);
      });
      const client = await startExecWrapper(es, extDir);
      expect(client).toBeUndefined();
      expect(writtenPaths).toHaveLength(1);
      expect(renamed).toEqual([]);
      expect(es.fs!.rm).toHaveBeenCalledWith(writtenPaths[0]);
    } finally {
      fs.rmSync(extDir, { recursive: true, force: true });
    }
  });

  it("evicts cached wrapper from getOrCreateExecWrapper when it exits", async () => {
    const payload = Buffer.from("wrapper-binary-bytes");
    const extDir = makeTempExt(payload);
    try {
      setExecWrapperExtensionPath(extDir);
      const exitResolvers: Array<(v: { status: number }) => void> = [];
      const { es } = makeInstallExecServer({ type: 1, size: payload.length });
      const origSpawn = es.spawn!;
      es.spawn = vi.fn(async (cmd: string, args: string[]) => {
        if (cmd.includes("exec-wrapper-linux-x64")) {
          let resolveExit!: (v: { status: number }) => void;
          const onExit = new Promise<{ status: number }>((r) => (resolveExit = r));
          exitResolvers.push(resolveExit);
          return {
            stdin: { write() {}, end() {} },
            stdout: { onDidReceiveMessage() {}, onEnd: Promise.resolve() },
            stderr: { onDidReceiveMessage() {}, onEnd: Promise.resolve() },
            onExit,
          };
        }
        return origSpawn(cmd, args);
      });

      const first = await getOrCreateExecWrapper(es);
      expect(first).toBeDefined();
      expect(await getOrCreateExecWrapper(es)).toBe(first);

      exitResolvers[0]({ status: 1 });
      await flush();

      const second = await getOrCreateExecWrapper(es);
      expect(second).toBeDefined();
      expect(second).not.toBe(first);
    } finally {
      setExecWrapperExtensionPath(undefined);
      fs.rmSync(extDir, { recursive: true, force: true });
    }
  });
});

describe("RemoteCliHost exec fallback", () => {
  it("uses ExecServer.spawn when the wrapper is unavailable", async () => {
    setExecWrapperExtensionPath(undefined);
    const writes: Uint8Array[] = [];
    const spawn = vi.fn(async () => {
      let exitResolve!: (v: { status: number }) => void;
      const onExit = new Promise<{ status: number }>((r) => (exitResolve = r));
      setTimeout(() => exitResolve({ status: 0 }), 0);
      return {
        stdin: { write: (d: Uint8Array) => writes.push(d), end() {} },
        stdout: { onDidReceiveMessage: () => {}, onEnd: Promise.resolve() },
        stderr: { onDidReceiveMessage: () => {}, onEnd: Promise.resolve() },
        onExit,
      } satisfies SpawnedCommand;
    });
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

    const host = await createRemoteCliHost(es, "/home/u/ws");
    const handle = await host.exec({ cmd: "docker", args: ["ps"], cwd: "/home/u/ws" });
    await flush();

    // uname + id -u + id -g, then the exec itself.
    expect(spawn).toHaveBeenCalledTimes(4);
    expect(spawn).toHaveBeenLastCalledWith("docker", ["ps"], {
      cwd: "/home/u/ws",
      env: { HOME: "/home/u" },
    });
    await expect(handle.exit).resolves.toEqual({ code: 0, signal: null });
  });
});