/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("vscode", () => ({
  window: {
    createTerminal: vi
      .fn()
      .mockReturnValue({ show: vi.fn(), dispose: vi.fn() }),
    withProgress: vi.fn(),
  },
  commands: {
    executeCommand: vi.fn(),
  },
  EventEmitter: vi.fn().mockImplementation(() => ({
    event: vi.fn(),
    fire: vi.fn(),
    dispose: vi.fn(),
  })),
  ProgressLocation: { Notification: 15 },
  ExtensionKind: { UI: 1, Workspace: 2 },
  env: { remoteAuthority: undefined, remoteName: undefined },
  workspace: {
    workspaceFolders: [],
    getConfiguration: vi.fn().mockReturnValue({
      get: vi.fn().mockImplementation((_k: string, fallback: string) => fallback),
    }),
  },
  Uri: { parse: (s: string) => ({ toString: () => s }) },
}));

import {
  attachToContainer,
  getAttachConfigDir,
  getAttachConfigPath,
  loadAttachConfig,
  saveAttachConfig,
} from "../../src/workflows/attachToContainer";
import type { WorkflowDependencies } from "../../src/workflows/types";
import type {
  AttachToContainerUI,
  DockerListDependency,
  RunningContainer,
} from "../../src/workflows/attachToContainer";
import type { IConfigManager } from "../../src/config/configManager";
import type { IServerManager } from "../../src/remote/serverManager";
import type { IGitConfigCopier } from "../../src/credentials/gitConfigCopier";
import { BRAND_PREFIX } from "../../src/utils/constants";
import { setActiveExecServer } from "../../src/remote/execServerCache";

