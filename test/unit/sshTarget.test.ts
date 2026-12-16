/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect, vi } from "vitest";

// Mock vscode (required by the logger import chain of containerProxy).
vi.mock("vscode", () => ({
  window: {
    createOutputChannel: vi.fn(() => ({
      appendLine: vi.fn(),
      show: vi.fn(),
      dispose: vi.fn(),
    })),
  },
}));

import { validateSshTarget } from "../../src/ssh/target";
import { decodeSshAuthority } from "../../src/remote/containerProxy";

function hex(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), "utf-8").toString("hex");
}

describe("validateSshTarget", () => {
  it("accepts ordinary targets", () => {
    expect(validateSshTarget({ host: "example.com" })).toEqual({
      host: "example.com",
    });
    expect(
      validateSshTarget({ host: "10.0.0.1", user: "dev", port: 2222 }),
    ).toEqual({ host: "10.0.0.1", user: "dev", port: 2222 });
    expect(validateSshTarget({ host: "::1" })).toEqual({ host: "::1" });
  });

  const bad: Array<[string, { host: string; user?: string; port?: number }]> = [
    ["empty host", { host: "" }],
    ["dash host", { host: "-oProxyCommand=x" }],
    ["dash user", { host: "h", user: "-x" }],
    ["empty user", { host: "h", user: "" }],
    ["space in host", { host: "a b" }],
    ["tab in user", { host: "h", user: "a\tb" }],
    ["newline in host", { host: "a\nb" }],
    ["port zero", { host: "h", port: 0 }],
    ["port too large", { host: "h", port: 65536 }],
    ["fractional port", { host: "h", port: 22.5 }],
  ];
  for (const [name, target] of bad) {
    it(`rejects ${name}`, () => {
      expect(() => validateSshTarget(target)).toThrow();
    });
  }
});

describe("decodeSshAuthority validation", () => {
  it("decodes an ordinary hex payload", () => {
    expect(
      decodeSshAuthority(`ssh-remote+${hex({ hostName: "10.0.0.5", user: "dev", port: 2222 })}`),
    ).toEqual({ sshHost: "10.0.0.5", sshUser: "dev", sshPort: 2222 });
  });

  it("rejects an option-shaped host in a hex payload", () => {
    expect(() =>
      decodeSshAuthority(`ssh-remote+${hex({ hostName: "-oProxyCommand=x", user: "dev" })}`),
    ).toThrow(/Invalid SSH host/);
  });

  it("rejects an option-shaped user in a hex payload", () => {
    expect(() =>
      decodeSshAuthority(`ssh-remote+${hex({ hostName: "host", user: "-oProxyCommand=x" })}`),
    ).toThrow(/Invalid SSH user/);
  });

  it("rejects an out-of-range port in a hex payload", () => {
    expect(() =>
      decodeSshAuthority(`ssh-remote+${hex({ hostName: "host", user: "dev", port: 70000 })}`),
    ).toThrow(/Invalid SSH port/);
  });

  it("rejects an option-shaped host in the plain form", () => {
    expect(() => decodeSshAuthority("ssh-remote+-oProxyCommand=x")).toThrow(
      /Invalid SSH host/,
    );
  });

  it("rejects whitespace in the plain form", () => {
    expect(() => decodeSshAuthority("ssh-remote+bad host")).toThrow(
      /Invalid SSH host/,
    );
  });
});
