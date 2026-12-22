/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Server tarball entry check.
 *
 * setup.sh extracts the tarball with busybox tar into the container's
 * install directory. Archive links are created as-is and later entries
 * write through them, so a tarball could place files anywhere the
 * container user can write. The tarball's own code runs in the container
 * anyway; this is a second line.
 *
 * Rejects: symlink and hardlink entries, and names that after a one-level
 * strip are absolute or contain a `..` segment.
 */

import { gunzip } from "node:zlib";
import { promisify } from "node:util";

const gunzipAsync = promisify(gunzip);

const BLOCK = 512;
/** Tar bytes scanned between event-loop yields. */
const WALK_SLICE = 1 << 20;

/** Yield so timers, IPC, and other extensions keep running. */
const yieldToLoop = (): Promise<void> =>
  new Promise<void>((resolve) => setImmediate(resolve));

function cString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const zero = slice.indexOf(0);
  return slice.subarray(0, zero === -1 ? slice.length : zero).toString("utf-8");
}

function octal(buf: Buffer, start: number, len: number): number {
  const s = cString(buf, start, len).trim();
  return s ? parseInt(s, 8) : 0;
}

/** Reject an entry name that would escape after `--strip-components=1`. */
export function checkTarEntryName(name: string): void {
  if (name.startsWith("/")) {
    throw new Error(`Server tarball entry is absolute: "${name}"`);
  }
  const components = name.split("/").filter((c) => c.length > 0);
  const rest = components.slice(1);
  if (rest.some((c) => c === "..")) {
    throw new Error(`Server tarball entry escapes the install dir: "${name}"`);
  }
}

/** Parse PAX extended-header records and return the `path` override. */
function paxPath(data: Buffer): string | undefined {
  const text = data.toString("utf-8");
  let i = 0;
  let path: string | undefined;
  while (i < text.length) {
    const sp = text.indexOf(" ", i);
    if (sp === -1) break;
    const len = parseInt(text.slice(i, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const rec = text.slice(sp + 1, i + len).replace(/\n$/, "");
    const eq = rec.indexOf("=");
    if (eq !== -1 && rec.slice(0, eq) === "path") path = rec.slice(eq + 1);
    i += len;
  }
  return path;
}

/**
 * Throw when the gzipped tar has an entry that could redirect a write
 * outside the install directory.
 *
 * Async on purpose. The REH tarball is ~90MB compressed and the block walk
 * runs over several hundred MB decompressed; done synchronously it blocks the
 * extension host long enough to stall zygos' keepalive, which then reaps the
 * ssh session mid-upload. Decompress off-thread and yield while scanning.
 */
export async function validateServerTarball(gz: Buffer): Promise<void> {
  let tar: Buffer;
  try {
    tar = await gunzipAsync(gz);
  } catch (err) {
    throw new Error(
      `Server tarball is not valid gzip: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let pos = 0;
  let yieldedAt = 0;
  let longName: string | undefined;
  let paxName: string | undefined;

  while (pos + BLOCK <= tar.length) {
    if (pos - yieldedAt >= WALK_SLICE) {
      await yieldToLoop();
      yieldedAt = pos;
    }
    if (tar.subarray(pos, pos + BLOCK).every((b) => b === 0)) break;

    let name = cString(tar, pos, 100);
    if (cString(tar, pos + 257, 6).startsWith("ustar")) {
      const prefix = cString(tar, pos + 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    const size = octal(tar, pos + 124, 12);
    const type = String.fromCharCode(tar[pos + 156] || 0x30);
    pos += BLOCK;
    const data = tar.subarray(pos, pos + size);
    pos += Math.ceil(size / BLOCK) * BLOCK;

    // GNU/PAX metadata entries carry the name of the entry that follows.
    if (type === "L") {
      longName = cString(data, 0, data.length);
      continue;
    }
    if (type === "x") {
      paxName = paxPath(data) ?? paxName;
      continue;
    }
    if (type === "g" || type === "K") continue;

    const entryName = paxName ?? longName ?? name;
    paxName = undefined;
    longName = undefined;

    if (type === "1" || type === "2") {
      throw new Error(`Server tarball entry is a link: "${entryName}"`);
    }
    checkTarEntryName(entryName);
  }
}
