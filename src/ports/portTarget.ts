/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Normalize the container-side host of a `"host:port"` forwardPorts entry.
 *
 * A loopback alias means the same as a bare port, and the spec's own tooling
 * (Kiro's `dt()`) maps a bare port to `localhost`. Folding both to "no host"
 * keeps the forwarder keyed the same way, so `[1234, "localhost:1234"]` is one
 * target rather than two forwards fighting over the local port.
 */
export function normalizeContainerHost(
  host: string | undefined,
): string | undefined {
  if (!host) return undefined;
  const trimmed = host.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.toLowerCase();
  if (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  ) {
    return undefined;
  }
  return trimmed;
}