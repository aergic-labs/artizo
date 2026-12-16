/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Extension entry point. Activation wires services, registers commands,
 * sets up the status bar, and starts the devcontainer detector.
 */

import * as vscode from "vscode";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getLogger, initLogger, LogLevel } from "./utils/logger";
import { BRAND } from "./utils/constants";
import { Host } from "./host/host";
import {
  ensureResolversAvailable,
  readSettings,
  registerResolverEarly,
  loadProductInfo,
  createServices,
  createBuildLogTerminal,
  autoDetectDevcontainer,
} from "./host/services";
import { registerCoreCommands, type CommandContext } from "./host/commands";
import { bootstrapRemoteSideLoad } from "./remote/sideload";
import { clearAllCached, initCache, disposeCache } from "./ssh/askpassCache";
import { disposeSocketDir } from "./common/temp";
import { cacheDir } from "./common/appDirs";
import { initVscodiumFeed } from "./remote/vscodiumFeed";
import { initVscodiumBundledVersion } from "./platform/vscodiumBundledVersion";
import { configureDownloadCache, maybePruneCache } from "./remote/download";
import { registerServerDownloadPanel } from "./webviews/serverDownloadPanel";
import { FORK_TEMPLATES } from "./platform/forkTemplates";

import type { LogOutputTerminal } from "./workflows/logOutputTerminal";
import {
  initTier,
  isDevContainerTier,
  isInDevContainerWindow,
  isAttachedContainerWindow,
  ExecutionTier,
  canDriveDocker,
  type DetectedTier,
} from "./host/state";
import {
  configureRuntimeKind,
  resolveRuntime,
} from "./docker/execPolicy";

/**
 * Called when the extension is activated.
 *
 * Activation guard: under extensionKind ["workspace","ui"], both sides may
 * activate. The workspace-side extension inside a devcontainer can't drive
 * Docker (it's trapped in the container) and would loop trying to do host
 * things - bail before any services are wired. UI-side handles devcontainer
 * states from the parent host, which is where Docker lives.
 */