vi.mock("node:fs", () => ({
  readFileSync: vi.fn().mockImplementation(() => {
    throw new Error("ENOENT");
  }),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

vi.mock("node:os", () => ({
  homedir: vi.fn().mockReturnValue("/home/testuser"),
}));

function createMockConfigManager(): IConfigManager {
  return {
    readConfig: vi.fn().mockReturnValue({
      config: { image: "node:18" },
      configPath: "/workspace/.devcontainer/devcontainer.json",
      parseErrors: [],
    }),
    validateConfig: vi
      .fn()
      .mockReturnValue({ valid: true, errors: [], warnings: [] }),
    getConfigPath: vi.fn().mockReturnValue(null),
  };
}

function createMockServerManager(): IServerManager {
  return {
    ensureInstalled: vi.fn().mockResolvedValue({
      commit: "abc123",
      arch: "x64",
      installPath: "~/.kiro-server/abc123",
      port: 0,
    }),
    start: vi.fn().mockResolvedValue({
      commit: "abc123",
      arch: "x64",
      installPath: "~/.kiro-server/abc123",
      port: 15999,
      connectionToken: "test-token",
      pid: 1234,
    }),
    stop: vi.fn().mockResolvedValue(undefined),
    getStatus: vi.fn().mockResolvedValue(null),
    getCompatibleVersion: vi.fn().mockReturnValue("1.96.0"),
    getUserExtensionsDir: vi.fn().mockResolvedValue("/tmp/test-extensions"),
    preflightRemoteUser: vi.fn().mockResolvedValue(undefined),
  };
}

function createMockUI(
  overrides?: Partial<AttachToContainerUI>,
): AttachToContainerUI {
  return {
    showProgress: vi.fn().mockImplementation(async (_title, task) => {
      await task({ report: vi.fn() });
    }),
    showError: vi.fn().mockResolvedValue(undefined),
    showInfo: vi.fn().mockResolvedValue(undefined),
    openWindow: vi.fn().mockResolvedValue(undefined),
    promptCreateConfig: vi.fn().mockResolvedValue(false),
    showBuildLog: vi.fn(),
    pickContainer: vi.fn().mockResolvedValue({
      id: "container-abc",
      name: "my-container",
      image: "node:18",
      status: "running",
    } satisfies RunningContainer),
    ...overrides,
  };
}

function createMockDocker(
  overrides?: Partial<DockerListDependency>,
): DockerListDependency {
  return {
    listRunningContainers: vi.fn().mockResolvedValue([
      {
        id: "container-abc",
        name: "my-container",
        image: "node:18",
        status: "running",
      },
      {
        id: "container-def",
        name: "other-container",
        image: "python:3",
        status: "running",
      },
    ]),
    ...overrides,
  };
}

describe("attachToContainer", () => {
  let deps: WorkflowDependencies;
  let ui: AttachToContainerUI;
  let docker: DockerListDependency;

  function createMockGitConfigCopier(): IGitConfigCopier {
    return {
      copyGitConfig: vi.fn().mockResolvedValue(undefined),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    deps = {
      configManager: createMockConfigManager(),
      serverManager: createMockServerManager(),
      gitConfigCopier: createMockGitConfigCopier(),
      folderHistory: {
        addFolders: vi.fn().mockResolvedValue(undefined),
        removeFolder: vi.fn().mockResolvedValue(false),
        getFolders: () => [],
        getRemotes: () => [],
      } as any,
      extensionInstaller: {
        installFromConfig: vi.fn().mockResolvedValue([]),
        installExtensions: vi.fn().mockResolvedValue([]),
      } as any,
    };
    ui = createMockUI();
    docker = createMockDocker();
  });

  describe("getAttachConfigDir", () => {
    it("returns path under ~/.config/artizo/attachConfigs", async () => {
      const dir = await getAttachConfigDir();
      expect(dir).toContain(".config");
      expect(dir).toContain("artizo");
      expect(dir).toContain("attachConfigs");
    });

    it("uses the SSH host's HOME when an ExecServer is active", async () => {
      setActiveExecServer({
        tcpConnect: vi.fn(),
        fs: { mkdirp: vi.fn(), write: vi.fn() },
        env: async () => ({ env: { HOME: "/home/ubuntu" }, osPlatform: "linux" }),
      } as any);

      try {
        expect(await getAttachConfigDir()).toBe(
          "/home/ubuntu/.config/artizo/attachConfigs",
        );
        expect(await getAttachConfigPath("my/container:latest")).toBe(
          "/home/ubuntu/.config/artizo/attachConfigs/my_container_latest.json",
        );
      } finally {
        setActiveExecServer(undefined);
      }
    });
  });

  describe("getAttachConfigPath", () => {
    it("returns a JSON file path for the container name", async () => {
      const configPath = await getAttachConfigPath("my-container");
      expect(configPath).toContain("my-container.json");
    });

    it("sanitizes special characters in container name", async () => {
      const configPath = await getAttachConfigPath("my/container:latest");
      expect(configPath).toContain("my_container_latest.json");
      expect(configPath).not.toContain("/container");
    });
  });

  describe("loadAttachConfig", () => {
    it("returns null when config file does not exist", async () => {
      const config = await loadAttachConfig("nonexistent");
      expect(config).toBeNull();
    });

    it("writes through the ExecServer on an SSH host", async () => {
      const writes: Uint8Array[] = [];
      const mkdirp = vi.fn(async () => {});
      setActiveExecServer({
        tcpConnect: vi.fn(),
        fs: {
          mkdirp,
          write: vi.fn(async () => ({
            stream: {
              write: (d: Uint8Array) => writes.push(d),
              end: vi.fn(),
            },
            done: Promise.resolve(),
          })),
        },
        env: async () => ({
          env: { HOME: "/home/ubuntu" },
          osPlatform: "linux",
        }),
      } as any);

      try {
        await saveAttachConfig({
          containerName: "my-container",
          containerId: "abc",
          workspaceFolder: "/code",
        });

        expect(mkdirp).toHaveBeenCalledWith(
          "/home/ubuntu/.config/artizo/attachConfigs",
        );
        const written = Buffer.concat(writes).toString("utf-8");
        expect(JSON.parse(written)).toEqual({
          containerName: "my-container",
          containerId: "abc",
          workspaceFolder: "/code",
        });
      } finally {
        setActiveExecServer(undefined);
      }
    });
  });

  describe("workflow", () => {
    it("lists running containers and lets user pick", async () => {
      await attachToContainer(deps, ui, docker, {});

      expect(docker.listRunningContainers).toHaveBeenCalled();
      expect(ui.pickContainer).toHaveBeenCalled();
    });

    it("returns early when no running containers found", async () => {
      docker = createMockDocker({
        listRunningContainers: vi.fn().mockResolvedValue([]),
      });

      await attachToContainer(deps, ui, docker, {});

      expect(ui.showInfo).toHaveBeenCalledWith(
        `${BRAND_PREFIX} No running containers found.`,
      );
      expect(deps.serverManager.ensureInstalled).not.toHaveBeenCalled();
    });

    it("returns early when user cancels container selection", async () => {
      ui = createMockUI({
        pickContainer: vi.fn().mockResolvedValue(undefined),
      });

      await attachToContainer(deps, ui, docker, {});

      expect(deps.serverManager.ensureInstalled).not.toHaveBeenCalled();
    });

    it("skips container listing when containerId is provided", async () => {
      await attachToContainer(deps, ui, docker, {
        containerId: "pre-selected-123",
      });

      expect(docker.listRunningContainers).not.toHaveBeenCalled();
      expect(ui.pickContainer).not.toHaveBeenCalled();
      expect(deps.serverManager.ensureInstalled).toHaveBeenCalledWith(
        "pre-selected-123",
        undefined,
      );
    });

    it("completes the full workflow successfully", async () => {
      await attachToContainer(deps, ui, docker, {});

      expect(deps.serverManager.ensureInstalled).toHaveBeenCalledWith(
        "container-abc",
        undefined,
      );
      expect(deps.serverManager.start).toHaveBeenCalledWith(
        "container-abc",
        undefined,
      );
      expect(ui.openWindow).toHaveBeenCalledWith(
        expect.stringContaining("vscode-remote://attached-container+"),
        { forceReuseWindow: true },
      );
    });

    it("encodes the container name, not its id, in the authority", async () => {
      await attachToContainer(deps, ui, docker, {});

      const authority = (ui.openWindow as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as string;
      const hex = authority.split("attached-container+")[1].split("/")[0];
      expect(Buffer.from(hex, "hex").toString("utf-8")).toBe("my-container");
    });

    it("throws when server installation fails", async () => {
      deps.serverManager = {
        ...createMockServerManager(),
        ensureInstalled: vi.fn().mockRejectedValue(new Error("Install failed")),
      };

      await expect(attachToContainer(deps, ui, docker, {})).rejects.toThrow(
        "Install failed",
      );
    });

    it("shows error notification on failure", async () => {
      deps.serverManager = {
        ...createMockServerManager(),
        start: vi.fn().mockRejectedValue(new Error("Connection refused")),
      };

      await expect(attachToContainer(deps, ui, docker, {})).rejects.toThrow(
        "Connection refused",
      );

      expect(ui.showError).toHaveBeenCalledWith(
        expect.stringContaining("Failed to attach to container"),
        "Retry",
        "Cancel",
      );
    });
  });
});
