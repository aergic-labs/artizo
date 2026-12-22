/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";

// Mock vscode (required by the logger import chain)
vi.mock("vscode", () => ({
  window: {
    createOutputChannel: vi.fn(() => ({
      appendLine: vi.fn(),
      show: vi.fn(),
      dispose: vi.fn(),
    })),
  },
}));

import {
  relayBaseDir,
  relayScriptPath,
  readRelayMeta,
  stableMetaPath,
  stablePidPath,
  startRelayDaemon,
  type StableWorkspaceIdentity,
} from "../../src/remote/containerProxy";
import type { ExecServer } from "../../src/remote/execServerBridge";

/** A stateful fake ExecServer backed by an in-memory file map. */
interface FakeExecServer extends ExecServer {
  files: Map<string, string>;
  spawnCalls: Array<{ cmd: string; args: string[] }>;
  killCalls: Array<string[]>;
}

const TEST_UID = 1000;

function makeFakeExecServer(opts: {
  live?: boolean;
  uid?: number;
  dirOk?: boolean;
  metaOk?: boolean;
  spawnExitStatus?: number;
  spawnStderr?: string;
  onSpawn?: (cmd: string, args: string[], files: Map<string, string>) => void;
} = {}): FakeExecServer {
  const files = new Map<string, string>();
  const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
  const killCalls: Array<string[]> = [];
  const uid = opts.uid ?? TEST_UID;
  const dirOk = opts.dirOk ?? true;
  const metaOk = opts.metaOk ?? true;
  const makeStreamResult = (out: string, status: number) => ({
    stdin: { write: vi.fn(), end: vi.fn() },
    stdout: {
      onDidReceiveMessage: (cb: (d: Uint8Array) => void) => {
        if (out) cb(new Uint8Array(Buffer.from(out, "utf-8")));
      },
      onEnd: Promise.resolve(),
    },
    stderr: { onDidReceiveMessage: vi.fn(), onEnd: Promise.resolve() },
    onExit: Promise.resolve({ status }),
  });
  const server: FakeExecServer = {
    files,
    spawnCalls,
    killCalls,
    tcpConnect: vi.fn(async () => {
      if (opts.live) {
        return {
          stream: {
            write: vi.fn(),
            end: vi.fn(),
            onDidReceiveMessage: vi.fn(),
          },
          done: Promise.resolve(),
        };
      }
      throw new Error("ECONNREFUSED");
    }),
    env: vi.fn(async () => ({
      env: { HOME: "/home/dev" },
      osPlatform: "linux",
    })),
    fs: {
      mkdirp: vi.fn(async () => {}),
      write: vi.fn(async (p: string) => {
        let content = "";
        return {
          stream: {
            write: (d: Uint8Array) => {
              content += Buffer.from(d).toString("utf-8");
            },
            end: () => {
              files.set(p, content);
            },
          },
          done: Promise.resolve(),
        };
      }),
      read: vi.fn(async (p: string) => {
        if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
        const content = files.get(p)!;
        return {
          onDidReceiveMessage: (cb: (d: Uint8Array) => void) => {
            cb(new Uint8Array(Buffer.from(content)));
          },
          onEnd: Promise.resolve(),
        };
      }),
      stat: vi.fn(async (p: string) => {
        if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
        return { type: 1, size: 0, mtime: 0, ctime: 0 };
      }),
      rm: vi.fn(async (p: string) => {
        files.delete(p);
      }),
      rename: vi.fn(async (from: string, to: string) => {
        const v = files.get(from);
        if (v !== undefined) {
          files.set(to, v);
          files.delete(from);
        }
      }),
      readdir: vi.fn(async () => []),
    },
    spawn: vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === "id" && args[0] === "-u") {
        return makeStreamResult(`${uid}\n`, 0);
      }
      if (cmd === "sh" && args[0] === "-c") {
        const script = args[1] ?? "";
        if (script.includes("mkdir -p -m 700")) {
          return makeStreamResult("", dirOk ? 0 : 1);
        }
        if (script.includes('cat "$f"')) {
          if (!metaOk) return makeStreamResult("", 1);
          const m = script.match(/f='([^']+)'/);
          const p = m?.[1];
          if (p && files.has(p)) {
            return makeStreamResult(files.get(p)!, 0);
          }
          return makeStreamResult("", 1);
        }
      }
      if (cmd === "kill") {
        killCalls.push(args);
        return makeStreamResult("", 0);
      }
      spawnCalls.push({ cmd, args });
      opts.onSpawn?.(cmd, args, files);
      return {
        stdin: { write: vi.fn(), end: vi.fn() },
        stdout: { onDidReceiveMessage: vi.fn(), onEnd: Promise.resolve() },
        stderr: {
          onDidReceiveMessage: (cb: (d: Uint8Array) => void) => {
            if (opts.spawnStderr) {
              cb(new Uint8Array(Buffer.from(opts.spawnStderr, "utf-8")));
            }
          },
          onEnd: Promise.resolve(),
        },
        onExit:
          opts.spawnExitStatus !== undefined
            ? Promise.resolve({ status: opts.spawnExitStatus })
            : new Promise<{ status: number }>(() => {}),
      };
    }),
  };
  return server;
}

