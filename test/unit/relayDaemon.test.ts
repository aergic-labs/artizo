/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect, vi } from "vitest";

const { mockSpawn, mockCreateServer, mockFs } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  mockCreateServer: vi.fn(),
  mockFs: {
    appendFileSync: vi.fn(),
    readFileSync: vi.fn(() => String(process.pid)),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
    unlinkSync: vi.fn(),
    mkdirSync: vi.fn(),
    chmodSync: vi.fn(),
    lstatSync: vi.fn(() => ({
      isSymbolicLink: (): boolean => false,
      isDirectory: (): boolean => true,
      mode: 0o40700,
      uid: typeof process.getuid === "function" ? process.getuid() : 0,
    })),
  },
}));
vi.mock("node:child_process", () => ({ spawn: mockSpawn }));
vi.mock("node:net", () => ({ createServer: mockCreateServer }));
vi.mock("node:fs", () => mockFs);

import {
  ensureRelayDir,
  launchDetachedDaemon,
  RELAY_DAEMON_ENV,
  startRelay,
  type RelayConfig,
} from "../../src/remote/relayDaemon";

function makeConfig(): RelayConfig {
  return {
    containerId: "abc123",
    containerPort: 38517,
    nodePath: "/tmp/.trae-server/node",
    dockerPath: "docker",
    port: 0,
    pidFile: "/tmp/artizo-1000/x.pid",
    metaFile: "/tmp/artizo-1000/x.meta.json",
    hostNodePath: "/home/dev/.kiro-server/bin/abc/node",
    idleTimeoutMs: 60_000,
    maxFailures: 5,
    logFile: "/tmp/artizo-1000/relay.log",
    spawnedBy: "extension",
    daemonHash: "abc",
  };
}

