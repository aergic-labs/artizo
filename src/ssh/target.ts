/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Validation for ssh destinations built from authority payloads.
 *
 * A host or user starting with `-` is read by ssh as an option (for example
 * `-oProxyCommand=...`), and whitespace or control characters break argv
 * framing. Values are validated where they are decoded and again before
 * spawning; spawn sites also end option parsing with `--`.
 */

export interface SshTarget {
  host: string;
  user?: string;
  port?: number;
}

/** Thrown for a decoded destination ssh must not receive. */
export class InvalidSshTargetError extends Error {}

function hasUnsafeChars(s: string): boolean {
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || /\s/.test(ch)) return true;
  }
  return false;
}

export function validateSshTarget(t: SshTarget): SshTarget {
  if (!t.host) {
    throw new InvalidSshTargetError("Invalid SSH host: empty");
  }
  if (t.host.startsWith("-") || hasUnsafeChars(t.host)) {
    throw new InvalidSshTargetError(`Invalid SSH host: "${t.host}"`);
  }
  if (t.user !== undefined) {
    if (!t.user || t.user.startsWith("-") || hasUnsafeChars(t.user)) {
      throw new InvalidSshTargetError(`Invalid SSH user: "${t.user}"`);
    }
  }
  if (t.port !== undefined) {
    if (!Number.isInteger(t.port) || t.port < 1 || t.port > 65535) {
      throw new InvalidSshTargetError(`Invalid SSH port: ${String(t.port)}`);
    }
  }
  return t;
}
