/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect, vi } from "vitest";
import { parse } from "jsonc-parser";

vi.mock("vscode", () => ({
  env: {},
  workspace: { workspaceFolders: [], fs: {} },
  Uri: { joinPath: (...a: any[]) => a, parse: (s: string) => s },
}));

import { applyRanges, entryRanges } from "../../src/remote/legacySideload";

const EXT_ID = "aergic.artizo-kiro";
const FOLDER = "aergic.artizo-kiro-0.11.6";

function apply(text: string, ranges: Array<[number, number]>): string {
  return applyRanges(text, ranges);
}

function entry(id: string, folder: string): Record<string, unknown> {
  return {
    identifier: { id },
    relativeLocation: folder,
    location: { path: `/x/${folder}` },
  };
}

function indexText(entries: unknown[], eol = "\n"): string {
  return JSON.stringify(entries, null, 2).split("\n").join(eol);
}

describe("entryRanges", () => {
  it("removes a middle entry and leaves valid JSON", () => {
    const text = indexText([
      entry("other.ext", "other.ext-1.0.0"),
      entry(EXT_ID, FOLDER),
      entry("third.ext", "third.ext-1.0.0"),
    ]);
    const out = apply(text, entryRanges(text, FOLDER, EXT_ID));
    const parsed = parse(out) as Array<{ identifier: { id: string } }>;
    expect(parsed.map((e) => e.identifier.id)).toEqual([
      "other.ext",
      "third.ext",
    ]);
  });

  it("removes the last entry", () => {
    const text = indexText([
      entry("other.ext", "other.ext-1.0.0"),
      entry(EXT_ID, FOLDER),
    ]);
    const out = apply(text, entryRanges(text, FOLDER, EXT_ID));
    const parsed = parse(out) as Array<{ identifier: { id: string } }>;
    expect(parsed.map((e) => e.identifier.id)).toEqual(["other.ext"]);
  });

  it("removes the first entry", () => {
    const text = indexText([
      entry(EXT_ID, FOLDER),
      entry("other.ext", "other.ext-1.0.0"),
    ]);
    const out = apply(text, entryRanges(text, FOLDER, EXT_ID));
    const parsed = parse(out) as Array<{ identifier: { id: string } }>;
    expect(parsed.map((e) => e.identifier.id)).toEqual(["other.ext"]);
  });

  it("leaves a single-entry index as [] and valid", () => {
    const text = indexText([entry(EXT_ID, FOLDER)]);
    const out = apply(text, entryRanges(text, FOLDER, EXT_ID));
    expect(parse(out)).toEqual([]);
    expect(out.trim()).toBe("[]");
  });

  it("keeps CRLF endings in untouched text", () => {
    const text = indexText(
      [entry("other.ext", "other.ext-1.0.0"), entry(EXT_ID, FOLDER)],
      "\r\n",
    );
    const out = apply(text, entryRanges(text, FOLDER, EXT_ID));
    expect(out.includes("\r\n")).toBe(true);
    expect(out.replace(/\r\n/g, "")).not.toContain("\n");
    expect(parse(out)).toHaveLength(1);
  });

  it("matches by folder name even when the id differs", () => {
    const text = indexText([entry("weird.id", FOLDER)]);
    expect(entryRanges(text, FOLDER, EXT_ID)).toHaveLength(1);
  });

  it("returns nothing when our entry is absent", () => {
    const text = indexText([entry("other.ext", "other.ext-1.0.0")]);
    expect(entryRanges(text, FOLDER, EXT_ID)).toEqual([]);
  });

  it("removes two adjacent matching entries at the end without corrupting JSON", () => {
    const text = indexText([
      entry("other.ext", "other.ext-1.0.0"),
      entry(EXT_ID, FOLDER),
      entry(EXT_ID, FOLDER),
    ]);
    const out = apply(text, entryRanges(text, FOLDER, EXT_ID));
    expect(() => JSON.parse(out)).not.toThrow();
    const parsed = JSON.parse(out) as Array<{ identifier: { id: string } }>;
    expect(parsed.map((e) => e.identifier.id)).toEqual(["other.ext"]);
  });

  it("does not strip a non-sideloaded install of the same extension id in another folder", () => {
    const text = indexText([
      entry(EXT_ID, "aergic.artizo-kiro-0.11.8"),
      entry(EXT_ID, FOLDER),
    ]);
    const out = apply(text, entryRanges(text, FOLDER, EXT_ID));
    const parsed = JSON.parse(out) as Array<{ relativeLocation: string }>;
    expect(parsed.map((e) => e.relativeLocation)).toEqual([
      "aergic.artizo-kiro-0.11.8",
    ]);
  });
});