describe("relayDaemon", () => {
  describe("startRelay", () => {
    it("listens, writes pid/meta, and pipes docker exec per connection", () => {
      vi.useFakeTimers();
      try {
        let handler: ((socket: unknown) => void) | undefined;
        const server = {
          listen: vi.fn((_port: number, _host: string, cb: () => void) => cb()),
          address: vi.fn(() => ({ port: 5000 })),
          on: vi.fn(),
        };
        mockCreateServer.mockImplementation(
          (_opts: unknown, cb: (socket: unknown) => void) => {
            handler = cb;
            return server;
          },
        );

        const stderrHandlers: Array<(chunk: Buffer) => void> = [];
        const child = {
          stdin: { on: vi.fn() },
          stdout: { pipe: vi.fn(), once: vi.fn() },
          stderr: {
            on: vi.fn((ev: string, cb: (chunk: Buffer) => void) => {
              if (ev === "data") stderrHandlers.push(cb);
            }),
          },
          on: vi.fn(),
          kill: vi.fn(),
        };
        mockSpawn.mockReturnValue(child);

        const cfg = makeConfig();
        startRelay(cfg);

        expect(mockCreateServer).toHaveBeenCalledWith(
          { pauseOnConnect: true },
          expect.any(Function),
        );
        expect(mockFs.mkdirSync).toHaveBeenCalledWith(
          "/tmp/artizo-1000",
          { recursive: true },
        );
        expect(mockFs.mkdirSync).toHaveBeenCalledWith(
          "/tmp/artizo-1000",
          { mode: 0o700 },
        );
        expect(server.listen).toHaveBeenCalledWith(
          0,
          "127.0.0.1",
          expect.any(Function),
        );

        expect(mockFs.writeFileSync).toHaveBeenCalledWith(
          cfg.pidFile,
          expect.any(String),
          { mode: 0o600 },
        );
        const tmpMetaPath = `${cfg.metaFile}.tmp.${process.pid}`;
        const metaCall = mockFs.writeFileSync.mock.calls.find(
          (c) => c[0] === tmpMetaPath,
        );
        expect(metaCall).toBeDefined();
        expect(metaCall![2]).toEqual({ mode: 0o600 });
        expect(mockFs.renameSync).toHaveBeenCalledWith(tmpMetaPath, cfg.metaFile);
        // metaFile must be renamed into place before pidFile is written.
        const renameOrder = mockFs.renameSync.mock.invocationCallOrder[0];
        const pidWriteIdx = mockFs.writeFileSync.mock.calls.findIndex(
          (c) => c[0] === cfg.pidFile,
        );
        const pidOrder = mockFs.writeFileSync.mock.invocationCallOrder[pidWriteIdx];
        expect(renameOrder).toBeLessThan(pidOrder);
        expect(JSON.parse(metaCall![1] as string)).toMatchObject({
          hostNodePath: cfg.hostNodePath,
          nodePath: cfg.nodePath,
          containerId: cfg.containerId,
          containerPort: cfg.containerPort,
          dockerPath: cfg.dockerPath,
          port: 5000,
          daemonHash: cfg.daemonHash,
          logFile: cfg.logFile,
        });

        const socket = {
          on: vi.fn(),
          pipe: vi.fn(),
          resume: vi.fn(),
          destroy: vi.fn(),
        };
        handler!(socket);

        expect(mockSpawn).toHaveBeenCalledWith(
          cfg.dockerPath,
          [
            "exec",
            "-i",
            cfg.containerId,
            cfg.nodePath,
            "-e",
            expect.any(String),
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        );
        expect(socket.pipe).toHaveBeenCalledWith(child.stdin);
        expect(child.stdout.pipe).toHaveBeenCalledWith(socket);
        expect(socket.resume).toHaveBeenCalled();

        // docker exec stderr is logged.
        stderrHandlers[0]?.(Buffer.from("No such container\n"));
        expect(mockFs.appendFileSync).toHaveBeenCalledWith(
          cfg.logFile,
          expect.stringContaining("docker exec stderr: No such container"),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not unlink pidFile when another relay owns it", () => {
      mockFs.unlinkSync.mockClear();
      mockFs.readFileSync.mockReturnValueOnce("999999");

      let serverErrorHandler: ((err: Error) => void) | undefined;
      const server = {
        listen: vi.fn(),
        address: vi.fn(() => ({ port: 5000 })),
        on: vi.fn((ev: string, cb: (err: Error) => void) => {
          if (ev === "error") serverErrorHandler = cb;
        }),
      };
      mockCreateServer.mockReturnValue(server);
      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation((() => undefined) as never);
      try {
        startRelay(makeConfig());
        serverErrorHandler!(new Error("EADDRINUSE"));
        expect(mockFs.unlinkSync).not.toHaveBeenCalled();
      } finally {
        exitSpy.mockRestore();
      }
    });
  });

  describe("ensureRelayDir", () => {
    it("refuses a symlink relay dir", () => {
      mockFs.lstatSync.mockReturnValueOnce({
        isSymbolicLink: () => true,
        isDirectory: () => false,
        mode: 0o120777,
        uid: 1000,
      });
      expect(() => ensureRelayDir("/tmp/artizo-1000")).toThrow(
        /not a directory/,
      );
    });

    it("refuses a non-directory relay path", () => {
      mockFs.lstatSync.mockReturnValueOnce({
        isSymbolicLink: () => false,
        isDirectory: () => false,
        mode: 0o100600,
        uid: 1000,
      });
      expect(() => ensureRelayDir("/tmp/artizo-1000")).toThrow(
        /not a directory/,
      );
    });
  });

  describe("launchDetachedDaemon", () => {
    it("re-execs a detached copy with the daemon env flag", () => {
      const child = { unref: vi.fn(), on: vi.fn() };
      mockSpawn.mockReturnValue(child);
      const config: RelayConfig = {
        containerId: "abc123",
        containerPort: 38517,
        nodePath: "/tmp/.trae-server/node",
        dockerPath: "docker",
        port: 0,
        pidFile: "/tmp/.artizo/relays/x.pid",
        metaFile: "/tmp/.artizo/relays/x.meta.json",
        hostNodePath: "/home/dev/.kiro-server/bin/abc/node",
        idleTimeoutMs: 1,
        maxFailures: 1,
        logFile: "/tmp/relay.log",
        spawnedBy: "extension",
        daemonHash: "abc",
      };

      const { child: launched, getError } = launchDetachedDaemon(config);

      expect(launched).toBe(child);
      expect(getError()).toBeUndefined();
      expect(mockSpawn).toHaveBeenCalledWith(
        process.execPath,
        [process.argv[1], JSON.stringify(config)],
        expect.objectContaining({
          detached: true,
          stdio: "ignore",
          env: expect.objectContaining({ [RELAY_DAEMON_ENV]: "1" }),
        }),
      );
      expect(child.unref).toHaveBeenCalled();
      expect(child.on).toHaveBeenCalledWith("error", expect.any(Function));
    });
  });
});