export async function activate(
  context: vscode.ExtensionContext,
): Promise<void> {
  // Create the OutputChannel first so all subsequent steps can log to it.
  // This is the authoritative diagnostics sink - always available (no
  // renderer / early-activation gap), reliable, ordered. Docker build output
  // is mirrored to a separate pty terminal (see createBuildLogTerminal).
  const channel = vscode.window.createOutputChannel(BRAND, { log: true });
  context.subscriptions.push(channel);
  initLogger(channel);

  // Apply the configured log level (artizo.logLevel) to the logger.
  const logLevelConfig = vscode.workspace
    .getConfiguration("artizo")
    .get<string>("logLevel", "info");
  const logLevelMap: Record<string, LogLevel> = {
    info: LogLevel.Info,
    debug: LogLevel.Debug,
    trace: LogLevel.Trace,
  };
  getLogger().setLevel(logLevelMap[logLevelConfig] ?? LogLevel.Info);

  // Reveal the diagnostics output channel (sidebar "Show Log" button).
  context.subscriptions.push(
    vscode.commands.registerCommand("artizo.revealOutputLog", () => {
      getLogger().show();
    }),
  );

  // Cached SSH passwords/passphrases survive restarts; drop them on demand.
  context.subscriptions.push(
    vscode.commands.registerCommand("artizo.clearAskpassCache", async () => {
      await clearAllCached();
      getLogger().info("[askpass] cached SSH passwords and passphrases cleared");
      void vscode.window.showInformationMessage(
        "Artizo: cached SSH passwords and passphrases cleared.",
      );
    }),
  );

  getLogger().info(`${BRAND} activating...`);
  getLogger().info(`Extension path: ${context.extensionPath}`);
  getLogger().info(`Log file: ${path.join(context.logPath, "artizo.log")}`);

  // Initialize the VSCodium release feed used by the code-oss fork
  // (nearest-version lookup for VSCodium REH tarballs). The bundled
  // fallback (newest version in versions.json) is artizo-local - zygos
  // never consumes it, so it lives in ./platform not the shared file.
  const bundledVscodiumPath = path.join(
    context.extensionPath,
    "tools",
    "vscodium",
    "versions.json",
  );
  initVscodiumFeed({
    bundledPath: bundledVscodiumPath,
    cachePath: path.join(cacheDir("artizo"), "vscodium-versions.json"),
  });
  initVscodiumBundledVersion({ bundledPath: bundledVscodiumPath });

  // Register the server-download config panel (available in all builds).
  registerServerDownloadPanel(context, {
    configNamespace: "artizo",
    commandId: "artizo.configureServerDownload",
    panelTitle: "Artizo Server Download",
    productName: "Artizo",
    webviewSubdir: "resources/serverDownload",
    logger: getLogger(),
    getDownloadInfo: async () => {
      const { getProductInfo } = await import("./remote/productInfo.js");
      const { getPlatformAdapter } = await import("./platform/index.js");
      const adapter = await getPlatformAdapter();
      const info = await getProductInfo(vscode.env.appRoot);
      return { adapter, info };
    },
    readProductJson: async () => {
      const { readProductJson } = await import("./remote/productInfo.js");
      return readProductJson(vscode.env.appRoot);
    },
    forkTemplates: FORK_TEMPLATES,
  });

  // 0. Detect execution tier and cache it. Must happen before any code
  //    queries isInDevContainer()/canDriveDocker()/getTier().
  const detected = initTier(context.extension.extensionKind);
  getLogger().info(
    `activate enter tier=${detected.tier} ` +
      `owner=${detected.owner} ` +
      `remoteName=${detected.remoteName ?? "none"} ` +
      `kind=${detected.extensionKind ?? "none"}`,
  );

  // Set artizo.hostContext as early as possible so the sidebar icon renders
  // without waiting for the resolver gate below. Tradeoff: command palette
  // items gated on this key become visible before registration completes
  // (subsecond gap in the normal path).
  vscode.commands.executeCommand(
    "setContext",
    "artizo.hostContext",
    canDriveDocker(),
  );

  // Workspace-side inside a devcontainer: can't drive Docker, would loop.
  if (
    detected.extensionKind === vscode.ExtensionKind.Workspace &&
    isDevContainerTier(detected.tier)
  ) {
    getLogger().info(
      "skipping activation: workspace-side inside devcontainer",
    );
    return;
  }

  // Unsupported remotes (wsl/codespaces/tunnel): no-op on both sides.
  if (detected.tier === ExecutionTier.UnknownRemote) {
    getLogger().info(
      `skipping activation: unsupported remote ${detected.remoteName}`,
    );
    return;
  }

  // Bootstrap branch: UI-side on the apex in an SSH-remote window. The
  // vendor SSH extension didn't install us onto the remote, so we
  // side-load ourselves there (tar stream via ssh + extensions.json
  // mutation + reloadWindow). After reload, we activate workspace-side
  // on the SSH host with `owner === "workspace"` and skip this branch.
  // See plans/remaining-work.md (State 4 side-load).
  if (detected.tier === ExecutionTier.RemoteSSH && detected.owner === "none") {
    const status = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      0,
    );
    status.text = "$(loading~spin) Artizo: setting up on remote host...";
    status.tooltip =
      "Artizo is installing itself onto the SSH remote host. " +
      "The window will reload when done.";
    status.show();
    context.subscriptions.push(status);

    // Focus our own log so the user sees the bootstrap progress instead of
    // whatever channel was last active (zygos's, usually).
    getLogger().show();
    getLogger().info(
      "Artizo is bootstrapping onto the SSH remote host. The window will reload when done.",
    );

    const progress = vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Artizo: setting up on remote host",
        cancellable: false,
      },
      (p) =>
        bootstrapRemoteSideLoad(context, detected, status, p).catch(async (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          try {
            getLogger().error(
              `Remote side-load failed: ${msg}`,
              err instanceof Error ? err : new Error(msg),
            );
          } catch {
            // Logger is initialized; this only fails if activate threw
            // before initLogger, which can't happen now.
          }
          // Also write to the diag log so we see the failure even when the
          // logger isn't up yet.
          try {
            fs.appendFileSync(
              path.join(os.tmpdir(), "artizo-sideload.log"),
              `[${new Date().toISOString()}] CATCH in activate: ${msg}\n`,
            );
          } catch {
            // Ignore
          }
          status.text = "$(error) Artizo: setup failed - see log";
          status.tooltip = msg;
          const action = await vscode.window.showErrorMessage(
            "Artizo remote setup failed. Check the log for details.",
            "Retry",
          );
          if (action === "Retry") {
            await vscode.commands.executeCommand(
              "workbench.action.reloadWindow",
            );
          }
          throw err;
        }),
    );
    context.subscriptions.push({ dispose: () => void progress });
    return;
  }

  // 1. Set context key for package.json when clauses (host vs managed).
  // Deferred to activateInternal after reading productInfo.

  // 2. Init build terminal/pty handle (logger is already up from activate).
  //    The pty terminal mirrors docker build / provision output in a colored
  //    terminal view; it is NOT the app logger.
  const { buildLogPty, buildLogTerminal } = createBuildLogTerminal(context);

  try {
    await activateInternal(context, buildLogPty, buildLogTerminal, detected);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    // Try to log before the terminal gets disposed
    try {
      getLogger().error(`Activation failed: ${message}`);
      if (stack) {
        getLogger().error(stack);
      }
    } catch {
      // Logger may not work either
    }
    // Reveal the diagnostics channel (where the error was just logged) so
    // the user can see it. The build terminal would be empty here.
    getLogger().show();
    vscode.window.showErrorMessage(`Artizo failed to activate: ${message}`);
  }
}

