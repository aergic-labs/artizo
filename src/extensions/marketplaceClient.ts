/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Open VSX Registry client for fetching extension metadata and downloading VSIX files.
 */

import * as https from "node:https";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";

/**
 * Metadata returned from the Open VSX Registry for an extension.
 */
export interface ExtensionMetadata {
  namespace: string;
  name: string;
  version: string;
  displayName?: string;
  description?: string;
  downloadUrl: string;
  extensionKind?: string[];
  /**
   * Target platform for the VSIX (e.g. "universal", "linux-x64").
   * Open VSX returns this per-version; it determines the folder suffix
   * the server's extension scanner expects (`<id>-<version>-<platform>`).
   */
  targetPlatform?: string;
  /**
   * Per-platform download URLs when the extension ships platform-specific
   * builds. Keys are TargetPlatform strings ("linux-x64", "linux-arm64",
   * ...), values are the VSIX URL. Universal-only extensions have just
   * `{ "universal": url }` or omit this field.
   */
  downloads?: Record<string, string>;
  /**
   * Publisher display name from the registry. Falls back to the
   * namespace (publisher id) when the registry provides no separate
   * display name.
   */
  publisherDisplayName?: string;
  /** Extension IDs that this extension hard-depends on (namespace.name). */
  dependencies: string[];
  /** Extension IDs bundled by this extension pack (namespace.name). */
  bundledExtensions: string[];
  /** Error from metadata fetch, when the fetch failed. */
  fetchError?: string;
}

/**
 * Options for the marketplace client, allowing injection of a custom HTTP fetcher for testing.
 */
export interface MarketplaceClientOptions {
  registryUrl?: string;
  /** IDE VS Code engine version (e.g. `vscode.version`) for compatibility filtering. */
  vscodeVersion?: string;
  httpGet?: (url: string) => Promise<string>;
  httpPost?: (
    url: string,
    body: string,
    headers: Record<string, string>,
  ) => Promise<string>;
  httpDownload?: (url: string, destPath: string) => Promise<void>;
}

const DEFAULT_REGISTRY_URL = "https://open-vsx.org/api";

/**
 * Derive the VS Code gallery query endpoint from an Open VSX REST API base URL
 * (`.../api` -> `.../vscode/gallery/extensionquery`).
 */
export function deriveGalleryQueryUrl(registryUrl: string): string | undefined {
  const trimmed = registryUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/api")) {
    return `${trimmed.slice(0, -4)}/vscode/gallery/extensionquery`;
  }
  return undefined;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
}

function parseSemver(raw: string): ParsedSemver | undefined {
  const m = raw.trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return undefined;
  return {
    major: Number(m[1]),
    minor: m[2] !== undefined ? Number(m[2]) : 0,
    patch: m[3] !== undefined ? Number(m[3]) : 0,
  };
}

function cmpSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function satisfiesClause(clause: string, v: ParsedSemver): boolean {
  const c = clause.trim();
  if (!c || c === "*" || c === "x" || c === "X") return true;

  // Wildcards like 1.x or 1.93.x
  const wild = c.match(/^v?(\d+)(?:\.(\d+|x|X|\*))?(?:\.(x|X|\*))?$/);
  if (wild && (wild[2] === "x" || wild[2] === "X" || wild[2] === "*" || wild[3])) {
    if (v.major !== Number(wild[1])) return false;
    if (wild[2] && !/^[xX*]$/.test(wild[2]) && v.minor !== Number(wild[2])) {
      return false;
    }
    return true;
  }

  const m = c.match(/^(\^|~|>=|<=|>|<|=)?\s*(.+)$/);
  if (!m) return true;
  const op = m[1] ?? "=";
  const target = parseSemver(m[2]);
  if (!target) return true;

  switch (op) {
    case "^": {
      if (cmpSemver(v, target) < 0) return false;
      // Caret allows minor/patch bumps for major > 0, patch bumps for 0.minor, exact for 0.0.patch.
      if (target.major > 0) return v.major === target.major;
      if (target.minor > 0) return v.major === 0 && v.minor === target.minor;
      return v.major === 0 && v.minor === 0 && v.patch === target.patch;
    }
    case "~":
      return (
        cmpSemver(v, target) >= 0 &&
        v.major === target.major &&
        v.minor === target.minor
      );
    case ">=":
      return cmpSemver(v, target) >= 0;
    case ">":
      return cmpSemver(v, target) > 0;
    case "<=":
      return cmpSemver(v, target) <= 0;
    case "<":
      return cmpSemver(v, target) < 0;
    case "=":
      return cmpSemver(v, target) === 0;
    default:
      return true;
  }
}

