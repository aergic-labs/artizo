/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import vscodeMock from "../__mocks__/vscode";

vi.mock("vscode", () => ({ default: vscodeMock, ...vscodeMock }));

// Mock download + checksum so installServer doesn't make real HTTP requests.
vi.mock("../../src/remote/download", () => ({
  downloadToBuffer: vi.fn().mockResolvedValue(Buffer.alloc(0)),
  putDownloadCache: vi.fn().mockResolvedValue(undefined),
  evictDownloadCache: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/remote/checksum", () => ({
  fetchExpectedChecksum: vi.fn().mockResolvedValue({ reason: "no-source" }),
  verifyHash: vi.fn().mockReturnValue(true),
  computeHash: vi.fn().mockReturnValue(""),
}));

vi.mock("../../src/utils/logger", () => ({
  getLogger: () => ({ info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), trace: vi.fn(), show: vi.fn(), append: vi.fn() }),
}));

vi.mock("node:fs", async () => ({
  ...(await vi.importActual("node:fs")),
  readFileSync: vi.fn(),
}));

const { mockDockerSpawn } = vi.hoisted(() => ({
  mockDockerSpawn: vi.fn(),
}));

vi.mock("../../src/utils/dockerUtils", () => ({
  dockerExec: vi.fn(),
  execFilePromise: vi.fn(),
  dockerSpawn: mockDockerSpawn,
  childPipes: (c: any) => ({ stdin: c.stdin, stdout: c.stdout, stderr: c.stderr }),
}));

vi.mock("../../src/remote/bootstrap", () => {
  const mockBootstrapBusybox = vi.fn().mockResolvedValue(undefined);
  const mockDeployTools = vi.fn().mockResolvedValue(undefined);
  const mockRunSetup = vi.fn().mockResolvedValue({ home: "/root" });
  return {
    BUNDLED_BUSYBOX_VERSION: "1.37.0-r35",
    ContainerBootstrap: vi.fn(function () {
      return {
        bootstrapBusybox: mockBootstrapBusybox,
        deployTools: mockDeployTools,
        runSetup: mockRunSetup,
      };
    }),
    __mockBootstrapBusybox: mockBootstrapBusybox,
    __mockDeployTools: mockDeployTools,
    __mockRunSetup: mockRunSetup,
  };
});

const { mockReadKiroToken } = vi.hoisted(() => ({
  mockReadKiroToken: vi.fn(),
}));

vi.mock("../../src/platform", () => ({
  getPlatformAdapter: vi.fn().mockResolvedValue({
    readAuthFiles: mockReadKiroToken,
    getServerInstallRoot: vi.fn(),
    name: "Kiro",
    serverApplicationName: "kiro-server",
    dataFolderName: ".kiro",
    getServerDownloadUrl: vi.fn(
      (commit: string) => ({
        url: `https://update.code.visualstudio.com/commit:${commit}/server-linux-x64/stable`,
        type: "auto" as const,
      }),
    ),
  }),
}));

vi.mock("node:crypto", async () => {
  const actual =
    await vi.importActual<typeof import("node:crypto")>("node:crypto");
  return {
    createHash: actual.createHash,
    randomUUID: () => "test-uuid-1234-5678-abcd-ef0123456789",
    randomBytes: () => Buffer.from("0123456789abcdef", "hex"),
  };
});

import {
  ServerManager,
  validateArch,
  buildStartCommand,
  parseProbeOutput,
  isValidDockerUser,
  resolveAuthHost,
  type ServerManagerOptions,
} from "../../src/remote/serverManager";
import type { ProductInfo } from "../../src/remote/productInfo";
import { settingsHash } from "../../src/config/machineSettings";
// Access mock internals via the mocked module
const bootstrapModule = (await import("../../src/remote/bootstrap")) as any;
const {
  ContainerBootstrap,
  __mockBootstrapBusybox,
  __mockDeployTools,
  __mockRunSetup,
} = bootstrapModule;
const mockBootstrapBusybox = __mockBootstrapBusybox as ReturnType<typeof vi.fn>;
const mockDeployTools = __mockDeployTools as ReturnType<typeof vi.fn>;
const mockRunSetup = __mockRunSetup as ReturnType<typeof vi.fn>;

function createMockHost() {
  return {
    dockerExec: vi
      .fn()
      .mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }),
    dockerPath: "docker",
  };
}

let mockHost = createMockHost();

/**
 * Helper to set up sequential mock responses for host.dockerExec.
 * Each call to dockerExec will consume the next response in the array.
 * A response with `probeFields` emits the probeContainer nonce-marker
 * format: the nonce is extracted from the command's ARTPROBE marker.
 */
function setupExecFileResponses(
  responses: Array<{
    stdout?: string;
    stderr?: string;
    exitCode?: number;
    /** arch, commit, present, nohup, PATH. The busybox-version field defaults
     *  to "yes" unless `busyboxCurrent` is specified. */
    probeFields?: [string, string, string, string, string];
    busyboxCurrent?: "yes" | "no";
    /** Marks the response consumed by `probeUserEnv` (cat /proc/self/environ). */
    userEnvProbe?: boolean;
  }>,
) {
  mockHost.dockerExec.mockReset();
  let callIndex = 0;

  mockHost.dockerExec.mockImplementation(
    (_containerId: string, command: string[], _options?: any) => {
      const response = responses[callIndex] ?? {
        stdout: "",
        stderr: "",
        exitCode: 1,
      };
      callIndex++;

      let stdout = response.stdout ?? "";
      if (response.probeFields) {
        const m = command.join(" ").match(/ARTPROBE-[0-9a-f]+/);
        const [arch, commit, present, nohup, path] = response.probeFields;
        const bb = response.busyboxCurrent ?? "yes";
        stdout = `${m?.[0] ?? "ARTPROBE-unknown"}\n${[arch, commit, present, nohup, bb, path].join("\n")}\n`;
      }
      if (response.userEnvProbe) {
        // probeUserEnv runs `<shell> <flag> 'echo -n <nonce>; cat
        // /proc/self/environ; echo -n <nonce>'`. Synthesize a nonce-delimited
        // body with a dummy env var so the probe returns a non-empty env and
        // does not fall back to printenv (which would consume an extra
        // response and shift call indices).
        const m = command
          .join(" ")
          .match(new RegExp("echo -n ([^;]+); cat /proc/self/environ"));
        const nonce = m?.[1] ?? "unknown-nonce";
        stdout = `${nonce}DUMMY=1${nonce}`;
      }
      const { stderr = "", exitCode = 0 } = response;

      if (exitCode !== 0) {
        return Promise.resolve({ exitCode, stdout, stderr });
      }
      return Promise.resolve({ exitCode: 0, stdout, stderr });
    },
  );
}