async function activateInternal(
  context: vscode.ExtensionContext,
  buildLogPty: LogOutputTerminal,
  buildLogTerminal: { show(preserveFocus?: boolean): void },
  detected: DetectedTier,
): Promise<void> {
  // 2. Read settings, resolve the Docker runtime (docker or wslc), create Host.
  const rawSettings = readSettings();
  const runtime = await resolveRuntime({
    platform: process.platform,
    dockerPath: rawSettings.dockerPath,
    wslcPath: rawSettings.wslcPath,
    useWslc: rawSettings.useWslcIfInstalled,
  });
  configureRuntimeKind(runtime.kind);
  getLogger().info(
    `[activate] runtime=${runtime.kind} path=${runtime.path}`,
  );
  // Opted in but wslc didn't win on Windows: wslc not installed / not on PATH.
  if (
    rawSettings.useWslcIfInstalled &&
    process.platform === "win32" &&
    runtime.kind === "docker"
  ) {
    void vscode.window
      .showErrorMessage(
        "wslc not found. Install with `wsl --update` (WSL 2.9.3+) and reload.",
        "Open WSL install docs",
      )
      .then((choice) => {
        if (choice === "Open WSL install docs") {
          vscode.env.openExternal(
            vscode.Uri.parse(
              "https://learn.microsoft.com/en-us/windows/wsl/wsl-container",
            ),
          );
        }
      });
  }
  // Re-resolve the runtime when the user toggles useWslcIfInstalled or
  // changes dockerPath/wslcPath. getDockerPath() reads live, but the
  // runtime kind (docker vs wslc) needs a wslc version probe, so it's
  // cached and invalidated here.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("artizo")) return;
      void (async () => {
        const s = readSettings();
        const r = await resolveRuntime({
          platform: process.platform,
          dockerPath: s.dockerPath,
          wslcPath: s.wslcPath,
          useWslc: s.useWslcIfInstalled,
        });
        configureRuntimeKind(r.kind);
        getLogger().info(
          `[config] runtime=${r.kind} path=${r.path}`,
        );
      })();
    }),
  );
  // settings.dockerPath is no longer captured downstream: every consumer
  // reads getDockerPath() live, so toggling wslc or swapping docker for
  // podman takes effect without a reload. Only the runtime kind (docker vs
  // wslc) is cached because it needs a `wslc version` probe.

  // 3. Read product.json for commit and platform info (used by ServerManager)
  const productInfo = await loadProductInfo();

  // Initialize the persistent askpass cache before any resolve attempt.
  // Only on the UI-side (apex) - the workspace-side host doesn't run askpass
  // and doesn't download REH tarballs.
  if (detected.extensionKind !== vscode.ExtensionKind.Workspace) {
    const storageDir = context.globalStorageUri.fsPath;
    try {
      fs.mkdirSync(storageDir, { recursive: true });
      const ttlHours = vscode.workspace
        .getConfiguration("artizo")
        .get<number>("askpassCacheTtl", 8);
      const rotationDays = vscode.workspace
        .getConfiguration("artizo")
        .get<number>("askpassKeyRotationDays", 7);
      getLogger().info(
        `[activate] askpass cache TTL: ${ttlHours}h, key rotation: ${rotationDays}d`,
      );
      await initCache(
        context.secrets,
        path.join(storageDir, "askpass.db"),
        getLogger(),
        "artizo.askpass.masterkey",
        ttlHours,
        rotationDays,
      );
    } catch (err) {
      getLogger().warn(
        `[activate] askpass cache init failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // On-disk HTTP cache for REH tarball downloads. Keyed by URL (which
    // encodes commit+arch+binaryName); 304-revalidated when stale. Prune
    // asynchronously on activation if over 2GB.
    const rehCacheDir = path.join(storageDir, "reh-cache");
    try {
      fs.mkdirSync(rehCacheDir, { recursive: true });
      configureDownloadCache(rehCacheDir, {
        onCacheStatus: (status, u) =>
          getLogger().info(`[download] cache=${status} url=${u}`),
        onRetry: (cause, u) =>
          getLogger().info(
            `[download] retrying ${u}: ${cause instanceof Error ? cause.message : String(cause)}`,
          ),
      });
      void maybePruneCache();
    } catch (err) {
      getLogger().warn(
        `[activate] REH cache init failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const host = Host.create({});

  // Set context keys
  // artizo.hasDevContainerConfig: false until a config is detected.
  vscode.commands.executeCommand(
    "setContext",
    "artizo.hasDevContainerConfig",
    false,
  );

  // artizo.inAttachedContainer: true when inside an attached-container
  // window (not our managed container). Gates "Return to Host" visibility -
  // attached containers have no host path to return to.
  vscode.commands.executeCommand(
    "setContext",
    "artizo.inAttachedContainer",
    isAttachedContainerWindow(),
  );

  // artizo.onRemote: true when this extension host is the workspace side
  // on an SSH-class remote (post-side-load, or a future auto-install).
  // Drives activity-bar visibility in package.json so the sidebar only
  // appears on the remote where it belongs, not on the UI-side Windows
  // host during the pre-reload bootstrap window.
  const onRemote =
    detected.extensionKind === vscode.ExtensionKind.Workspace &&
    (detected.tier === ExecutionTier.RemoteSSH ||
      detected.tier === ExecutionTier.RemoteSSHDevContainer);
  vscode.commands.executeCommand("setContext", "artizo.onRemote", onRemote);

  // 4. Ensure resolvers available (may prompt restart)
  if (await ensureResolversAvailable()) {
    return; // restart needed
  }

  // 5. Register authority resolver early (before any async work)
  const resolver = registerResolverEarly(context);

  // 6. Create services with Host
  const services = createServices(
    context,
    resolver,
    productInfo,
    buildLogPty,
    host,
  );

  // 7. Wire the Ports view in a connected window. The resolver's own wiring
  //    only runs in the host window that opens the container; this window is a
  //    separate extension host, and without this the palette has no handlers.
  if (isInDevContainerWindow()) {
    void resolver.ensurePortsForAttachedWindow().catch((err: unknown) => {
      getLogger().warn(
        `Ports view wiring failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  // 8. Register commands
  const cmdCtx: CommandContext = {
    deps: services.deps,
    ui: services.ui,
    configManager: services.configManager,
    containerLifecycle: services.containerLifecycle,
    buildLogTerminal,
    buildLogPty,
    host,
    sidebarProvider: services.sidebarProvider,
    extensionUri: context.extensionUri,
  };
  registerCoreCommands(context, cmdCtx);

  getLogger().info("All commands registered");

  // 10. Auto-detect devcontainer.json
  autoDetectDevcontainer(context, services.configManager);

  getLogger().info(`${BRAND} activated.`);
}

/** Called when the extension is deactivated. */
export async function deactivate(): Promise<void> {
  try {
    getLogger().info(`${BRAND} deactivating...`);
  } catch {
    // Logger may not be initialized if activation failed
  }
  // Clear cached SSH passwords/passphrases and close the askpass db.
  try {
    await clearAllCached();
    await disposeCache();
  } catch {
    // ignore
  }
  disposeSocketDir();
}
