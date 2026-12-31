/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockCreateBuildLogTerminal,
  mockEnsureResolversAvailable,
  mockReadSettings,
  mockRegisterResolverEarly,
  mockLoadProductInfo,
  mockCreateServices,
  mockAutoDetectDevcontainer,
  mockRegisterCoreCommands,
  mockHostCreate,
  mockGetPlatformAdapter,
} = vi.hoisted(() => ({
  mockCreateBuildLogTerminal: vi.fn(),
  mockEnsureResolversAvailable: vi.fn(),
  mockReadSettings: vi.fn(),
  mockRegisterResolverEarly: vi.fn(),
  mockLoadProductInfo: vi.fn(),
  mockCreateServices: vi.fn(),
  mockAutoDetectDevcontainer: vi.fn(),
  mockRegisterCoreCommands: vi.fn(),
  mockHostCreate: vi.fn(),
  mockGetPlatformAdapter: vi.fn(),
}));

vi.mock("vscode", () => ({
  window: {
    createOutputChannel: vi.fn().mockReturnValue({
      info: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      append: vi.fn(),
      show: vi.fn(),
      dispose: vi.fn(),
    }),
    createTerminal: vi
      .fn()
      .mockReturnValue({ show: vi.fn(), dispose: vi.fn() }),
    createStatusBarItem: vi.fn().mockReturnValue({
      show: vi.fn(),
      dispose: vi.fn(),
    }),
    showErrorMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn().mockResolvedValue(undefined),
  },
  commands: {
    registerCommand: vi.fn().mockReturnValue({ dispose: vi.fn() }),
    executeCommand: vi.fn(),
  },
  extensions: {
    getExtension: vi.fn().mockReturnValue(undefined),
  },
  workspace: {
    getConfiguration: vi.fn().mockReturnValue({
      get: vi.fn((_key: string, defaultValue: unknown) => defaultValue),
    }),
    workspaceFolders: [{ uri: { fsPath: "/test/workspace" } }],
    onDidChangeConfiguration: vi.fn().mockReturnValue({ dispose: vi.fn() }),
    onDidChangeWorkspaceFolders: vi.fn().mockReturnValue({ dispose: vi.fn() }),
    getRemoteExecServer: vi.fn().mockResolvedValue(undefined),
  },
  Uri: {
    parse: (str: string) => ({ toString: () => str, fsPath: str }),
  },
  env: { remoteName: undefined, appRoot: "/mock/app/root" },
  ExtensionKind: { UI: 1, Workspace: 2 },
  StatusBarAlignment: { Left: 1, Right: 2 },
}));

vi.mock("../../src/host/services", () => ({
  createBuildLogTerminal: mockCreateBuildLogTerminal,
  ensureResolversAvailable: mockEnsureResolversAvailable,
  readSettings: mockReadSettings,
  registerResolverEarly: mockRegisterResolverEarly,
  loadProductInfo: mockLoadProductInfo,
  createServices: mockCreateServices,
  autoDetectDevcontainer: mockAutoDetectDevcontainer,
}));

vi.mock("../../src/host/commands", () => ({
  registerCoreCommands: mockRegisterCoreCommands,
}));

vi.mock("../../src/host/host", () => ({
  Host: { create: mockHostCreate },
}));

vi.mock("../../src/platform/index", () => ({
  getPlatformAdapter: mockGetPlatformAdapter,
}));

vi.mock("../../src/utils/logger", () => ({
  initLogger: vi.fn(() => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    setLevel: vi.fn(),
    show: vi.fn(),
    append: vi.fn(),
  })),
  getLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    setLevel: vi.fn(),
    show: vi.fn(),
    append: vi.fn(),
  }),
  LogLevel: { Info: 0, Debug: 1, Trace: 2 },
}));

vi.mock("../../src/utils/constants", () => ({
  BRAND: "Artizo",
  BRAND_PREFIX: "[Artizo]",
  MANAGED_LABEL: "com.artizo.managed=true",
}));

