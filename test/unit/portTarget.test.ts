/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect } from "vitest";
import { normalizeContainerHost } from "../../src/ports/portTarget";

describe("normalizeContainerHost", () => {
  it("folds loopback aliases to no host", () => {
    expect(normalizeContainerHost("localhost")).toBeUndefined();
    expect(normalizeContainerHost("LOCALHOST")).toBeUndefined();
    expect(normalizeContainerHost("  127.0.0.1 ")).toBeUndefined();
    expect(normalizeContainerHost("::1")).toBeUndefined();
    expect(normalizeContainerHost("[::1]")).toBeUndefined();
  });

  it("keeps real container-side hosts", () => {
    expect(normalizeContainerHost("db")).toBe("db");
    expect(normalizeContainerHost("db-replica")).toBe("db-replica");
  });

  it("treats no host as loopback", () => {
    expect(normalizeContainerHost(undefined)).toBeUndefined();
    expect(normalizeContainerHost("")).toBeUndefined();
  });
});