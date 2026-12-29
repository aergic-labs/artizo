/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect } from "vitest";
import { parse } from "jsonc-parser";
import {
  buildMachineSettingsWriteScript,
  extractVscodeSettings,
  machineSettingsPaths,
  mergeMachineSettings,
  settingsHash,
} from "../../src/config/machineSettings";

describe("extractVscodeSettings", () => {
  it("reads customizations.vscode.settings", () => {
    expect(
      extractVscodeSettings({
        customizations: {
          vscode: { settings: { "rust-analyzer.cargo.features": "all" } },
        },
      }),
    ).toEqual({ "rust-analyzer.cargo.features": "all" });
  });

  it("falls back to the legacy top-level settings", () => {
    expect(extractVscodeSettings({ settings: { "editor.tabSize": 2 } })).toEqual({
      "editor.tabSize": 2,
    });
  });

  it("prefers customizations.vscode.settings over legacy settings", () => {
    expect(
      extractVscodeSettings({
        customizations: { vscode: { settings: { "editor.tabSize": 4 } } },
        settings: { "editor.tabSize": 2 },
      }),
    ).toEqual({ "editor.tabSize": 4 });
  });

  it("returns {} when absent or not an object", () => {
    expect(extractVscodeSettings(undefined)).toEqual({});
    expect(extractVscodeSettings({})).toEqual({});
    expect(extractVscodeSettings({ customizations: {} })).toEqual({});
    expect(extractVscodeSettings({ customizations: { vscode: {} } })).toEqual({});
    expect(
      extractVscodeSettings({ customizations: { vscode: { settings: [] } } }),
    ).toEqual({});
    expect(extractVscodeSettings({ customizations: { vscode: { settings: null } } })).toEqual({});
  });
});

describe("mergeMachineSettings", () => {
  it("creates a JSON object when the existing file is empty", () => {
    const merged = mergeMachineSettings("", { "editor.tabSize": 4 });
    expect(parse(merged)).toEqual({ "editor.tabSize": 4 });
    expect(merged.endsWith("\n")).toBe(true);
  });

  it("keeps other keys and comments", () => {
    const existing = [
      "{",
      "    // user comment",
      '    "files.eol": "\\n",',
      '    "editor.tabSize": 2',
      "}",
      "",
    ].join("\n");

    const merged = mergeMachineSettings(existing, {
      "editor.tabSize": 4,
      "rust-analyzer.cargo.features": "all",
    });

    expect(parse(merged)).toEqual({
      "files.eol": "\n",
      "editor.tabSize": 4,
      "rust-analyzer.cargo.features": "all",
    });
    expect(merged).toContain("// user comment");
  });

  it("throws instead of overwriting a file that is not valid JSON", () => {
    expect(() =>
      mergeMachineSettings("{ not json", { "editor.tabSize": 4 }),
    ).toThrow(/not valid JSON/);
  });
});

describe("settingsHash", () => {
  it("ignores key order", () => {
    expect(settingsHash({ a: 1, b: { y: 2, x: 1 } })).toBe(
      settingsHash({ b: { x: 1, y: 2 }, a: 1 }),
    );
  });

  it("changes when a value changes", () => {
    expect(settingsHash({ "editor.tabSize": 2 })).not.toBe(
      settingsHash({ "editor.tabSize": 4 }),
    );
  });
});

describe("machineSettingsPaths", () => {
  it("points at data/Machine under the server data dir", () => {
    expect(machineSettingsPaths("/tmp/.vscodium-server")).toEqual({
      dir: "/tmp/.vscodium-server/data/Machine",
      settings: "/tmp/.vscodium-server/data/Machine/settings.json",
      marker: "/tmp/.vscodium-server/data/Machine/.artizo-settings.hash",
    });
  });
});

describe("buildMachineSettingsWriteScript", () => {
  const paths = machineSettingsPaths("/tmp/.vscodium-server");

  it("reads merged settings from stdin, writes atomically via PID temp file, and stamps the hash", () => {
    const script = buildMachineSettingsWriteScript(paths, "abc123");
    expect(script).toContain('export PATH="$PATH:/tmp/.artizo/bin"');
    expect(script).toContain(
      "mkdir -p '/tmp/.vscodium-server/data/Machine'",
    );
    expect(script).toContain(
      "tmp='/tmp/.vscodium-server/data/Machine/settings.json'.tmp.$$",
    );
    expect(script).toContain('cat > "$tmp"');
    expect(script).toContain(
      `mv -f "$tmp" '/tmp/.vscodium-server/data/Machine/settings.json'`,
    );
    expect(script).toContain(
      "printf '%s' 'abc123' > '/tmp/.vscodium-server/data/Machine/.artizo-settings.hash'",
    );
  });
});