/**
 * Check whether an extension's `engines.vscode` range is satisfied by the
 * running IDE's VS Code version (e.g. `^1.93.0` against `1.100.2`).
 * Missing or unparseable ranges/versions default to compatible so we don't
 * block installs on non-standard metadata.
 */
export function isEngineCompatible(
  engineRange: string | undefined,
  vscodeVersion: string,
): boolean {
  if (!engineRange) return true;
  const trimmed = engineRange.trim();
  if (!trimmed || trimmed === "*") return true;
  const v = parseSemver(vscodeVersion);
  if (!v) return true;

  // Support OR groups (`||`) and space-separated AND clauses (`>=1.80.0 <2.0.0`).
  return trimmed.split("||").some((group) => {
    const clauses = group.trim().split(/\s+/).filter(Boolean);
    return clauses.length > 0 && clauses.every((cl) => satisfiesClause(cl, v));
  });
}

/** Max HTTP redirects to follow before giving up (prevents redirect loops). */
const MAX_REDIRECTS = 5;

/**
 * Open VSX co-locates a SHA-256 checksum file next to each VSIX (same path,
 * `.vsix` -> `.sha256`; exposed as `files.sha256` in the registry API since
 * open-vsx v0.10.0 / eclipse-openvsx#678). Derive that URL from the resolved
 * download URL so we verify the exact artifact we fetched (universal or
 * platform-specific). Returns undefined for non-`.vsix` URLs.
 */
export function deriveChecksumUrl(downloadUrl: string): string | undefined {
  if (!/\.vsix$/i.test(downloadUrl)) return undefined;
  return downloadUrl.replace(/\.vsix$/i, ".sha256");
}

/**
 * Parse a SHA-256 checksum file. Accepts either a bare hex digest or the
 * `sha256sum` format (`<hex>  <filename>`). Returns the lowercase 64-char hex
 * digest, or undefined if the content isn't a valid SHA-256.
 */
export function parseSha256(text: string): string | undefined {
  const token = text.trim().split(/\s+/)[0] ?? "";
  return /^[0-9a-f]{64}$/i.test(token) ? token.toLowerCase() : undefined;
}

export function parseExtensionId(id: string): {
  namespace: string;
  name: string;
} {
  const dotIndex = id.indexOf(".");
  if (dotIndex <= 0 || dotIndex === id.length - 1) {
    throw new Error(
      `Invalid extension ID format: "${id}". Expected "namespace.name".`,
    );
  }
  return {
    namespace: id.substring(0, dotIndex),
    name: id.substring(dotIndex + 1),
  };
}

/**
 * Resolve a redirect target and reject downgrades. VSIX bytes are extracted
 * and run locally, so a redirect off HTTPS would be a MITM foothold. Returns
 * the absolute next URL, or throws if it isn't HTTPS.
 */
function resolveRedirect(location: string, current: string): string {
  const next = new URL(location, current).href;
  if (!next.startsWith("https:")) {
    throw new Error(`Refusing to follow non-HTTPS redirect to ${next}`);
  }
  return next;
}

function defaultHttpGet(
  url: string,
  redirectsLeft = MAX_REDIRECTS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!url.startsWith("https:")) {
      reject(new Error(`Refusing non-HTTPS URL: ${url}`));
      return;
    }
    https
      .get(url, (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error(`Too many redirects fetching ${url}`));
            return;
          }
          try {
            const next = resolveRedirect(res.headers.location, url);
            defaultHttpGet(next, redirectsLeft - 1).then(resolve, reject);
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
          return;
        }

        if (res.statusCode && res.statusCode >= 400) {
          reject(new Error(`HTTP ${res.statusCode} for ${url}`));
          return;
        }

        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
        res.on("error", reject);
      })
      .on("error", reject);
  });
}