describe("containerProxy", () => {
  describe("startRelayDaemon", () => {
    const daemonSource = "// relay daemon test source";
    let daemonPath: string;
    let targetPath: string;

    const daemonHash = createHash("sha256")
      .update(daemonSource)
      .digest("hex")
      .slice(0, 16);

    function makeIdentity(workspacePath: string): StableWorkspaceIdentity {
      return {
        hostWorkspacePath: "/home/dev/app",
        workspacePath,
      };
    }

    function start(
      execServer: ExecServer,
      identity: StableWorkspaceIdentity,
      extra: Partial<Parameters<typeof startRelayDaemon>[0]> = {},
    ) {
      return startRelayDaemon({
        execServer,
        hostNodePath: "/home/dev/.kiro-server/bin/abc/node",
        logFile: "/home/dev/.artizo/logs/relay.log",
        containerId: "abc123",
        containerPort: 38517,
        nodePath: "/tmp/.artizo-server/abc/node",
        dockerPath: "docker",
        identity,
        relayScriptPath: daemonPath,
        relayScriptTargetPath: targetPath,
        ...extra,
      });
    }

    beforeEach(() => {
      daemonPath = path.join(os.tmpdir(), "relay-daemon-src.cjs");
      targetPath = path.join(os.tmpdir(), "relay-daemon-target.cjs");
      fs.writeFileSync(daemonPath, daemonSource);
    });

    it("spawns the relay through the ExecServer and returns the port", async () => {
      const identity = makeIdentity("/workspaces/abc123");
      const metaFile = stableMetaPath(identity, TEST_UID);
      const execServer = makeFakeExecServer({
        onSpawn: (_cmd, _args, files) => {
          files.set(metaFile, JSON.stringify({ port: 12345, daemonHash }));
        },
      });

      const result = await start(execServer, identity);

      expect(result.port).toBe(12345);
      expect(result.metaFile).toBe(metaFile);
      expect(result.pidFile).toBe(stablePidPath(identity, TEST_UID));
      expect(execServer.spawnCalls).toHaveLength(1);
      expect(execServer.spawnCalls[0].cmd).toBe(
        "/home/dev/.kiro-server/bin/abc/node",
      );
      expect(execServer.spawnCalls[0].args[0]).toBe(targetPath);
    });

    it("throws if the relay never reports a port", async () => {
      const identity = makeIdentity("/workspaces/timeout-test");
      const execServer = makeFakeExecServer();

      await expect(
        start(execServer, identity, { timeoutMs: 200 }),
      ).rejects.toThrow("did not write a port");
    }, 5000);

    it("writes the bundled daemon and passes the config as argv", async () => {
      const identity = makeIdentity("/workspaces/script-test");
      const metaFile = stableMetaPath(identity, TEST_UID);
      const execServer = makeFakeExecServer({
        onSpawn: (_cmd, _args, files) => {
          files.set(metaFile, JSON.stringify({ port: 22222, daemonHash }));
        },
      });

      await start(execServer, identity, { dockerPath: "/usr/bin/docker" });

      expect(execServer.files.get(targetPath)).toBe(daemonSource);
      const config = JSON.parse(execServer.spawnCalls[0].args[1] as string);
      expect(config).toMatchObject({
        containerId: "abc123",
        containerPort: 38517,
        nodePath: "/tmp/.artizo-server/abc/node",
        dockerPath: "/usr/bin/docker",
        port: 0,
        hostNodePath: "/home/dev/.kiro-server/bin/abc/node",
      });
    });

    it("cleans up stale meta and pid files before starting", async () => {
      const identity = makeIdentity("/workspaces/cleanup-test");
      const metaFile = stableMetaPath(identity, TEST_UID);
      const pidFile = stablePidPath(identity, TEST_UID);
      let metaExistedAtSpawn = true;
      let pidExistedAtSpawn = true;
      const execServer = makeFakeExecServer({
        onSpawn: (_cmd, _args, files) => {
          metaExistedAtSpawn = files.has(metaFile);
          pidExistedAtSpawn = files.has(pidFile);
          files.set(metaFile, JSON.stringify({ port: 44444, daemonHash }));
        },
      });
      execServer.files.set(metaFile, JSON.stringify({ nodePath: "/old/node" }));
      execServer.files.set(pidFile, "999999996");

      const result = await start(execServer, identity);

      // Dead relay: do not kill a potentially recycled PID, still remove stale files.
      expect(execServer.killCalls).toEqual([]);
      expect(metaExistedAtSpawn).toBe(false);
      expect(pidExistedAtSpawn).toBe(false);
      expect(result.port).toBe(44444);
    });

    it("surfaces launcher stderr when the relay exits non-zero", async () => {
      const identity = makeIdentity("/workspaces/stderr-test");
      const execServer = makeFakeExecServer({
        spawnExitStatus: 1,
        spawnStderr: "[relay] launcher spawn failed: EACCES\n",
      });

      await expect(start(execServer, identity)).rejects.toThrow(
        /exited with status 1: \[relay\] launcher spawn failed: EACCES/,
      );
    });

    it("reuses a live relay when the daemon hash and container match", async () => {
      const identity = makeIdentity("/workspaces/live");
      const metaFile = stableMetaPath(identity, TEST_UID);
      const execServer = makeFakeExecServer({ live: true });
      execServer.files.set(
        metaFile,
        JSON.stringify({
          daemonHash,
          port: 5555,
          containerId: "abc123",
          containerPort: 38517,
        }),
      );

      const result = await start(execServer, identity);

      expect(execServer.spawnCalls).toHaveLength(0);
      expect(result.port).toBe(5555);
    });

    it("replaces a live relay left over from another container", async () => {
      const identity = makeIdentity("/workspaces/rebuilt");
      const metaFile = stableMetaPath(identity, TEST_UID);
      const pidFile = stablePidPath(identity, TEST_UID);
      const execServer = makeFakeExecServer({
        live: true,
        onSpawn: (_cmd, _args, files) => {
          files.set(metaFile, JSON.stringify({ port: 7777, daemonHash }));
        },
      });
      // Same daemon, still answering, but pointed at the previous container.
      execServer.files.set(
        metaFile,
        JSON.stringify({
          daemonHash,
          port: 5555,
          containerId: "older",
          containerPort: 38517,
        }),
      );
      execServer.files.set(pidFile, "999999996");

      const result = await start(execServer, identity);

      expect(execServer.killCalls).toEqual([["-TERM", "999999996"]]);
      expect(execServer.spawnCalls).toHaveLength(1);
      expect(result.port).toBe(7777);
    });

    it("replaces a live relay when the daemon hash differs", async () => {
      const identity = makeIdentity("/workspaces/stale");
      const metaFile = stableMetaPath(identity, TEST_UID);
      const execServer = makeFakeExecServer({
        live: true,
        onSpawn: (_cmd, _args, files) => {
          files.set(metaFile, JSON.stringify({ port: 6666, daemonHash }));
        },
      });
      execServer.files.set(
        metaFile,
        JSON.stringify({ daemonHash: "old", port: 5555 }),
      );

      const result = await start(execServer, identity);

      expect(execServer.spawnCalls).toHaveLength(1);
      expect(result.port).toBe(6666);
    });

    it("throws when the ExecServer lacks fs or spawn", async () => {
      const identity = makeIdentity("/workspaces/no-fs");
      const execServer = { tcpConnect: vi.fn() } as unknown as ExecServer;

      await expect(start(execServer, identity)).rejects.toThrow(
        "missing fs or spawn",
      );
    });

    it("uses per-user /tmp/artizo-<uid> paths", () => {
      const identity = makeIdentity("/workspaces/uid-test");
      expect(relayBaseDir(1000)).toBe("/tmp/artizo-1000");
      expect(relayScriptPath(1000)).toBe("/tmp/artizo-1000/relay.cjs");
      expect(stableMetaPath(identity, 1000)).toMatch(
        /^\/tmp\/artizo-1000\/[a-f0-9]{16}\.meta\.json$/,
      );
      expect(stablePidPath(identity, 1000)).toMatch(
        /^\/tmp\/artizo-1000\/[a-f0-9]{16}\.pid$/,
      );
    });

    it("refuses to write or spawn when the remote relay dir fails ownership/mode check", async () => {
      const identity = makeIdentity("/workspaces/bad-dir");
      const execServer = makeFakeExecServer({ dirOk: false });

      await expect(start(execServer, identity)).rejects.toThrow(/0700/);
      expect(execServer.spawnCalls).toHaveLength(0);
      expect(execServer.files.size).toBe(0);
    });

    it("readRelayMeta returns undefined when dir/file ownership or mode check fails", async () => {
      const identity = makeIdentity("/workspaces/unowned-meta");
      const metaFile = stableMetaPath(identity, TEST_UID);
      const execServer = makeFakeExecServer({ metaOk: false });
      execServer.files.set(metaFile, JSON.stringify({ port: 9999 }));

      const meta = await readRelayMeta(execServer, metaFile);
      expect(meta).toBeUndefined();
    });
  });
});
