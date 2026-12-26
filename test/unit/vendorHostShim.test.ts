/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Guards the artizo host shim in the vendored devcontainers CLI.
 *
 * `spec-utils/fileOps.ts` resolves the host bound to the current call chain
 * (the `runWithCLIHost` seam) and is the one place vendored code should get
 * file, path, homedir and tmpdir operations. The files below have been made
 * host-neutral; if a vendor re-sync drops that, these tests fail instead of
 * a remote build failing in the field.
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const vendorRoot = "vendor/devcontainers-cli/src";

function read(rel: string): string {
  return fs.readFileSync(path.join(vendorRoot, rel), "utf-8");
}

/** Launch-path files that must not touch local fs/os/child_process directly. */
const HOST_NEUTRAL = [
  "spec-configuration/containerCollectionsOCI.ts",
  "spec-configuration/containerFeaturesConfiguration.ts",
  "spec-configuration/containerFeaturesOrder.ts",
  "spec-configuration/controlManifest.ts",
  "spec-configuration/featureAdvisories.ts",
  "spec-configuration/httpOCIRegistry.ts",
  "spec-configuration/lockfile.ts",
];

describe("vendored host shim", () => {
  it("exposes the shim from fileOps", () => {
    const src = read("spec-utils/fileOps.ts");
    expect(src).toContain("export function hostIo(");
    expect(src).toContain("export function hostPath(");
    expect(src).toContain("export async function hostTmpdir(");
    expect(src).toContain("export async function hostHomedir(");
    expect(src).toContain("injectedHost()");
  });

  it("exposes injectedHost from the cliHost seam", () => {
    const src = read("spec-common/cliHost.ts");
    expect(src).toContain("export function injectedHost(");
    expect(src).toContain("export function runWithCLIHost");
  });

  for (const rel of HOST_NEUTRAL) {
    it(`${rel} does not use local fs/os/child_process`, () => {
      const src = read(rel);
      const banned = [
        /from ['"](node:)?fs['"]/,
        /from ['"](node:)?os['"]/,
        /from ['"](node:)?child_process['"]/,
      ];
      for (const re of banned) {
        expect(src, `${rel} matches ${re}`).not.toMatch(re);
      }
    });
  }

  it("keeps the control manifest and docker config on the shim", () => {
    expect(read("spec-configuration/controlManifest.ts")).toContain("hostIo(");
    expect(read("spec-configuration/httpOCIRegistry.ts")).toContain(
      "hostHomedir(",
    );
  });
});