function defaultHttpDownload(
  url: string,
  destPath: string,
  redirectsLeft = MAX_REDIRECTS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!url.startsWith("https:")) {
      reject(new Error(`Refusing non-HTTPS URL: ${url}`));
      return;
    }
    https
      .get(url, (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error(`Too many redirects downloading ${url}`));
            return;
          }
          try {
            const next = resolveRedirect(res.headers.location, url);
            defaultHttpDownload(next, destPath, redirectsLeft - 1).then(
              resolve,
              reject,
            );
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
          return;
        }

        if (res.statusCode && res.statusCode >= 400) {
          reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
          return;
        }

        const fileStream = fs.createWriteStream(destPath);
        res.pipe(fileStream);
        res.on("error", (err) => {
          // Without this handler, a socket error mid-download never settles
          // the promise, the WriteStream stays open, and a partial file is
          // left on disk. Destroy the stream, unlink, and reject.
          fileStream.destroy();
          fs.unlink(destPath, () => {});
          reject(err);
        });
        fileStream.on("finish", () => {
          fileStream.close();
          resolve();
        });
        fileStream.on("error", (err) => {
          fs.unlink(destPath, () => {});
          reject(err);
        });
      })
      .on("error", (err) => {
        reject(err);
      });
  });
}

function defaultHttpPost(
  url: string,
  body: string,
  headers: Record<string, string>,
  redirectsLeft = MAX_REDIRECTS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!url.startsWith("https:")) {
      reject(new Error(`Refusing non-HTTPS URL: ${url}`));
      return;
    }
    const req = https.request(
      url,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error(`Too many redirects posting to ${url}`));
            return;
          }
          try {
            const next = resolveRedirect(res.headers.location, url);
            defaultHttpPost(next, body, headers, redirectsLeft - 1).then(
              resolve,
              reject,
            );
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
          return;
        }

        if (res.statusCode && res.statusCode >= 400) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} for ${url}`));
          return;
        }

        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

/**
 * Client for the Open VSX Registry.
 */
export class MarketplaceClient {
  private readonly registryUrl: string;
  private readonly vscodeVersion: string | undefined;
  private readonly httpGet: (url: string) => Promise<string>;
  private readonly httpPost: (
    url: string,
    body: string,
    headers: Record<string, string>,
  ) => Promise<string>;
  private readonly httpDownload: (
    url: string,
    destPath: string,
  ) => Promise<void>;

  constructor(options?: MarketplaceClientOptions) {
    this.registryUrl = options?.registryUrl ?? DEFAULT_REGISTRY_URL;
    this.vscodeVersion = options?.vscodeVersion;
    this.httpGet = options?.httpGet ?? defaultHttpGet;
    this.httpPost = options?.httpPost ?? defaultHttpPost;
    this.httpDownload = options?.httpDownload ?? defaultHttpDownload;
  }

  /**
   * Query the Open VSX VS Code gallery endpoint for all versions of an
   * extension and pick the newest stable version compatible with
   * `this.vscodeVersion` (and matching `targetPlatform` when provided).
   */
  private async findCompatibleVersion(
    id: string,
    targetPlatform?: string,
  ): Promise<string | undefined> {
    const galleryUrl = deriveGalleryQueryUrl(this.registryUrl);
    if (!galleryUrl) return undefined;

    const payload = JSON.stringify({
      filters: [{ criteria: [{ filterType: 7, value: id }] }],
      // 0x1 = IncludeVersions, 0x10 = IncludeVersionProperties
      flags: 0x1 | 0x10,
    });

    let raw: string;
    try {
      raw = await this.httpPost(galleryUrl, payload, {
        "Content-Type": "application/json",
        Accept: "application/json;api-version=3.0-preview.1",
      });
    } catch {
      return undefined;
    }

    let parsed: {
      results?: Array<{
        extensions?: Array<{
          versions?: Array<{
            version?: string;
            targetPlatform?: string;
            properties?: Array<{ key?: string; value?: string }>;
          }>;
        }>;
      }>;
    };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return undefined;
    }

    const versions = parsed.results?.[0]?.extensions?.[0]?.versions;
    if (!Array.isArray(versions) || versions.length === 0) return undefined;

    const matchesEngine = (props?: Array<{ key?: string; value?: string }>) => {
      if (!this.vscodeVersion) return true;
      const engine = props?.find(
        (p) => p.key === "Microsoft.VisualStudio.Code.Engine",
      )?.value;
      return isEngineCompatible(engine, this.vscodeVersion);
    };
    const isPreRelease = (props?: Array<{ key?: string; value?: string }>) =>
      props?.some(
        (p) =>
          p.key === "Microsoft.VisualStudio.Code.PreRelease" &&
          p.value === "true",
      ) ?? false;

    const stableCompat = versions.filter(
      (v) =>
        typeof v.version === "string" &&
        !isPreRelease(v.properties) &&
        matchesEngine(v.properties),
    );

    if (stableCompat.length === 0) return undefined;

    if (targetPlatform) {
      const exact = stableCompat.find(
        (v) => v.targetPlatform === targetPlatform,
      );
      if (exact?.version) return exact.version;
      const universal = stableCompat.find(
        (v) => !v.targetPlatform || v.targetPlatform === "universal",
      );
      if (universal?.version) return universal.version;
    }

    return stableCompat[0].version;
  }

  /**
   * Fetch extension metadata from the Open VSX Registry.
   *
   * When the latest version is a pre-release or incompatible with
   * `vscodeVersion`, falls back to the newest compatible stable version
   * via the gallery query endpoint.
   *
   * @param id - Extension ID in "namespace.name" format
   * @param targetPlatform - Optional target platform. When set and the
   *   extension has per-platform builds, the returned `downloadUrl` and
   *   `targetPlatform` fields reflect the platform-specific variant.
   * @returns Extension metadata including download URL
   */
  async getExtensionInfo(
    id: string,
    targetPlatform?: string,
  ): Promise<ExtensionMetadata> {
    const { namespace, name } = parseExtensionId(id);
    const url = `${this.registryUrl}/${namespace}/${name}`;

    const body = await this.httpGet(url);
    let data = JSON.parse(body);

    const engineRange: string | undefined =
      typeof data.engines?.vscode === "string"
        ? data.engines.vscode
        : undefined;
    const isIncompatible =
      Boolean(this.vscodeVersion) &&
      !isEngineCompatible(engineRange, this.vscodeVersion!);

    if (Boolean(data.preRelease) || isIncompatible) {
      const compatibleVersion = await this.findCompatibleVersion(
        id,
        targetPlatform,
      );
      if (compatibleVersion && compatibleVersion !== data.version) {
        try {
          const verBody = await this.httpGet(
            `${this.registryUrl}/${namespace}/${name}/${compatibleVersion}`,
          );
          data = JSON.parse(verBody);
        } catch {
          // Keep original metadata if the version-specific fetch fails.
        }
      }
    }

    const downloads: Record<string, string> | undefined =
      typeof data.downloads === "object" && data.downloads !== null
        ? data.downloads
        : undefined;

    // Pick the platform-specific download URL when available.
    let downloadUrl = data.files?.download;
    let resolvedPlatform: string | undefined = data.targetPlatform;
    if (targetPlatform && downloads && downloads[targetPlatform]) {
      downloadUrl = downloads[targetPlatform];
      resolvedPlatform = targetPlatform;
    }
    if (!downloadUrl) {
      throw new Error(`No download URL found for extension "${id}"`);
    }

    const deps = Array.isArray(data.dependencies)
      ? data.dependencies
          .filter(
            (d: unknown): d is { namespace: string; extension: string } =>
              typeof d === "object" &&
              d !== null &&
              typeof (d as { namespace?: unknown }).namespace === "string" &&
              typeof (d as { extension?: unknown }).extension === "string",
          )
          .map((d: { namespace: string; extension: string }) => `${d.namespace}.${d.extension}`)
      : [];
    const bundled = Array.isArray(data.bundledExtensions)
      ? data.bundledExtensions
          .filter(
            (d: unknown): d is { namespace: string; extension: string } =>
              typeof d === "object" &&
              d !== null &&
              typeof (d as { namespace?: unknown }).namespace === "string" &&
              typeof (d as { extension?: unknown }).extension === "string",
          )
          .map((d: { namespace: string; extension: string }) => `${d.namespace}.${d.extension}`)
      : [];

    return {
      namespace,
      name,
      version: data.version ?? "unknown",
      displayName: data.displayName,
      description: data.description,
      downloadUrl,
      extensionKind: data.extensionKind,
      targetPlatform: resolvedPlatform,
      downloads,
      publisherDisplayName:
        data.namespaceDisplayName ?? data.publishedBy?.loginName ?? namespace,
      dependencies: deps,
      bundledExtensions: bundled,
    };
  }

  /**
   * Download a VSIX file for an extension to a target directory.
   *
   * @param id - Extension ID in "namespace.name" format
   * @param targetDir - Directory to save the VSIX file
   * @param targetPlatform - Optional target platform for platform-specific VSIX
   * @returns Path to the downloaded VSIX file
   */
  async downloadVsix(
    id: string,
    targetDir: string,
    targetPlatform?: string,
  ): Promise<string> {
    const metadata = await this.getExtensionInfo(id, targetPlatform);
    return this.downloadFromMetadata(metadata, targetDir);
  }

  /**
   * Download a VSIX using pre-fetched metadata (avoids re-fetching
   * from the registry when the caller already has the metadata).
   */
  async downloadFromMetadata(
    metadata: ExtensionMetadata,
    targetDir: string,
  ): Promise<string> {
    // Registry-controlled fields form the destination filename. Validate so a
    // custom/malicious registry can't write outside targetDir via `../` in
    // namespace/name/version.
    const fieldRe = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
    if (
      !fieldRe.test(metadata.namespace) ||
      !fieldRe.test(metadata.name) ||
      !fieldRe.test(metadata.version)
    ) {
      throw new Error(
        `Refusing unsafe VSIX filename from registry metadata: ${metadata.namespace}.${metadata.name}-${metadata.version}`,
      );
    }
    const fileName = `${metadata.namespace}.${metadata.name}-${metadata.version}.vsix`;
    const destPath = path.join(targetDir, fileName);
    // Defense in depth: the validated components can't contain separators,
    // but assert the resolved path stays under targetDir anyway.
    const resolved = path.resolve(destPath);
    if (!resolved.startsWith(path.resolve(targetDir) + path.sep) && resolved !== path.resolve(targetDir)) {
      throw new Error(
        `Refusing VSIX download outside target directory: ${resolved}`,
      );
    }

    await this.httpDownload(metadata.downloadUrl, resolved);
    await this.verifyChecksum(metadata.downloadUrl, resolved);

    return resolved;
  }

  /**
   * Verify the downloaded VSIX against the registry's published SHA-256.
   *
   * VSIX bytes are extracted and executed on the host/container, so a
   * corrupted or tampered artifact is an RCE vector. When the registry
   * publishes a checksum (open-vsx.org always does), a mismatch is fatal and
   * the bad file is deleted. If no checksum can be fetched (custom/older
   * registry), verification is skipped with a warning rather than blocking the
   * install - transport is already HTTPS-only. Signature verification
   * (`files.signature` + `publicKey`) is the stronger follow-up.
   */
  private async verifyChecksum(
    downloadUrl: string,
    filePath: string,
  ): Promise<void> {
    const checksumUrl = deriveChecksumUrl(downloadUrl);
    if (!checksumUrl) return;

    let expected: string | undefined;
    try {
      expected = parseSha256(await this.httpGet(checksumUrl));
    } catch {
      // Checksum not published or unreachable - can't verify, don't block.
      return;
    }
    if (!expected) return;

    const actual = crypto
      .createHash("sha256")
      .update(fs.readFileSync(filePath))
      .digest("hex");
    if (actual !== expected) {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // best effort
      }
      throw new Error(
        `VSIX checksum mismatch for ${downloadUrl}: expected ${expected}, got ${actual}`,
      );
    }
  }
}
