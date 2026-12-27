/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Manifest pins: settings that pick an executable, a clone source, or a
 * command must not be settable from a workspace, and the restricted list
 * must keep covering the remaining policy settings. Vendor overlays only
 * change display metadata, so the base manifest governs.
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const root = path.join(__dirname, "..", "..");
const pkg = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf-8"),
) as {
  capabilities?: {
    untrustedWorkspaces?: {
      supported?: string;
      restrictedConfigurations?: string[];
    };
    virtualWorkspaces?: { supported?: boolean };
  };
  contributes?: {
    configuration?: { properties?: Record<string, { scope?: string }> };
    commands?: Array<{ command: string }>;
  };
};

const props = pkg.contributes?.configuration?.properties ?? {};

const APPLICATION_SCOPED = [
  "artizo.dockerPath",
  "artizo.dockerRemotePath",
  "artizo.wslcPath",
  "artizo.useWslcIfInstalled",
  "artizo.dotfiles.repository",
  "artizo.dotfiles.installCommand",
  "artizo.dotfiles.targetPath",
  "artizo.forwardAuthToken",
  "artizo.serverDownload",
];

const RESTRICTED = [
  "artizo.dockerPath",
  "artizo.dockerRemotePath",
  "artizo.wslcPath",
  "artizo.useWslcIfInstalled",
  "artizo.useLegacyBuilder",
  "artizo.dotfiles.repository",
  "artizo.dotfiles.installCommand",
  "artizo.dotfiles.targetPath",
  "artizo.copyGitConfig",
  "artizo.fileLog",
];

describe("manifest scopes", () => {
  for (const key of APPLICATION_SCOPED) {
    it(`${key} is application scoped`, () => {
      expect(props[key], `${key} missing from the manifest`).toBeDefined();
      expect(props[key].scope).toBe("application");
    });
  }
});

describe("auth file forwarding", () => {
  it("defaults to asking once per host", () => {
    const def = (props["artizo.forwardAuthToken"] as { default?: unknown })?.default;
    expect(def).toBe("prompt");
  });

  it("accepts the prompt/always/never enum and legacy booleans", () => {
    const setting = props["artizo.forwardAuthToken"] as {
      oneOf?: Array<{ type?: string; enum?: string[] }>;
    };
    const branches = setting.oneOf ?? [];
    const enumBranch = branches.find((b) => b.type === "string");
    expect(enumBranch?.enum).toEqual(["prompt", "always", "never"]);
    expect(branches.some((b) => b.type === "boolean")).toBe(true);
  });
});

describe("workspace trust capability", () => {
  it("declares limited untrusted-workspace support", () => {
    expect(pkg.capabilities?.untrustedWorkspaces?.supported).toBe("limited");
  });

  it("restricts the executable, credential, and logging policy settings", () => {
    const restricted =
      pkg.capabilities?.untrustedWorkspaces?.restrictedConfigurations ?? [];
    for (const key of RESTRICTED) {
      expect(restricted, `${key} is not restricted`).toContain(key);
    }
  });

  it("every restricted key exists in the manifest", () => {
    const restricted =
      pkg.capabilities?.untrustedWorkspaces?.restrictedConfigurations ?? [];
    for (const key of restricted) {
      expect(props[key], `${key} is restricted but not declared`).toBeDefined();
    }
  });

  it("does not support virtual workspaces", () => {
    expect(pkg.capabilities?.virtualWorkspaces?.supported).toBe(false);
  });
});

describe("vendor overlays", () => {
  for (const target of ["kiro", "vscodium"]) {
    const vendorPath = path.join(root, "vendor", target, "package.json");
    if (!fs.existsSync(vendorPath)) continue;
    const vendor = JSON.parse(fs.readFileSync(vendorPath, "utf-8")) as {
      contributes?: {
        configuration?: {
          properties?: Record<string, { scope?: string }>;
        };
      };
    };
    const vendorProps = vendor.contributes?.configuration?.properties ?? {};
    it(`${target} overlay does not relax application scopes`, () => {
      for (const [key, def] of Object.entries(vendorProps)) {
        expect(props[key], `${key} is not in the base manifest`).toBeDefined();
        if (props[key]?.scope === "application") {
          expect(def.scope, `${key} loses its application scope`).toBe(
            "application",
          );
        }
      }
    });
  }
});
