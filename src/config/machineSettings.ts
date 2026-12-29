/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Editor settings from devcontainer.json for the container's remote
 * (machine) settings file.
 *
 * `customizations.vscode.settings` holds default values for the remote
 * settings of the container: the file opened by
 * "Preferences: Open Remote Settings (JSON)" at
 * `<serverDataDir>/data/Machine/settings.json`. The devcontainers CLI does
 * not write that file, so the extension merges the values in on connect.
 */

import { createHash } from "node:crypto";
import * as path from "node:path";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import { escapeShellArg } from "../utils/shellUtils";

const FORMATTING = { insertSpaces: true, tabSize: 4, eol: "\n" };

/** Container paths for the machine settings file and the applied hash. */
export interface MachineSettingsPaths {
  dir: string;
  settings: string;
  marker: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Container paths for the server's machine settings file and marker. */
export function machineSettingsPaths(
  serverDataDir: string,
): MachineSettingsPaths {
  const dir = path.posix.join(serverDataDir, "data", "Machine");
  return {
    dir,
    settings: path.posix.join(dir, "settings.json"),
    marker: path.posix.join(dir, ".artizo-settings.hash"),
  };
}

/**
 * Settings declared in a devcontainer config: `customizations.vscode.settings`,
 * or the legacy top-level `settings` when the newer key is absent.
 */
export function extractVscodeSettings(
  config: unknown,
): Record<string, unknown> {
  if (!isPlainObject(config)) return {};
  const customizations = config.customizations;
  if (isPlainObject(customizations)) {
    const vscode = customizations.vscode;
    if (isPlainObject(vscode) && isPlainObject(vscode.settings)) {
      return vscode.settings;
    }
  }
  return isPlainObject(config.settings) ? config.settings : {};
}

/** Deterministic JSON with object keys sorted, for hashing. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Stable hash of the settings values; key order does not matter. */
export function settingsHash(settings: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(settings)).digest("hex");
}

/**
 * Merge settings into the text of a Machine settings.json, keeping other
 * keys and comments. Values from `settings` replace existing values for the
 * same key. Throws if the existing text is not a JSON object, so a file the
 * user broke is left alone rather than overwritten.
 */
export function mergeMachineSettings(
  existingText: string,
  settings: Record<string, unknown>,
): string {
  let text = existingText.trim() === "" ? "{}" : existingText;
  const errors: ParseError[] = [];
  const parsed = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !isPlainObject(parsed)) {
    throw new Error("existing machine settings.json is not valid JSON");
  }
  for (const [key, value] of Object.entries(settings)) {
    text = applyEdits(
      text,
      modify(text, [key], value, { formattingOptions: FORMATTING }),
    );
  }
  return text.endsWith("\n") ? text : `${text}\n`;
}

/**
 * `sh -c` script that reads merged settings from stdin, writes them
 * atomically via a PID-scoped temp file, and then stamps the applied hash
 * marker. Streaming on stdin keeps settings contents off `docker`'s argv
 * (no `ps` visibility, no Windows command-line length limit).
 */
export function buildMachineSettingsWriteScript(
  paths: MachineSettingsPaths,
  hash: string,
): string {
  return (
    `set -e\n` +
    `export PATH="$PATH:/tmp/.artizo/bin"\n` +
    `mkdir -p ${escapeShellArg(paths.dir)}\n` +
    `tmp=${escapeShellArg(paths.settings)}.tmp.$$\n` +
    `cat > "$tmp"\n` +
    `mv -f "$tmp" ${escapeShellArg(paths.settings)}\n` +
    `printf '%s' ${escapeShellArg(hash)} > ${escapeShellArg(paths.marker)}`
  );
}
