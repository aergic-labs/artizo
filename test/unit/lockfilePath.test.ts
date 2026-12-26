/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Guards the vendored lockfile path resolution.
 *
 * `DevContainerConfig.configFilePath` is a `vscode-fileHost` URI. Its `fsPath`
 * is formatted for the apex, so a remote target would compute a relative
 * lockfile path (observed: the lockfile landed in the host's home directory).
 * Resolution must use the target platform, like the CLI's config paths.
 */

import { describe, it, expect } from "vitest";

const vendorRoot = "../../vendor/devcontainers-cli/src";

interface LockfileModule {
  getLockfilePath(
    config: { configFilePath: { scheme: string; authority: string; path: string } },
    platform: NodeJS.Platform,
  ): string;
}

async function load(): Promise<LockfileModule> {
  return (await import(`${vendorRoot}/spec-configuration/lockfile`)) as LockfileModule;
}

function configFor(path: string) {
  return {
    configFilePath: { scheme: "vscode-fileHost", authority: "", path },
  };
}

describe("vendored getLockfilePath", () => {
  it("resolves next to the config on a linux target", async () => {
    const { getLockfilePath } = await load();
    expect(
      getLockfilePath(configFor("/home/u/proj/.devcontainer/devcontainer.json"), "linux"),
    ).toBe("/home/u/proj/.devcontainer/devcontainer-lock.json");
  });

  it("keeps the dot-prefixed name for dot config files", async () => {
    const { getLockfilePath } = await load();
    expect(
      getLockfilePath(configFor("/home/u/proj/.devcontainer.json"), "linux"),
    ).toBe("/home/u/proj/.devcontainer-lock.json");
  });

  it("uses windows separators for a win32 target", async () => {
    const { getLockfilePath } = await load();
    expect(
      getLockfilePath(configFor("/c:/Users/u/proj/devcontainer.json"), "win32"),
    ).toBe("c:\\Users\\u\\proj\\devcontainer-lock.json");
  });
});