const TEST_PRODUCT_INFO: ProductInfo = {
  commit: "abc123def456789",
  quality: "stable",
  version: "1.0.0",
  release: "1.0.0",
  verifyChecksum: false,
  onNoChecksum: "warn",
  serverApplicationName: "kiro-reh",
  serverDataFolderName: ".kiro-server",
};

describe("serverManager", () => {
  describe("validateArch", () => {
    it("maps x86_64 to x64", () => {
      expect(validateArch("x86_64")).toBe("x64");
    });

    it("maps x86_64 with trailing newline to x64", () => {
      expect(validateArch("x86_64\n")).toBe("x64");
    });

    it("maps aarch64 to arm64", () => {
      expect(validateArch("aarch64")).toBe("arm64");
    });

    it("maps arm64 to arm64", () => {
      expect(validateArch("arm64")).toBe("arm64");
    });

    it("throws for unsupported architecture", () => {
      expect(() => validateArch("mips")).toThrow(
        'Unsupported architecture: "mips"',
      );
    });
  });

  describe("isValidDockerUser", () => {
    it("accepts POSIX usernames", () => {
      expect(isValidDockerUser("dev")).toBe(true);
      expect(isValidDockerUser("vscode")).toBe(true);
      expect(isValidDockerUser("_dev")).toBe(true);
      expect(isValidDockerUser("dev-user")).toBe(true);
      expect(isValidDockerUser("dev_user")).toBe(true);
      expect(isValidDockerUser("user123")).toBe(true);
    });

    it("accepts numeric uids", () => {
      expect(isValidDockerUser("0")).toBe(true);
      expect(isValidDockerUser("1000")).toBe(true);
      expect(isValidDockerUser("65534")).toBe(true);
    });

    it("accepts uid:gid pairs", () => {
      expect(isValidDockerUser("1000:1000")).toBe(true);
      expect(isValidDockerUser("0:0")).toBe(true);
    });

    it("rejects argument injection attempts", () => {
      expect(isValidDockerUser("--privileged")).toBe(false);
      expect(isValidDockerUser("--user=root")).toBe(false);
      expect(isValidDockerUser("-u")).toBe(false);
      expect(isValidDockerUser("-v")).toBe(false);
    });

    it("rejects shell metacharacters", () => {
      expect(isValidDockerUser("FOO;BAR:baz")).toBe(false);
      expect(isValidDockerUser("dev;rm -rf /")).toBe(false);
      expect(isValidDockerUser("dev$(whoami)")).toBe(false);
      expect(isValidDockerUser("dev`whoami`")).toBe(false);
      expect(isValidDockerUser("dev|cat")).toBe(false);
      expect(isValidDockerUser("dev && whoami")).toBe(false);
    });

    it("rejects empty and whitespace", () => {
      expect(isValidDockerUser("")).toBe(false);
      expect(isValidDockerUser(" ")).toBe(false);
      expect(isValidDockerUser("dev user")).toBe(false);
    });

    it("rejects uppercase usernames", () => {
      expect(isValidDockerUser("Dev")).toBe(false);
      expect(isValidDockerUser("DEV")).toBe(false);
    });

    it("rejects usernames starting with a digit", () => {
      expect(isValidDockerUser("1dev")).toBe(false);
    });
  });

  describe("buildStartCommand", () => {
    const params = {
      installPath: "/tmp/.kiro-server/bin/abc123",
      binaryName: "kiro-reh",
      tokenFilePath: "/tmp/.kiro-server/bin/abc123/connection-token",
      serverDataDir: "/tmp/.kiro-server",
      telemetryLevel: "off",
      logFile: "/tmp/.kiro-server/bin/abc123/server.log",
      pidFile: "/tmp/.kiro-server/bin/abc123/server.pid",
    };

    it("returns a sh -c command array", () => {
      const cmd = buildStartCommand(params);
      expect(cmd[0]).toBe("sh");
      expect(cmd[1]).toBe("-c");
      expect(cmd[2]).toBeTypeOf("string");
    });

    it("includes the binary path", () => {
      const cmd = buildStartCommand(params);
      expect(cmd[2]).toContain("/tmp/.kiro-server/bin/abc123/bin/kiro-reh");
    });

    it("includes standard server flags", () => {
      const cmd = buildStartCommand(params);
      expect(cmd[2]).toContain("--host 127.0.0.1");
      expect(cmd[2]).toContain("--port 0");
      expect(cmd[2]).toContain("--accept-server-license-terms");
      expect(cmd[2]).toContain("--start-server");
    });

    it("includes connection token file path", () => {
      const cmd = buildStartCommand(params);
      expect(cmd[2]).toContain(
        '--connection-token-file "/tmp/.kiro-server/bin/abc123/connection-token"',
      );
    });

    it("includes telemetry level", () => {
      const cmd = buildStartCommand(params);
      expect(cmd[2]).toContain("--telemetry-level off");
    });

    it("includes the install path in mkdir", () => {
      const cmd = buildStartCommand(params);
      expect(cmd[2]).toContain('mkdir -m 700 -p "/tmp/.kiro-server/bin/abc123" "/tmp/.kiro-server"');
    });

    it("redirects output to log and captures pid", () => {
      const cmd = buildStartCommand(params);
      expect(cmd[2]).toContain('> "/tmp/.kiro-server/bin/abc123/server.log" 2>&1');
      expect(cmd[2]).toContain(
        'echo $! > "/tmp/.kiro-server/bin/abc123/server.pid"',
      );
    });

    it("uses nohup for background execution", () => {
      const cmd = buildStartCommand(params);
      expect(cmd[2]).toContain("nohup");
    });
  });

  describe("ServerManager", () => {
    let manager: ServerManager;

    beforeEach(() => {
      mockHost = createMockHost();
      manager = new ServerManager({
        productInfo: TEST_PRODUCT_INFO,
        extensionPath: "/fake/path",
        host: mockHost as any,
      });
      mockHost.dockerExec.mockReset();
      mockReadKiroToken.mockReset();
    });

    describe("getCompatibleVersion", () => {
      it("returns the product commit hash", () => {
        expect(manager.getCompatibleVersion()).toBe(TEST_PRODUCT_INFO.commit);
      });
    });

    describe("getUserExtensionsDir", () => {
      it("returns extensions path under the server data folder", async () => {
        const dir = await manager.getUserExtensionsDir("container1");
        expect(dir).toBe(
          `/tmp/${TEST_PRODUCT_INFO.serverDataFolderName}/extensions`,
        );
      });
    });

    describe("detectArch", () => {
      it("detects x86_64 architecture", async () => {
        setupExecFileResponses([{ stdout: "x86_64\n" }]);
        const arch = await manager.detectArch("container1");
        expect(arch).toBe("x64");
      });

      it("detects aarch64 architecture", async () => {
        setupExecFileResponses([{ stdout: "aarch64\n" }]);
        const arch = await manager.detectArch("container1");
        expect(arch).toBe("arm64");
      });

      it("throws on failure", async () => {
        setupExecFileResponses([
          { stdout: "", stderr: "exec failed", exitCode: 1 },
        ]);
        await expect(manager.detectArch("container1")).rejects.toThrow(
          "Failed to detect container architecture",
        );
      });

      it("passes correct docker exec args for uname", async () => {
        setupExecFileResponses([{ stdout: "x86_64\n" }]);
        await manager.detectArch("container1");

        const callArgs = mockHost.dockerExec.mock.calls[0];
        expect(callArgs[0]).toBe("container1");
        expect(callArgs[1]).toEqual(["uname", "-m"]);
      });
    });

    describe("isServerBinaryPresent", () => {
      it("returns true when server binary exists at expected path", async () => {
        setupExecFileResponses([
          // resolveServerCommit: glob finds product.json with commit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // test -f binaryPath
          { stdout: "" },
        ]);
        const present = await manager.isServerBinaryPresent("container1");
        expect(present).toBe(true);
      });

      it("returns false when server binary does not exist", async () => {
        setupExecFileResponses([
          // resolveServerCommit: glob finds nothing
          { stdout: "", exitCode: 1 },
          // test -f binaryPath (using IDE commit fallback)
          { stdout: "", stderr: "test failed", exitCode: 1 },
        ]);
        const present = await manager.isServerBinaryPresent("container1");
        expect(present).toBe(false);
      });
    });

    describe("ensureInstalled", () => {
      it("skips installation when binary is already present", async () => {
        setupExecFileResponses([
          // probeContainer: arch, commit, present, nohup, PATH
          { probeFields: ["x86_64", TEST_PRODUCT_INFO.commit, "yes", "yes", "/usr/bin:/bin"] },
        ]);

        const info = await manager.ensureInstalled("container1");

        expect(info.commit).toBe(TEST_PRODUCT_INFO.commit);
        expect(info.arch).toBe("x64");
        expect(info.installPath).toBe(
          `/tmp/${TEST_PRODUCT_INFO.serverDataFolderName}/bin/${TEST_PRODUCT_INFO.commit}`,
        );
        // Only 1 call: the combined probe.
        expect(mockHost.dockerExec).toHaveBeenCalledTimes(1);
        expect(mockBootstrapBusybox).not.toHaveBeenCalled();
      });

      it("installs when binary is not present", async () => {
        setupExecFileResponses([
          // probeContainer: arch, commit, not-present, nohup, PATH
          { probeFields: ["x86_64", TEST_PRODUCT_INFO.commit, "no", "no", "/usr/bin:/bin"] },
          // installServer: finalize (patch+move)
          { stdout: "" },
        ]);

        const info = await manager.ensureInstalled("container1");

        expect(info.commit).toBe(TEST_PRODUCT_INFO.commit);
        expect(info.arch).toBe("x64");
        // 2 dockerExec: probe + finalize (bootstrap/deploy/setup are mocks)
        expect(mockHost.dockerExec).toHaveBeenCalledTimes(2);
        expect(mockBootstrapBusybox).toHaveBeenCalledWith("container1", "x64", undefined);
        expect(mockDeployTools).toHaveBeenCalledWith("container1", undefined);
        expect(mockRunSetup).toHaveBeenCalledWith(
          "container1",
          expect.any(String),
          expect.any(String),
          [],
          expect.any(Buffer),
          undefined,
          undefined,
        );
      });

      it("re-bootstraps on fast path when nohup is missing", async () => {
        setupExecFileResponses([
          // probeContainer: arch, commit, present, nohup-missing, PATH
          { probeFields: ["x86_64", TEST_PRODUCT_INFO.commit, "yes", "no", "/usr/bin:/bin"] },
        ]);

        const info = await manager.ensureInstalled("container1");

        expect(info.commit).toBe(TEST_PRODUCT_INFO.commit);
        expect(info.arch).toBe("x64");
        // Only 1 dockerExec: the probe. Re-bootstrap goes through mocks.
        expect(mockHost.dockerExec).toHaveBeenCalledTimes(1);
        expect(mockBootstrapBusybox).toHaveBeenCalledWith("container1", "x64", undefined);
        expect(mockDeployTools).toHaveBeenCalledWith("container1", undefined);
        // installServer did not run.
        expect(mockRunSetup).not.toHaveBeenCalled();
      });

      it("passes kiro auth files to runSetup when adapter provides them", async () => {
        mockReadKiroToken.mockReturnValue([
          { path: ".aws/sso/cache/kiro-auth-token.json", content: '{"token":"mock"}' },
        ]);
        (vscodeMock.workspace.getConfiguration as any).mockImplementationOnce(
          () => ({
            get: (key: string, defaultValue: unknown) =>
              key === "forwardAuthToken" ? "always" : defaultValue,
          }),
        );

        setupExecFileResponses([
          { probeFields: ["x86_64", TEST_PRODUCT_INFO.commit, "no", "no", "/usr/bin:/bin"] },
          // installServer: finalize
          { stdout: "" },
        ]);

        await manager.ensureInstalled("container1");

        expect(mockRunSetup).toHaveBeenCalledWith(
          "container1",
          expect.any(String),
          expect.any(String),
          [{ path: ".aws/sso/cache/kiro-auth-token.json", content: '{"token":"mock"}' }],
          expect.any(Buffer),
          undefined,
          undefined,
        );
      });

      it("does not forward kiro auth files when artizo.forwardAuthToken is off", async () => {
        mockReadKiroToken.mockReturnValue([
          { path: ".aws/sso/cache/kiro-auth-token.json", content: '{"token":"mock"}' },
        ]);
        (vscodeMock.workspace.getConfiguration as any).mockImplementationOnce(
          () => ({
            get: (key: string, defaultValue: unknown) =>
              key === "forwardAuthToken" ? false : defaultValue,
          }),
        );

        setupExecFileResponses([
          { probeFields: ["x86_64", TEST_PRODUCT_INFO.commit, "no", "no", "/usr/bin:/bin"] },
          // installServer: finalize
          { stdout: "" },
        ]);

        await manager.ensureInstalled("container1");

        expect(mockRunSetup).toHaveBeenCalledWith(
          "container1",
          expect.any(String),
          expect.any(String),
          [],
          expect.any(Buffer),
          undefined,
          undefined,
        );
      });

      it("prompts once per host and forwards when allowed", async () => {
        mockReadKiroToken.mockReturnValue([
          { path: ".aws/sso/cache/kiro-auth-token.json", content: '{"token":"mock"}' },
        ]);
        (vscodeMock.window.showInformationMessage as any).mockResolvedValueOnce(
          "Allow for This Host",
        );

        setupExecFileResponses([
          { probeFields: ["x86_64", TEST_PRODUCT_INFO.commit, "no", "no", "/usr/bin:/bin"] },
          { stdout: "" },
        ]);

        await manager.ensureInstalled("container1");

        expect(vscodeMock.window.showInformationMessage).toHaveBeenCalledTimes(1);
        expect(mockRunSetup).toHaveBeenCalledWith(
          "container1",
          expect.any(String),
          expect.any(String),
          [{ path: ".aws/sso/cache/kiro-auth-token.json", content: '{"token":"mock"}' }],
          expect.any(Buffer),
          undefined,
          undefined,
        );
      });

      it("does not forward when denied at the prompt", async () => {
        mockReadKiroToken.mockReturnValue([
          { path: ".aws/sso/cache/kiro-auth-token.json", content: '{"token":"mock"}' },
        ]);
        (vscodeMock.window.showInformationMessage as any).mockResolvedValueOnce(
          "Deny for This Host",
        );

        setupExecFileResponses([
          { probeFields: ["x86_64", TEST_PRODUCT_INFO.commit, "no", "no", "/usr/bin:/bin"] },
          { stdout: "" },
        ]);

        await manager.ensureInstalled("container1");

        expect(mockRunSetup).toHaveBeenCalledWith(
          "container1",
          expect.any(String),
          expect.any(String),
          [],
          expect.any(Buffer),
          undefined,
          undefined,
        );
      });

      it("remembers an allow decision and skips the prompt next time", async () => {
        mockReadKiroToken.mockReturnValue([
          { path: ".aws/sso/cache/kiro-auth-token.json", content: '{"token":"mock"}' },
        ]);
        const store: Record<string, unknown> = {
          "artizo.forwardAuthTokenHosts": { local: "allow" },
        };
        const remembering = new ServerManager({
          productInfo: TEST_PRODUCT_INFO,
          extensionPath: "/fake/path",
          host: mockHost as any,
          globalState: {
            get: (k: string, d?: unknown) => (k in store ? store[k] : d),
            update: async (k: string, v: unknown) => {
              store[k] = v;
            },
            keys: () => Object.keys(store),
          } as never,
        });

        setupExecFileResponses([
          { probeFields: ["x86_64", TEST_PRODUCT_INFO.commit, "no", "no", "/usr/bin:/bin"] },
          { stdout: "" },
        ]);

        await remembering.ensureInstalled("container1");

        expect(vscodeMock.window.showInformationMessage).not.toHaveBeenCalled();
        expect(mockRunSetup).toHaveBeenCalledWith(
          "container1",
          expect.any(String),
          expect.any(String),
          [{ path: ".aws/sso/cache/kiro-auth-token.json", content: '{"token":"mock"}' }],
          expect.any(Buffer),
          undefined,
          undefined,
        );
      });

      it("re-bootstraps busybox when .bb-version is stale even if server and nohup exist", async () => {
        mockBootstrapBusybox.mockClear();
        mockDeployTools.mockClear();

        setupExecFileResponses([
          {
            probeFields: ["x86_64", TEST_PRODUCT_INFO.commit, "yes", "yes", "/usr/bin:/bin"],
            busyboxCurrent: "no",
          },
        ]);

        await manager.ensureInstalled("container1");

        expect(mockBootstrapBusybox).toHaveBeenCalledWith("container1", "x64", undefined);
        expect(mockDeployTools).toHaveBeenCalledWith("container1", undefined);
      });

      describe("resolveAuthHost", () => {
        const env = vscodeMock.env as Record<string, unknown>;
        const origRemoteName = env.remoteName;
        const origRemoteAuthority = env.remoteAuthority;

        const restoreEnv = () => {
          env.remoteName = origRemoteName;
          env.remoteAuthority = origRemoteAuthority;
        };

        it("keys local host and local devcontainer under 'local' (never per container)", () => {
          try {
            env.remoteName = undefined;
            env.remoteAuthority = undefined;
            expect(resolveAuthHost()).toEqual({ key: "local", label: "local Docker" });

            const pathHex = Buffer.from("/home/user/proj", "utf-8").toString("hex");
            env.remoteName = "artizo-container";
            env.remoteAuthority = `artizo-container+${pathHex}`;
            expect(resolveAuthHost()).toEqual({ key: "local", label: "local Docker" });
          } finally {
            restoreEnv();
          }
        });

        it("keeps plain RemoteSSH authorities verbatim (including user@host)", () => {
          try {
            env.remoteName = "ssh-remote";
            env.remoteAuthority = "ssh-remote+alice@devbox";
            expect(resolveAuthHost()).toEqual({
              key: "ssh-remote+alice@devbox",
              label: "alice@devbox",
            });
          } finally {
            restoreEnv();
          }
        });

        it("keys RemoteSSHDevContainer on the parent SSH authority and formats hostName for display", () => {
          try {
            const sshJson = JSON.stringify({ hostName: "devbox", user: "alice", port: 2222 });
            const sshAuth = `ssh-remote+${Buffer.from(sshJson, "utf-8").toString("hex")}`;
            const containerPayload = JSON.stringify({
              v: 1,
              via: sshAuth,
              hostWorkspacePath: "/home/alice/repo",
              workspacePath: "/workspaces/repo",
            });
            const containerHex = Buffer.from(containerPayload, "utf-8").toString("hex");

            env.remoteName = "artizo-container";
            env.remoteAuthority = `artizo-container+${containerHex}@${sshAuth}`;
            expect(resolveAuthHost()).toEqual({
              key: sshAuth,
              label: "alice@devbox:2222",
            });
          } finally {
            restoreEnv();
          }
        });
      });

      it("installs on arm64 when binary is not present", async () => {
        setupExecFileResponses([
          { probeFields: ["aarch64", TEST_PRODUCT_INFO.commit, "no", "no", "/usr/bin:/bin"] },
          // installServer: finalize
          { stdout: "" },
        ]);

        const info = await manager.ensureInstalled("container1");

        expect(info.commit).toBe(TEST_PRODUCT_INFO.commit);
        expect(info.arch).toBe("arm64");
        expect(mockHost.dockerExec).toHaveBeenCalledTimes(2);
        expect(mockBootstrapBusybox).toHaveBeenCalledWith(
          "container1",
          "arm64",
          undefined,
        );
      });

      it("throws when bootstrap busybox fails", async () => {
        setupExecFileResponses([
          { probeFields: ["x86_64", TEST_PRODUCT_INFO.commit, "no", "no", "/usr/bin:/bin"] },
        ]);

        mockBootstrapBusybox.mockRejectedValue(new Error("readFile ENOENT"));

        await expect(manager.ensureInstalled("container1")).rejects.toThrow(
          "readFile ENOENT",
        );

        mockBootstrapBusybox.mockResolvedValue(undefined);
      });

      it("throws when setup script fails", async () => {
        setupExecFileResponses([
          { probeFields: ["x86_64", TEST_PRODUCT_INFO.commit, "no", "no", "/usr/bin:/bin"] },
        ]);

        mockRunSetup.mockRejectedValue(
          new Error("Setup script failed (exit 1): tar: not found"),
        );

        await expect(manager.ensureInstalled("container1")).rejects.toThrow(
          "Setup script failed",
        );

        mockRunSetup.mockResolvedValue({ home: "/root" });
      });

      it("probe uses ide commit directly, not a glob", async () => {
        setupExecFileResponses([
          { probeFields: ["x86_64", TEST_PRODUCT_INFO.commit, "yes", "yes", "/usr/bin:/bin"] },
        ]);

        await manager.ensureInstalled("container1");

        const probeCmd = mockHost.dockerExec.mock.calls[0][1][2] as string;
        expect(probeCmd).toContain(`c="${TEST_PRODUCT_INFO.commit}"`);
        expect(probeCmd).not.toContain("for f in");
      });
    });

    describe("ensureConnectionToken", () => {
      it("creates a connection token file atomically", async () => {
        setupExecFileResponses([
          // resolveServerCommit: glob finds product.json with commit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // token command returns the UUID
          { stdout: "test-uuid-1234-5678-abcd-ef0123456789\n" },
        ]);

        const token = await manager.ensureConnectionToken("container1");
        expect(token).toBe("test-uuid-1234-5678-abcd-ef0123456789");
      });

      it("uses umask 377 for restrictive permissions", async () => {
        setupExecFileResponses([
          // resolveServerCommit: glob finds product.json with commit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // token command
          { stdout: "test-uuid-1234-5678-abcd-ef0123456789\n" },
        ]);

        await manager.ensureConnectionToken("container1");

        const callArgs = mockHost.dockerExec.mock.calls[1];
        const args = callArgs[1] as string[];
        const shCmdIndex = args.indexOf("-c");
        const shellCmd = args[shCmdIndex + 1];
        expect(shellCmd).toContain("umask 377");
        expect(shellCmd).toContain("mv -n");
      });

      it("throws when token creation fails", async () => {
        setupExecFileResponses([
          // resolveServerCommit: glob finds product.json with commit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // token command fails
          { stdout: "", stderr: "Permission denied", exitCode: 1 },
        ]);

        await expect(
          manager.ensureConnectionToken("container1"),
        ).rejects.toThrow("Failed to create connection token");
      });

      it("throws when token file is empty", async () => {
        setupExecFileResponses([
          // resolveServerCommit: glob finds product.json with commit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // token command returns empty
          { stdout: "\n" },
        ]);

        await expect(
          manager.ensureConnectionToken("container1"),
        ).rejects.toThrow("Connection token file is empty");
      });
    });

    describe("start", () => {
      it("starts the server with correct flags and returns info", async () => {
        setupExecFileResponses([
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit: glob finds product.json
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "my-connection-token\n" },
          // probe: no pidFile
          { stdout: "NONE\n" },
          // stop: single sh -c (no existing server)
          { stdout: "" },
          // userEnvProbe (synthesized nonce-delimited env)
          { userEnvProbe: true },
          // nohup start command (background)
          { stdout: "" },
          // waitForPort: cat logFile
          { stdout: "Extension host agent listening on 54321\n" },
          // pruneSupersededInstalls
          { stdout: "" },
        ]);

        const info = await manager.start("container1");

        expect(info.commit).toBe(TEST_PRODUCT_INFO.commit);
        expect(info.arch).toBe("x64");
        expect(info.port).toBe(54321);
        expect(info.connectionToken).toBe("my-connection-token");
      });

      it("uses correct startup command with kiro-reh binary", async () => {
        setupExecFileResponses([
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit: glob finds product.json
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "my-token\n" },
          // probe: no pidFile
          { stdout: "NONE\n" },
          // stop: single sh -c (no existing server)
          { stdout: "" },
          // userEnvProbe
          { userEnvProbe: true },
          // nohup start command
          { stdout: "" },
          // waitForPort: cat logFile
          { stdout: "Extension host agent listening on 8080\n" },
          // pruneSupersededInstalls
          { stdout: "" },
        ]);

        await manager.start("container1");

        // The nohup start command is the 7th call (index 6)
        const startCallArgs = mockHost.dockerExec.mock.calls[6];
        const args = startCallArgs[1] as string[];
        const shCmdIndex = args.indexOf("-c");
        expect(shCmdIndex).toBeGreaterThan(-1);
        const shellCmd = args[shCmdIndex + 1];
        expect(shellCmd).toContain("bin/kiro-reh");
        expect(shellCmd).toContain("--host 127.0.0.1");
        expect(shellCmd).toContain("--port 0");
        expect(shellCmd).toContain("--connection-token-file");
        expect(shellCmd).toContain("--server-data-dir");
        expect(shellCmd).toContain("--telemetry-level off");
        expect(shellCmd).toContain("--accept-server-license-terms");
        expect(shellCmd).toContain("--start-server");
      });

      it("does NOT use --socket-path or --without-connection-token", async () => {
        setupExecFileResponses([
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit: glob finds product.json
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "my-token\n" },
          // probe: no pidFile
          { stdout: "NONE\n" },
          // stop: single sh -c (no existing server)
          { stdout: "" },
          // userEnvProbe
          { userEnvProbe: true },
          // nohup start command
          { stdout: "" },
          // waitForPort: cat logFile
          { stdout: "Extension host agent listening on 9000\n" },
          // pruneSupersededInstalls
          { stdout: "" },
        ]);

        await manager.start("container1");

        const startCallArgs = mockHost.dockerExec.mock.calls[6];
        const args = startCallArgs[1] as string[];
        const shCmdIndex = args.indexOf("-c");
        const shellCmd = args[shCmdIndex + 1];
        expect(shellCmd).not.toContain("--socket-path");
        expect(shellCmd).not.toContain("--without-connection-token");
      });

      it("starts the server on arm64", async () => {
        setupExecFileResponses([
          // detectArch
          { stdout: "aarch64\n" },
          // resolveServerCommit: glob finds product.json
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "arm-token\n" },
          // probe: no pidFile
          { stdout: "NONE\n" },
          // stop: single sh -c (no existing server)
          { stdout: "" },
          // userEnvProbe
          { userEnvProbe: true },
          // nohup start command
          { stdout: "" },
          // waitForPort: cat logFile
          { stdout: "Extension host agent listening on 3000\n" },
          // pruneSupersededInstalls
          { stdout: "" },
        ]);

        const info = await manager.start("container1");
        expect(info.arch).toBe("arm64");
        expect(info.port).toBe(3000);
      });

      it("throws when start command fails", async () => {
        setupExecFileResponses([
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit: glob finds product.json
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "my-token\n" },
          // probe: no pidFile
          { stdout: "NONE\n" },
          // stop: single sh -c (no existing server)
          { stdout: "" },
          // userEnvProbe
          { userEnvProbe: true },
          // nohup start fails
          { stdout: "", stderr: "No such file or directory", exitCode: 127 },
        ]);

        await expect(manager.start("container1")).rejects.toThrow(
          "Failed to start server",
        );
      });

      it("uses default telemetry level of off", async () => {
        setupExecFileResponses([
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit: glob finds product.json
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "my-token\n" },
          // probe: no pidFile
          { stdout: "NONE\n" },
          // stop: single sh -c (no existing server)
          { stdout: "" },
          // userEnvProbe
          { userEnvProbe: true },
          // nohup start command
          { stdout: "" },
          // waitForPort: cat logFile
          { stdout: "Extension host agent listening on 5000\n" },
          // pruneSupersededInstalls
          { stdout: "" },
        ]);

        await manager.start("container1");

        const startCallArgs = mockHost.dockerExec.mock.calls[6];
        const args = startCallArgs[1] as string[];
        const shCmdIndex = args.indexOf("-c");
 const shellCmd = args[shCmdIndex + 1];
        expect(shellCmd).toContain("--telemetry-level off");
      });

      it("throws when server does not announce port", async () => {
        setupExecFileResponses([
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit: glob finds product.json
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "my-token\n" },
          // probe: no pidFile
          { stdout: "NONE\n" },
          // stop: single sh -c (no existing server)
          { stdout: "" },
          // userEnvProbe
          { userEnvProbe: true },
          // nohup start command
          { stdout: "" },
          // waitForPort: cat logFile (returns error in log)
          { stdout: "Error: EADDRINUSE" },
        ]);

        await expect(manager.start("container1")).rejects.toThrow(
          "Server did not announce a listening port",
        );
      });

      it("reuses a running healthy server without stop/start", async () => {
        setupExecFileResponses([
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "my-token\n" },
          // probe: live server on port 8080
          { stdout: "REUSE:1234:8080\n" },
        ]);

        const info = await manager.start("container1");

        expect(info.port).toBe(8080);
        expect(info.connectionToken).toBe("my-token");
        // No further docker exec calls beyond the probe (no stop, no start,
        // no waitForPort).
        expect(mockHost.dockerExec.mock.calls.length).toBe(4);
      });

      it("applies customizations.vscode.settings to the machine settings file via stdin", async () => {
        let written = "";
        const listeners: Record<string, Array<(...args: any[]) => void>> = {};
        const fakeChild = {
          stdin: {
            write: vi.fn((chunk: string) => {
              written += chunk;
            }),
            end: vi.fn(() => {
              queueMicrotask(() => {
                for (const fn of listeners.close ?? []) fn(0);
              });
            }),
            on: vi.fn(),
          },
          stdout: { on: vi.fn() },
          stderr: { on: vi.fn() },
          on: vi.fn((event: string, fn: (...args: any[]) => void) => {
            (listeners[event] ??= []).push(fn);
          }),
        };
        mockDockerSpawn.mockReset().mockResolvedValueOnce(fakeChild);

        setupExecFileResponses([
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "my-token\n" },
          // machine settings marker: not applied yet
          { exitCode: 1, stdout: "" },
          // existing settings.json: absent
          { exitCode: 1, stdout: "" },
          // probe: live server on port 8080
          { stdout: "REUSE:1234:8080\n" },
        ]);

        const info = await manager.start("container1", undefined, {
          customizations: {
            vscode: { settings: { "rust-analyzer.cargo.features": "all" } },
          },
        });

        expect(info.port).toBe(8080);
        expect(mockDockerSpawn).toHaveBeenCalledTimes(1);
        const spawnArgs = mockDockerSpawn.mock.calls[0][1] as string[];
        expect(spawnArgs).toEqual(expect.arrayContaining(["exec", "-i", "container1", "sh", "-c"]));
        const script = spawnArgs[spawnArgs.indexOf("-c") + 1] as string;
        expect(script).toContain("/tmp/.kiro-server/data/Machine/settings.json");
        expect(script).toContain(".artizo-settings.hash");
        // Settings payload must stream via stdin, never appear on argv.
        expect(script).not.toContain("rust-analyzer.cargo.features");
        expect(written).toContain('"rust-analyzer.cargo.features": "all"');
      });

      it("skips rewriting machine settings when the applied hash matches", async () => {
        mockDockerSpawn.mockReset();
        const settings = { "rust-analyzer.cargo.features": "all" };
        setupExecFileResponses([
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "my-token\n" },
          // machine settings marker: same settings already applied
          { stdout: `${settingsHash(settings)}\n` },
          // probe: live server on port 8080
          { stdout: "REUSE:1234:8080\n" },
        ]);

        await manager.start("container1", undefined, {
          customizations: { vscode: { settings } },
        });

        expect(mockDockerSpawn).not.toHaveBeenCalled();
      });

      it("starts fresh when the pidFile is stale (dead pid)", async () => {
        setupExecFileResponses([
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "my-token\n" },
          // probe: dead pid
          { stdout: "DEAD:1234\n" },
          // stop: single sh -c (pidFile already removed by probe)
          { stdout: "" },
          // userEnvProbe
          { userEnvProbe: true },
          // nohup start command
          { stdout: "" },
          // waitForPort: cat logFile
          { stdout: "Extension host agent listening on 6000\n" },
          // pruneSupersededInstalls
          { stdout: "" },
        ]);

        const info = await manager.start("container1");
        expect(info.port).toBe(6000);
      });

      it("kills and restarts an unresponsive server", async () => {
        setupExecFileResponses([
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "my-token\n" },
          // probe: unresponsive
          { stdout: "UNRESPONSIVE:1234:8080\n" },
          // stop: single sh -c (kills pid from pidFile, removes it)
          { stdout: "" },
          // userEnvProbe
          { userEnvProbe: true },
          // nohup start command
          { stdout: "" },
          // waitForPort: cat logFile
          { stdout: "Extension host agent listening on 7000\n" },
          // pruneSupersededInstalls
          { stdout: "" },
        ]);

        const info = await manager.start("container1");
        expect(info.port).toBe(7000);
      });

      it("prune keeps active commit and removes superseded siblings", async () => {
        setupExecFileResponses([
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "my-token\n" },
          // probe: no pidFile
          { stdout: "NONE\n" },
          // stop
          { stdout: "" },
          // userEnvProbe
          { userEnvProbe: true },
          // nohup start command
          { stdout: "" },
          // waitForPort: cat logFile
          { stdout: "Extension host agent listening on 4000\n" },
          // pruneSupersededInstalls: one removed
          { stdout: "removed:0123456789abcdef\n" },
        ]);

        await manager.start("container1");

        const pruneCall = mockHost.dockerExec.mock.calls[8];
        const pruneArgs = pruneCall[1] as string[];
        const pruneScript = pruneArgs[pruneArgs.indexOf("-c") + 1] as string;
        expect(pruneScript).toContain(TEST_PRODUCT_INFO.commit);
        expect(pruneScript).toContain("product.json");
        expect(pruneScript).toContain("-mmin");
      });
    });

    describe("parseProbeOutput", () => {
      it("parses REUSE with pid and port", () => {
        expect(parseProbeOutput("REUSE:1234:8080\n")).toEqual({
          status: "reuse",
          pid: "1234",
          port: 8080,
        });
      });

      it("parses NONE", () => {
        expect(parseProbeOutput("NONE\n")).toEqual({ status: "none" });
      });

      it("parses DEAD with pid", () => {
        expect(parseProbeOutput("DEAD:1234\n")).toEqual({
          status: "dead",
          pid: "1234",
        });
      });

      it("parses NOPORT with pid", () => {
        expect(parseProbeOutput("NOPORT:1234\n")).toEqual({
          status: "noport",
          pid: "1234",
        });
      });

      it("parses UNRESPONSIVE with pid and port", () => {
        expect(parseProbeOutput("UNRESPONSIVE:1234:8080\n")).toEqual({
          status: "unresponsive",
          pid: "1234",
          port: 8080,
        });
      });

      it("treats malformed REUSE (bad port) as none", () => {
        expect(parseProbeOutput("REUSE:1234:abc\n")).toEqual({
          status: "none",
        });
      });

      it("treats empty output as none", () => {
        expect(parseProbeOutput("")).toEqual({ status: "none" });
        expect(parseProbeOutput("\n")).toEqual({ status: "none" });
      });
    });

    describe("parsePortFromOutput", () => {
      it('parses port from "Extension host agent listening on" line', () => {
        const output =
          "Some startup info\nExtension host agent listening on 54321\nReady";
        expect(manager.parsePortFromOutput(output)).toBe(54321);
      });

      it("returns 0 when no port line found", () => {
        const output = "Some startup info\nServer started\n";
        expect(manager.parsePortFromOutput(output)).toBe(0);
      });

      it('parses port from "listeningOn" format', () => {
        const output = "listeningOn: 12345\n";
        expect(manager.parsePortFromOutput(output)).toBe(12345);
      });
    });

    describe("stop", () => {
      it("issues a single sh -c script that kills via pidFile or pgrep", async () => {
        setupExecFileResponses([
          // resolveServerCommit: glob finds product.json with commit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // single sh -c stop script (container handles pidFile/pgrep)
          { stdout: "" },
        ]);

        await manager.stop("container1");

        // 2 calls: resolveServerCommit + the combined sh -c stop script
        expect(mockHost.dockerExec).toHaveBeenCalledTimes(2);

        const stopCallArgs = mockHost.dockerExec.mock.calls[1];
        expect(stopCallArgs[0]).toBe("container1");
        const args = stopCallArgs[1] as string[];
        expect(args[0]).toBe("sh");
        expect(args[1]).toBe("-c");
        const script = args[2] as string;
        // Reads the pidFile via cat
        expect(script).toContain("cat");
        expect(script).toContain("server.pid");
        // Kills via SIGTERM
        expect(script).toContain("kill -TERM");
        // Removes stale pidFile
        expect(script).toContain("rm -f");
        // pgrep fallback for orphaned servers
        expect(script).toContain("pgrep");
        expect(script).toContain("-f");
        expect(script).toContain("kiro-reh");
        expect(script).toContain("--connection-token-file");
      });

      it("does not throw when no server process is found", async () => {
        setupExecFileResponses([
          // resolveServerCommit: glob finds product.json with commit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // single sh -c stop script (no pidFile, pgrep finds nothing)
          { stdout: "" },
        ]);

        await manager.stop("container1");

        // 2 calls (resolveServerCommit + sh -c), no separate kill call
        expect(mockHost.dockerExec).toHaveBeenCalledTimes(2);
      });
    });

    describe("getStatus", () => {
      it("returns server info when running", async () => {
        setupExecFileResponses([
          // pgrep finds PID
          { stdout: "12345\n" },
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit: glob finds product.json with commit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
        ]);

        const status = await manager.getStatus("container1");

        expect(status).not.toBeNull();
        expect(status!.pid).toBe(12345);
        expect(status!.arch).toBe("x64");
        expect(status!.commit).toBe(TEST_PRODUCT_INFO.commit);
      });

      it("returns null when server is not running", async () => {
        setupExecFileResponses([
          // pgrep finds nothing
          { stdout: "", exitCode: 1 },
        ]);

        const status = await manager.getStatus("container1");
        expect(status).toBeNull();
      });

      it("handles arch detection failure gracefully", async () => {
        setupExecFileResponses([
          // pgrep finds PID
          { stdout: "12345\n" },
          // detectArch fails
          { stdout: "", stderr: "exec failed", exitCode: 1 },
          // resolveServerCommit: glob finds product.json with commit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
        ]);

        const status = await manager.getStatus("container1");

        expect(status).not.toBeNull();
        expect(status!.arch).toBe("unknown");
        expect(status!.pid).toBe(12345);
      });
    });

    describe("custom host", () => {
      it("routes dockerExec through the host", async () => {
        const customHost = createMockHost();
        customHost.dockerExec.mockResolvedValueOnce({
          exitCode: 0,
          stdout: "x86_64\n",
          stderr: "",
        });
        const customManager = new ServerManager({
          productInfo: TEST_PRODUCT_INFO,
          extensionPath: "/fake/path",
          host: customHost as any,
        });

        await customManager.detectArch("container1");

        expect(customHost.dockerExec).toHaveBeenCalledWith("container1", [
          "uname",
          "-m",
        ]);
      });
    });

    describe("checksum verification", () => {
      async function installWithChecksum(
        result: unknown,
        opts: { verify?: boolean; onNoChecksum?: "warn" | "allow" | "abort" } = {},
      ): Promise<void> {
        const download = await import("../../src/remote/download");
        const checksum = await import("../../src/remote/checksum");
        vi.mocked(download.downloadToBuffer).mockResolvedValue(
          Buffer.from("tarball"),
        );
        vi.mocked(checksum.fetchExpectedChecksum).mockResolvedValue(
          result as never,
        );
        const productInfo = {
          ...TEST_PRODUCT_INFO,
          verifyChecksum: opts.verify ?? true,
          onNoChecksum: opts.onNoChecksum ?? "warn",
        };
        const m = new ServerManager({
          productInfo,
          extensionPath: "/fake/path",
          host: mockHost as never,
        });
        setupExecFileResponses([
          { probeFields: ["x86_64", productInfo.commit, "no", "no", "/usr/bin:/bin"] },
          { stdout: "" },
        ]);
        await m.ensureInstalled("container1");
      }

      it("aborts when the checksum fetch fails instead of installing unverified", async () => {
        await expect(
          installWithChecksum({ reason: "fetch-failed", detail: "ECONNRESET" }),
        ).rejects.toThrow(/Failed to fetch expected server tarball checksum/);
      });

      it("evicts the cache entry on a checksum mismatch", async () => {
        const checksum = await import("../../src/remote/checksum");
        vi.mocked(checksum.verifyHash).mockReturnValueOnce(false);

        await expect(
          installWithChecksum({ expectedHash: "deadbeef", algo: "sha256", source: "sidecar" }),
        ).rejects.toThrow(/checksum mismatch/);

        const download = await import("../../src/remote/download");
        expect(download.evictDownloadCache).toHaveBeenCalledWith(
          expect.any(String),
        );
      });

      it("caches only after verification passes", async () => {
        const download = await import("../../src/remote/download");
        await installWithChecksum({
          expectedHash: "deadbeef",
          algo: "sha256",
          source: "sidecar",
        });

        expect(download.downloadToBuffer).toHaveBeenCalledWith(
          expect.any(String),
          expect.any(Function),
          { skipCacheWrite: true },
        );
        expect(download.putDownloadCache).toHaveBeenCalledWith(
          expect.any(String),
          expect.any(Buffer),
        );
      });

      it("caches when no checksum source exists and the policy allows it", async () => {
        const download = await import("../../src/remote/download");
        await installWithChecksum({ reason: "no-source" }, { onNoChecksum: "allow" });

        expect(download.putDownloadCache).toHaveBeenCalledWith(
          expect.any(String),
          expect.any(Buffer),
        );
      });
    });

    describe("download URL construction", () => {
      it("passes server download URL to bootstrap runSetup", async () => {
        setupExecFileResponses([
          // probeContainer: arch, commit, not-present, nohup, PATH
          { probeFields: ["x86_64", TEST_PRODUCT_INFO.commit, "no", "no", "/usr/bin:/bin"] },
          // installServer: finalize (patch+move)
          { stdout: "" },
        ]);

        await manager.ensureInstalled("container1");

        const url = mockRunSetup.mock.calls[0][1];
        expect(url).toContain(TEST_PRODUCT_INFO.commit);
        expect(url).not.toContain("gitpod-io");
      });
    });

    describe("custom telemetry level", () => {
      it("uses custom telemetry level in start command", async () => {
        const customManager = new ServerManager({
          productInfo: TEST_PRODUCT_INFO,
          telemetryLevel: "error",
          extensionPath: "/fake/path",
          host: mockHost as any,
        });

        setupExecFileResponses([
          // detectArch
          { stdout: "x86_64\n" },
          // resolveServerCommit: glob finds product.json with commit
          { stdout: JSON.stringify({ commit: TEST_PRODUCT_INFO.commit }) },
          // ensureConnectionToken
          { stdout: "my-token\n" },
          // probe: no pidFile
          { stdout: "NONE\n" },
          // stop: single sh -c (no existing server)
          { stdout: "" },
          // userEnvProbe
          { userEnvProbe: true },
          // nohup start command
          { stdout: "" },
          // waitForPort: cat logFile
          { stdout: "Extension host agent listening on 5000\n" },
          // pruneSupersededInstalls
          { stdout: "" },
        ]);

        await customManager.start("container1");

        // The nohup start command is the 7th call (index 6)
        const startCallArgs = mockHost.dockerExec.mock.calls[6];
        const args = startCallArgs[1] as string[];
        const shCmdIndex = args.indexOf("-c");
        const shellCmd = args[shCmdIndex + 1];
        expect(shellCmd).toContain("--telemetry-level error");
      });
    });
  });
});