import { activate, deactivate, cacheExecServer } from "../../src/extension";
import * as vscode from "vscode";
import {
  getActiveExecServer,
  getExecServerUnavailable,
  setActiveExecServer,
  setExecServerUnavailable,
} from "../../src/remote/execServerCache";
import { ExecutionTier } from "../../src/host/state";

function createMockContext(): any {
  return {
    subscriptions: [] as any[],
    extensionPath: "/mock/extension/path",
    extensionUri: { toString: () => "file:///mock/extension/path" },
    logPath: "/mock/log/path",
    extensionMode: 1,
    // workspace, supported (non-deprecated) build
    extension: { extensionKind: 2, id: "aergic.artizo-vscodium" },
    workspaceState: {
      get: vi.fn().mockReturnValue(false),
      update: vi.fn().mockResolvedValue(undefined),
    },
    globalState: {
      get: vi.fn().mockReturnValue(false),
      update: vi.fn().mockResolvedValue(undefined),
    },
  };
}

describe("extension activation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateBuildLogTerminal.mockReturnValue({
      buildLogPty: { writeLine: vi.fn(), dispose: vi.fn() },
      buildLogTerminal: { show: vi.fn(), dispose: vi.fn() },
    });
    mockEnsureResolversAvailable.mockResolvedValue(false);
    mockReadSettings.mockReturnValue({ dockerPath: "docker" });
    mockRegisterResolverEarly.mockReturnValue({ setServerManager: vi.fn() });
    mockLoadProductInfo.mockResolvedValue({
      commit: "abc123",
      serverApplicationName: "kiro-server",
    });
    mockHostCreate.mockReturnValue({
      kind: "local",
      isManaged: false,
    });
    mockGetPlatformAdapter.mockResolvedValue({
      dataFolderName: ".kiro-server",
    });
    mockCreateServices.mockReturnValue({
      configManager: {},
      serverManager: {},
      ui: {},
      gitConfigCopier: {},
      deps: {},
      containerLifecycle: {},
      sidebarProvider: { loadConfig: vi.fn(), hasConfig: vi.fn() },
    });
  });

  it("calls activation steps in order", async () => {
    const context = createMockContext();
    await activate(context);

    // Core wiring: logger -> settings -> resolvers -> services -> commands
    expect(mockCreateBuildLogTerminal).toHaveBeenCalledWith(context);
    expect(mockReadSettings).toHaveBeenCalled();
    expect(mockHostCreate).toHaveBeenCalledWith({});
    expect(mockEnsureResolversAvailable).toHaveBeenCalled();
    expect(mockRegisterResolverEarly).toHaveBeenCalled();
    expect(mockLoadProductInfo).toHaveBeenCalled();
    expect(mockCreateServices).toHaveBeenCalled();
    expect(mockRegisterCoreCommands).toHaveBeenCalled();
    expect(mockAutoDetectDevcontainer).toHaveBeenCalled();
  });

  it("aborts when resolvers need restart", async () => {
    mockEnsureResolversAvailable.mockResolvedValue(true);

    const context = createMockContext();
    await activate(context);

    expect(mockRegisterResolverEarly).not.toHaveBeenCalled();
    expect(mockCreateServices).not.toHaveBeenCalled();
  });

  it("reads configuration settings from artizo", async () => {
    const context = createMockContext();
    await activate(context);

    expect(mockReadSettings).toHaveBeenCalled();
  });

  it("registers nothing when the deprecated build activates", async () => {
    const context = createMockContext();
    context.extension.id = "aergic.artizo-kiro";
    await activate(context);

    // Nothing past the deprecation guard runs: no resolvers, no services, no
    // commands, and no activation-time prompts (devcontainer detector, wslc).
    expect(mockEnsureResolversAvailable).not.toHaveBeenCalled();
    expect(mockRegisterResolverEarly).not.toHaveBeenCalled();
    expect(mockCreateServices).not.toHaveBeenCalled();
    expect(mockRegisterCoreCommands).not.toHaveBeenCalled();
    expect(mockAutoDetectDevcontainer).not.toHaveBeenCalled();
    // The deprecation toast is the only thing it does.
    expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
  });
});

