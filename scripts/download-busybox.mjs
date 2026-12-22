/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Download pinned busybox-static binaries from Alpine CDN and verify SHA-256.
 *
 * Usage: node scripts/download-busybox.mjs [--arch=x86_64,aarch64] [--force]
 *
 * Skips download when tools/busybox/bb-<arch> already matches the pinned hash.
 * Uses only Node.js built-ins; no shell, tar, or curl required.
 */

import { createHash } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { get } from "node:https";
import { gunzipSync } from "node:zlib";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEST_DIR = `${ROOT}/tools/busybox`;

// Pinned Alpine busybox-static release and expected extracted binary SHA-256.
const ALPINE_VERSION = "3.23";
const BUSYBOX_VERSION = "1.37.0-r34";
const PINNED_SHA256 = {
  x86_64: "cfb7eac98dd47b927e87a5c4efed1a3b5bdebfc8026b4c9cead33fe75962ed17",
  aarch64: "4d387d7a35f7fd5cec0200b07eec92f48230a76d221842adf0f0a939c4a70927",
};

// Alpine CDN arch -> our runtime arch (matches validateArch in serverManager.ts)
const ALPINE_TO_RUNTIME = {
  x86_64: "x64",
  aarch64: "arm64",
};

// CLI args

const args = process.argv.slice(2);
const forceDownload = args.includes("--force");
const archList = (parseArg("--arch") ?? "x86_64,aarch64").split(",");

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function parseArg(flag) {
  for (const a of args) {
    if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
    if (a === flag) {
      const i = args.indexOf(a);
      return args[i + 1]?.startsWith("-") ? undefined : args[i + 1];
    }
  }
  return undefined;
}

// HTTP helper

function download(url) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    get(url, (res) => {
      if (!res.statusCode || res.statusCode >= 400) {
        reject(new Error(`HTTP ${res.statusCode} fetching ${url}`));
        return;
      }
      // Follow redirects
      if (res.statusCode >= 300 && res.headers.location) {
        resolve(download(res.headers.location));
        return;
      }
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    }).on("error", reject);
  });
}

// APK / tar.gz extraction

/**
 * Extract a single named file from a gzipped tar (APK format).
 *
 * Each tar entry is a 512-byte header followed by ceil(size, 512) bytes of data.
 */
function extractFromTarGz(gzBuf, targetPath) {
  const buf = gunzipSync(gzBuf);
  let pos = 0;
  const BLOCK = 512;

  while (pos + BLOCK <= buf.length) {
    const name = buf.toString("utf-8", pos, pos + 100).replace(/\0.*/, "");
    if (name === "") break; // end of archive (two zero blocks)

    // Parse size from octal in header bytes 124-135
    const sizeStr = buf
      .toString("utf-8", pos + 124, pos + 136)
      .replace(/\0.*/, "");
    const size = parseInt(sizeStr, 8) || 0;
    pos += BLOCK;

    if (name === targetPath) {
      return buf.subarray(pos, pos + size);
    }

    // Skip data blocks (padded to 512)
    pos += Math.ceil(size / BLOCK) * BLOCK;
  }

  return null;
}

// Main

// Windows AV (Defender et al.) briefly locks a freshly-written executable
// while it scans it, which surfaces as `UNKNOWN: unknown error, open ...` on
// the next writeFile of a binary in the same directory. Retry with backoff so
// a transient scan doesn't fail the whole package build.
async function writeBinary(dest, buf) {
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await writeFile(dest, buf, { mode: 0o755 });
      return;
    } catch (err) {
      lastErr = err;
      // Retry on the Windows-flaky open errors; bail on anything else.
      const code = err?.code;
      if (
        code !== "UNKNOWN" &&
        code !== "EBUSY" &&
        code !== "EPERM" &&
        code !== "EACCES"
      ) {
        throw err;
      }
      await sleep(250 * Math.pow(2, attempt));
    }
  }
  throw lastErr;
}

async function main() {
  await mkdir(DEST_DIR, { recursive: true });

  const cdn = `https://dl-cdn.alpinelinux.org/alpine/v${ALPINE_VERSION}/main`;

  for (const alpineArch of archList) {
    const expectedHash = PINNED_SHA256[alpineArch];
    if (!expectedHash) {
      throw new Error(`No pinned busybox SHA-256 for arch: ${alpineArch}`);
    }
    const runtimeArch = ALPINE_TO_RUNTIME[alpineArch] ?? alpineArch;
    const dest = `${DEST_DIR}/bb-${runtimeArch}`;
    console.log(`${alpineArch} -> bb-${runtimeArch}`);

    if (!forceDownload) {
      try {
        const existing = await readFile(dest);
        if (sha256(existing) === expectedHash) {
          console.log(`  up to date (busybox-static ${BUSYBOX_VERSION}, sha256 verified)`);
          continue;
        }
      } catch {
        // Missing or unreadable; fall through to download.
      }
    }

    const apkUrl = `${cdn}/${alpineArch}/busybox-static-${BUSYBOX_VERSION}.apk`;
    process.stdout.write(`  Downloading busybox-static ${BUSYBOX_VERSION}... `);
    const apkBuf = await download(apkUrl);

    const binary = extractFromTarGz(apkBuf, "bin/busybox.static");
    if (!binary) throw new Error("bin/busybox.static not found in apk");

    const actualHash = sha256(binary);
    if (actualHash !== expectedHash) {
      throw new Error(
        `SHA-256 mismatch for ${alpineArch} busybox-static ${BUSYBOX_VERSION}: expected ${expectedHash}, got ${actualHash}`,
      );
    }

    await writeBinary(dest, binary);
    console.log(`done (${(binary.length / 1024 / 1024).toFixed(1)} MB, sha256 verified)`);
  }
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  process.exit(1);
});
