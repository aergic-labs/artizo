/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * The exec-wrapper frame protocol is declared twice: in
 * `go/exec-wrapper/main.go` and in `src/remote/execWrapperClient.ts`. Renumbering one side alone still
 * typechecks and fails at runtime, so this test pins the ids together.
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const root = path.resolve(__dirname, "../..");

function read(rel: string): string {
  return fs.readFileSync(path.join(root, rel), "utf-8");
}

function tsConstants(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of read("src/remote/execWrapperClient.ts").matchAll(
    /const (FRAME_[A-Z_]+) = (\d+);/g,
  )) {
    out[m[1]] = Number(m[2]);
  }
  return out;
}

function goConstants(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of read("go/exec-wrapper/main.go").matchAll(
    /(frame[A-Z][A-Za-z]*) +byte = (\d+)/g,
  )) {
    // frameStdinEnd -> FRAME_STDIN_END
    const name = `FRAME_${m[1]
      .slice("frame".length)
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .toUpperCase()}`;
    out[name] = Number(m[2]);
  }
  return out;
}

describe("exec-wrapper frame contract", () => {
  it("sends the frame ids the Go wrapper declares", () => {
    const ts = tsConstants();
    const go = goConstants();
    expect(Object.keys(ts).length).toBeGreaterThan(0);
    expect(Object.keys(go).length).toBeGreaterThan(0);
    for (const [name, id] of Object.entries(ts)) {
      expect(go[name], `${name} is missing from go/exec-wrapper/main.go`).toBe(
        id,
      );
    }
  });
});