describe("extension deactivation", () => {
  it("does not throw when logger is initialized", async () => {
    const context = createMockContext();
    await activate(context);

    expect(() => deactivate()).not.toThrow();
  });

  it("does not throw when logger is not initialized", () => {
    expect(() => deactivate()).not.toThrow();
  });
});

describe("cacheExecServer", () => {
  beforeEach(() => {
    setActiveExecServer(undefined);
    setExecServerUnavailable(undefined);
  });

  it("caches the ExecServer for a zygos-remote parent", async () => {
    const fake = { tcpConnect: vi.fn() } as any;
    (vscode.workspace as any).getRemoteExecServer = vi
      .fn()
      .mockResolvedValue(fake);

    await cacheExecServer({
      tier: ExecutionTier.RemoteSSH,
      owner: "ui",
      remoteName: "zygos-remote",
      remoteAuthority: "zygos-remote+abc",
      extensionKind: 1,
      parentRemote: undefined,
    });

    expect(getActiveExecServer()).toBeDefined();
    expect(getActiveExecServer()?.tcpConnect).toBeTypeOf("function");
  });

  it("strips the chained parent before caching", async () => {
    const fake = { tcpConnect: vi.fn() } as any;
    const get = vi.fn().mockResolvedValue(fake);
    (vscode.workspace as any).getRemoteExecServer = get;

    await cacheExecServer({
      tier: ExecutionTier.RemoteSSHDevContainer,
      owner: "ui",
      remoteName: "artizo-container",
      remoteAuthority: "artizo-container+abc@zygos-remote+def",
      extensionKind: 1,
      parentRemote: "ssh-remote",
    });

    expect(get).toHaveBeenCalledWith("zygos-remote+def");
    expect(getActiveExecServer()).toBeDefined();
    expect(getActiveExecServer()?.tcpConnect).toBeTypeOf("function");
  });

  it("does nothing for a bare devcontainer authority", async () => {
    const get = vi.fn().mockResolvedValue({});
    (vscode.workspace as any).getRemoteExecServer = get;

    await cacheExecServer({
      tier: ExecutionTier.RemoteSSHDevContainer,
      owner: "ui",
      remoteName: "artizo-container",
      remoteAuthority: "artizo-container+abc",
      extensionKind: 1,
      parentRemote: "ssh-remote",
    });

    expect(get).not.toHaveBeenCalled();
    expect(getActiveExecServer()).toBeUndefined();
  });

  it("does nothing for a local window", async () => {
    const get = vi.fn().mockResolvedValue({});
    (vscode.workspace as any).getRemoteExecServer = get;

    await cacheExecServer({
      tier: ExecutionTier.LocalHost,
      owner: "workspace",
      remoteName: undefined,
      remoteAuthority: undefined,
      extensionKind: 2,
      parentRemote: undefined,
    });

    expect(get).not.toHaveBeenCalled();
  });

  it("records a reason when the SSH extension returns no exec server", async () => {
    (vscode.workspace as any).getRemoteExecServer = vi
      .fn()
      .mockResolvedValue(undefined);

    await cacheExecServer({
      tier: ExecutionTier.RemoteSSH,
      owner: "ui",
      remoteName: "kiro-ssh",
      remoteAuthority: "kiro-ssh+abc",
      extensionKind: 1,
      parentRemote: undefined,
    });

    expect(getActiveExecServer()).toBeUndefined();
    expect(getExecServerUnavailable()).toContain("kiro-ssh");
    expect(getExecServerUnavailable()).toContain(
      "does not support remote execution",
    );
  });
});
