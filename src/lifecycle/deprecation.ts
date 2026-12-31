/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Deprecation notice for the kiro Artizo VSIX build.
 *
 * The kiro build is disabled. When it is installed, we surface a toast pointing
 * at the vscodium build and then register nothing else. The kiro VSIX
 * contributes no views, no commands, and no settings; the toast is its only
 * behavior.
 *
 * One detection drives everything: the installed VSIX identity, read from
 * `context.extension.id` at activate. This is NOT runtime IDE sniffing; a
 * kiro VSIX running inside VSCodium still qualifies, and a vscodium VSIX
 * running inside Kiro gets nothing. Fork detection (`detectPlatformName`)
 * belongs to the server download and install paths and has no bearing here.
 *
 * If the vscodium build is already installed alongside the deprecated one,
 * the deprecated build registers nothing and points the user at "uninstall
 * this one". This avoids view/command/resolver conflicts between the two
 * co-installed Artizo builds.
 */

import * as vscode from "vscode";

/** VSIX ids of the deprecated builds (no further updates). */
const DEPRECATED_BUILD_IDS = new Set<string>(["aergic.artizo-kiro"]);

/** VSIX ids of the supported builds (still maintained). */
const SUPPORTED_BUILD_IDS = new Set<string>(["aergic.artizo-vscodium"]);

/** Human label per deprecated VSIX id, used in the notice text. */
const BUILD_LABELS: Record<string, string> = {
  "aergic.artizo-kiro": "kiro",
};

/** Display name of the build the user should move to. */
export const REPLACEMENT_LABEL = "Artizo Dev Containers";

/** How long "Remind me later" suppresses the toast. */
const SNOOZE_MS = 5 * 24 * 60 * 60 * 1000;

/** Per-build globalState key for "toast dismissed". */
function dismissKey(extensionId: string): string {
  return `artizo.deprecation.dismissed.${extensionId}`;
}

/** Per-build globalState key for "toast snoozed until". */
function snoozeKey(extensionId: string): string {
  return `artizo.deprecation.snoozeUntil.${extensionId}`;
}

/**
 * The build to recommend. Always the vscodium build: the kiro build is the
 * only deprecated one and the vscodium build is its drop-in replacement.
 */
export function recommendReplacementId(): string {
  return "aergic.artizo-vscodium";
}

/** True if the supported Artizo build is installed in this process. */
function replacementInstalled(): boolean {
  return [...SUPPORTED_BUILD_IDS].some(
    (id) => vscode.extensions.getExtension(id) !== undefined,
  );
}

/** Open the Extensions viewlet filtered to the given ids (array form). */
function showExtensionsWithIds(ids: string[]): Thenable<unknown> {
  return vscode.commands.executeCommand(
    "workbench.extensions.action.showExtensionsWithIds",
    ids,
  );
}

/** Uninstall the deprecated build by its own id, fall back to opening the viewlet. */
async function uninstallSelf(selfId: string): Promise<void> {
  try {
    await vscode.commands.executeCommand(
      "workbench.extensions.uninstallExtension",
      selfId,
    );
    const reload = await vscode.window.showInformationMessage(
      `Artizo: uninstalled ${selfId}. Reload to finish.`,
      "Reload Now",
    );
    if (reload === "Reload Now") {
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    }
  } catch {
    // Command missing or rejected (older IDEs) - fall back to the viewlet
    // filtered to the deprecated id so the user can uninstall manually.
    await showExtensionsWithIds([selfId]);
  }
}

/** Result of showDeprecationNotice(), read by activate and the sidebar. */
export interface DeprecationState {
  /** True when the running VSIX is a deprecated build. */
  deprecated: boolean;
  /** True when the supported build is installed alongside the deprecated one. */
  replacementInstalled: boolean;
  /** VSIX id the user should install to replace this deprecated build. */
  recommendedReplacementId: string | null;
  /** The running VSIX id (`context.extension.id`). */
  selfId: string;
  /** True when the user permanently dismissed the toast. */
  dismissed: boolean;
  /** Epoch ms until which the toast is snoozed; absent when never snoozed. */
  snoozeUntil?: number;
}

/**
 * Show the deprecation toast.
 *
 * Returns the state so `activate()` can decide whether to continue. When
 * `deprecated`, the caller MUST NOT register anything, in either branch: the
 * extension contributes no views or commands and must not fire any other
 * activation-time prompt.
 *
 * The toast shows once per session unless dismissed or snoozed. The
 * "uninstall this one" branch is shown every activate since it is the only
 * path out of the conflict.
 *
 * Does NOT block activation on the toast. The toast Thenable doesn't resolve
 * until the user clicks a button (or dismisses), so awaiting it would park
 * activate() with no log, no hostContext, no icon. Fire-and-forget the toast;
 * handle the click in .then().
 */
export async function showDeprecationNotice(
  context: vscode.ExtensionContext,
): Promise<DeprecationState> {
  const selfId = context.extension.id;
  const deprecated = DEPRECATED_BUILD_IDS.has(selfId);
  const replacement = replacementInstalled();
  const recommendedId = deprecated ? recommendReplacementId() : null;

  const dismissFlagKey = dismissKey(selfId);
  const snoozeFlagKey = snoozeKey(selfId);
  const dismissed = context.globalState.get<boolean>(dismissFlagKey, false);
  const snoozedUntil = context.globalState.get<number>(snoozeFlagKey, 0);

  const state: DeprecationState = {
    deprecated,
    replacementInstalled: replacement,
    recommendedReplacementId: recommendedId,
    selfId,
    dismissed,
    snoozeUntil: snoozedUntil > 0 ? snoozedUntil : undefined,
  };

  if (!deprecated) {
    // Supported build - no notice. Normal activation.
    return state;
  }

  const buildLabel = BUILD_LABELS[selfId] ?? selfId;

  if (replacement) {
    // The replacement is already installed. Do not tell the user to install it
    // again; the only action left is uninstalling this disabled build.
    // Fire-and-forget: don't park activate() on the toast.
    void vscode.window
      .showWarningMessage(
        `Artizo: the ${buildLabel} build is disabled. The new ${REPLACEMENT_LABEL} is already installed. Uninstall this one.`,
        "Uninstall this deprecated build",
      )
      .then((action) => {
        if (action === "Uninstall this deprecated build") {
          void uninstallSelf(selfId);
        }
      });
    return state;
  }

  // No supported build installed yet. Continue activating so the user still
  // has a working extension while they go install the replacement.
  if (dismissed) {
    return state;
  }
  if (state.snoozeUntil !== undefined && Date.now() < state.snoozeUntil) {
    return state;
  }

  // Fire-and-forget: don't park activate() on the toast.
  void vscode.window
    .showWarningMessage(
      `Artizo: the ${buildLabel} build is disabled. Install the new ${REPLACEMENT_LABEL} to keep using Artizo.`,
      "Install replacement",
      "Remind me later",
      "Don't show again",
    )
    .then((action) => {
      if (action === "Install replacement" && recommendedId) {
        void showExtensionsWithIds([recommendedId]);
      } else if (action === "Remind me later") {
        void context.globalState.update(snoozeFlagKey, Date.now() + SNOOZE_MS);
      } else if (action === "Don't show again") {
        void context.globalState.update(dismissFlagKey, true);
      }
    });

  return state;
}
