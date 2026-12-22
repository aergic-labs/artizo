/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import {
  parseExtensionId,
  parseSha256,
  deriveChecksumUrl,
  deriveGalleryQueryUrl,
  isEngineCompatible,
  MarketplaceClient,
  type ExtensionMetadata,
} from "../../src/extensions/marketplaceClient";

describe("parseExtensionId", () => {
  it("parses a valid namespace.name", () => {
    const result = parseExtensionId("ms-python.python");
    expect(result).toEqual({ namespace: "ms-python", name: "python" });
  });

  it("parses with multiple dots in name", () => {
    const result = parseExtensionId("eamodio.gitlens");
    expect(result).toEqual({ namespace: "eamodio", name: "gitlens" });
  });

  it("throws on missing dot", () => {
    expect(() => parseExtensionId("no-dot")).toThrow(
      "Invalid extension ID format",
    );
  });

  it("throws on trailing dot", () => {
    expect(() => parseExtensionId("namespace.")).toThrow(
      "Invalid extension ID format",
    );
  });

  it("throws on leading dot", () => {
    expect(() => parseExtensionId(".name")).toThrow(
      "Invalid extension ID format",
    );
  });
});

describe("MarketplaceClient", () => {
  const mockHttpGet = vi.fn();
  const mockHttpDownload = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
  });

  function createClient(overrides?: {
    httpGet?: any;
    httpPost?: any;
    httpDownload?: any;
    registryUrl?: string;
    vscodeVersion?: string;
  }) {
    return new MarketplaceClient({
      httpGet: overrides?.httpGet ?? mockHttpGet,
      httpPost: overrides?.httpPost,
      httpDownload: overrides?.httpDownload ?? mockHttpDownload,
      registryUrl: overrides?.registryUrl,
      vscodeVersion: overrides?.vscodeVersion,
    });
  }

  describe("getExtensionInfo", () => {
    it("fetches and parses extension metadata", async () => {
      mockHttpGet.mockResolvedValue(
        JSON.stringify({
          version: "2024.1.0",
          displayName: "Python",
          description: "Python language support",
          files: { download: "https://example.com/python.vsix" },
        }),
      );

      const client = createClient();
      const info = await client.getExtensionInfo("ms-python.python");

      expect(info).toEqual({
        namespace: "ms-python",
        name: "python",
        version: "2024.1.0",
        displayName: "Python",
        description: "Python language support",
        downloadUrl: "https://example.com/python.vsix",
        extensionKind: undefined,
        targetPlatform: undefined,
        downloads: undefined,
        publisherDisplayName: "ms-python",
        dependencies: [],
        bundledExtensions: [],
      });
      expect(mockHttpGet).toHaveBeenCalledWith(
        "https://open-vsx.org/api/ms-python/python",
      );
    });

    it("throws when no download URL in response", async () => {
      mockHttpGet.mockResolvedValue(
        JSON.stringify({ version: "1.0.0", files: {} }),
      );

      const client = createClient();
      await expect(client.getExtensionInfo("foo.bar")).rejects.toThrow(
        "No download URL found",
      );
    });

    it("handles missing optional fields", async () => {
      mockHttpGet.mockResolvedValue(
        JSON.stringify({
          files: { download: "https://example.com/ext.vsix" },
        }),
      );

      const client = createClient();
      const info = await client.getExtensionInfo("test.extension");

      expect(info.version).toBe("unknown");
      expect(info.displayName).toBeUndefined();
      expect(info.downloadUrl).toBe("https://example.com/ext.vsix");
      expect(info.dependencies).toEqual([]);
      expect(info.bundledExtensions).toEqual([]);
    });

    it("uses custom registry URL", async () => {
      mockHttpGet.mockResolvedValue(
        JSON.stringify({
          files: { download: "https://example.com/foo.vsix" },
        }),
      );

      const client = createClient({
        registryUrl: "https://custom.registry/api",
      });
      await client.getExtensionInfo("a.b");

      expect(mockHttpGet).toHaveBeenCalledWith(
        "https://custom.registry/api/a/b",
      );
    });

    it("returns downloads map when present", async () => {
      mockHttpGet.mockResolvedValue(
        JSON.stringify({
          version: "1.0.0",
          files: { download: "https://example.com/default.vsix" },
          downloads: {
            "linux-x64": "https://example.com/linux-x64.vsix",
            "linux-arm64": "https://example.com/linux-arm64.vsix",
            universal: "https://example.com/default.vsix",
          },
        }),
      );

      const client = createClient();
      const info = await client.getExtensionInfo("ns.ext");

      expect(info.downloads).toEqual({
        "linux-x64": "https://example.com/linux-x64.vsix",
        "linux-arm64": "https://example.com/linux-arm64.vsix",
        universal: "https://example.com/default.vsix",
      });
      // Default downloadUrl when no targetPlatform specified
      expect(info.downloadUrl).toBe("https://example.com/default.vsix");
      expect(info.targetPlatform).toBeUndefined();
    });

    it("picks platform-specific download URL when targetPlatform is set", async () => {
      mockHttpGet.mockResolvedValue(
        JSON.stringify({
          version: "1.0.0",
          files: { download: "https://example.com/default.vsix" },
          targetPlatform: "universal",
          downloads: {
            "linux-x64": "https://example.com/linux-x64.vsix",
            "linux-arm64": "https://example.com/linux-arm64.vsix",
            universal: "https://example.com/default.vsix",
          },
        }),
      );

      const client = createClient();
      const info = await client.getExtensionInfo("ns.ext", "linux-arm64");

      expect(info.downloadUrl).toBe("https://example.com/linux-arm64.vsix");
      expect(info.targetPlatform).toBe("linux-arm64");
    });

    it("falls back to default when platform-specific URL is missing", async () => {
      mockHttpGet.mockResolvedValue(
        JSON.stringify({
          version: "1.0.0",
          files: { download: "https://example.com/default.vsix" },
          targetPlatform: "universal",
          downloads: {
            "linux-x64": "https://example.com/linux-x64.vsix",
            universal: "https://example.com/default.vsix",
          },
        }),
      );

      const client = createClient();
      const info = await client.getExtensionInfo("ns.ext", "win32-x64");

      // win32-x64 not in downloads, falls back to default
      expect(info.downloadUrl).toBe("https://example.com/default.vsix");
    });
  });

  describe("downloadVsix", () => {
    it("downloads VSIX and returns path", async () => {
      mockHttpGet.mockResolvedValue(
        JSON.stringify({
          version: "1.2.3",
          files: { download: "https://cdn.example.com/ns.name-1.2.3.vsix" },
        }),
      );
      mockHttpDownload.mockResolvedValue(undefined);

      const client = createClient();
      const result = await client.downloadVsix("ns.name", "/tmp/ext");

      expect(result).toContain("ns.name-1.2.3.vsix");
      expect(mockHttpDownload).toHaveBeenCalledWith(
        "https://cdn.example.com/ns.name-1.2.3.vsix",
        expect.stringContaining("ns.name-1.2.3.vsix"),
      );
    });

    it("downloads platform-specific VSIX when targetPlatform is set", async () => {
      mockHttpGet.mockResolvedValue(
        JSON.stringify({
          version: "1.0.0",
          files: { download: "https://cdn.example.com/default.vsix" },
          downloads: {
            "linux-x64": "https://cdn.example.com/linux-x64.vsix",
            universal: "https://cdn.example.com/default.vsix",
          },
        }),
      );
      mockHttpDownload.mockResolvedValue(undefined);

      const client = createClient();
      const result = await client.downloadVsix(
        "ns.ext",
        "/tmp/ext",
        "linux-x64",
      );

      expect(mockHttpDownload).toHaveBeenCalledWith(
        "https://cdn.example.com/linux-x64.vsix",
        expect.stringContaining("ns.ext-1.0.0.vsix"),
      );
    });
  });

  describe("deriveChecksumUrl", () => {
    it("maps a .vsix URL to its .sha256 sibling", () => {
      expect(
        deriveChecksumUrl("https://open-vsx.org/api/ns/ext/1.0.0/file/ns.ext-1.0.0.vsix"),
      ).toBe("https://open-vsx.org/api/ns/ext/1.0.0/file/ns.ext-1.0.0.sha256");
    });

    it("returns undefined for non-vsix URLs", () => {
      expect(deriveChecksumUrl("https://example.com/thing.tar.gz")).toBeUndefined();
    });
  });

  describe("parseSha256", () => {
    const hex = "a".repeat(64);
    it("accepts a bare hex digest", () => {
      expect(parseSha256(hex)).toBe(hex);
    });
    it("accepts sha256sum format (hex + filename)", () => {
      expect(parseSha256(`${hex}  ext.vsix\n`)).toBe(hex);
    });
    it("lowercases the digest", () => {
      expect(parseSha256("A".repeat(64))).toBe(hex);
    });
    it("rejects non-hex / wrong-length content", () => {
      expect(parseSha256("not-a-hash")).toBeUndefined();
      expect(parseSha256("abc123")).toBeUndefined();
      expect(parseSha256("{}")).toBeUndefined();
    });
  });

  describe("downloadFromMetadata checksum verification", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "artizo-vsix-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const metadata: ExtensionMetadata = {
      namespace: "ns",
      name: "ext",
      version: "1.0.0",
      downloadUrl: "https://cdn.example.com/ns.ext-1.0.0.vsix",
      dependencies: [],
      bundledExtensions: [],
    };

    it("passes when the downloaded file matches the published checksum", async () => {
      const bytes = Buffer.from("fake vsix bytes");
      const digest = crypto.createHash("sha256").update(bytes).digest("hex");
      const httpDownload = vi.fn(async (_url: string, dest: string) => {
        fs.writeFileSync(dest, bytes);
      });
      const httpGet = vi.fn().mockResolvedValue(digest);

      const client = createClient({ httpGet, httpDownload });
      const result = await client.downloadFromMetadata(metadata, tmpDir);

      expect(httpGet).toHaveBeenCalledWith(
        "https://cdn.example.com/ns.ext-1.0.0.sha256",
      );
      expect(fs.existsSync(result)).toBe(true);
    });

    it("rejects and deletes the file on checksum mismatch", async () => {
      const bytes = Buffer.from("tampered bytes");
      const httpDownload = vi.fn(async (_url: string, dest: string) => {
        fs.writeFileSync(dest, bytes);
      });
      const httpGet = vi.fn().mockResolvedValue("b".repeat(64));

      const client = createClient({ httpGet, httpDownload });
      const destPath = path.join(tmpDir, "ns.ext-1.0.0.vsix");

      await expect(
        client.downloadFromMetadata(metadata, tmpDir),
      ).rejects.toThrow("checksum mismatch");
      // The bad artifact must not be left on disk.
      expect(fs.existsSync(destPath)).toBe(false);
    });

    it("skips verification when no checksum is published (fetch fails)", async () => {
      const bytes = Buffer.from("unverified bytes");
      const httpDownload = vi.fn(async (_url: string, dest: string) => {
        fs.writeFileSync(dest, bytes);
      });
      const httpGet = vi.fn().mockRejectedValue(new Error("HTTP 404"));

      const client = createClient({ httpGet, httpDownload });
      const result = await client.downloadFromMetadata(metadata, tmpDir);

      expect(fs.existsSync(result)).toBe(true);
    });
  });

  describe("engine compatibility & pre-release filtering (#28)", () => {
    it("isEngineCompatible handles caret, tilde, comparators, wildcards, and OR/AND", () => {
      expect(isEngineCompatible("^1.93.0", "1.100.2")).toBe(true);
      expect(isEngineCompatible("^1.144.0", "1.100.2")).toBe(false);
      expect(isEngineCompatible("^1.93.0", "2.0.0")).toBe(false);
      expect(isEngineCompatible("~1.93.0", "1.93.5")).toBe(true);
      expect(isEngineCompatible("~1.93.0", "1.94.0")).toBe(false);
      expect(isEngineCompatible(">=1.80.0 <1.110.0", "1.100.0")).toBe(true);
      expect(isEngineCompatible(">=1.80.0 <1.100.0", "1.100.0")).toBe(false);
      expect(isEngineCompatible("^1.144.0 || ^1.93.0", "1.100.2-insider")).toBe(
        true,
      );
      expect(isEngineCompatible("*", "1.80.0")).toBe(true);
      expect(isEngineCompatible("1.x", "1.100.2")).toBe(true);
      expect(isEngineCompatible(undefined, "1.100.2")).toBe(true);
    });

    it("deriveGalleryQueryUrl maps Open VSX /api to gallery extensionquery", () => {
      expect(deriveGalleryQueryUrl("https://open-vsx.org/api")).toBe(
        "https://open-vsx.org/vscode/gallery/extensionquery",
      );
      expect(deriveGalleryQueryUrl("https://custom.example.com/v1")).toBe(
        undefined,
      );
    });

    it("falls back to newest compatible stable version when latest is pre-release or incompatible", async () => {
      const httpGet = vi.fn(async (url: string) => {
        if (url === "https://open-vsx.org/api/rust-lang/rust-analyzer") {
          return JSON.stringify({
            version: "0.4.3163",
            preRelease: true,
            engines: { vscode: "^1.144.0" },
            files: { download: "https://example.com/0.4.3163.vsix" },
          });
        }
        if (
          url === "https://open-vsx.org/api/rust-lang/rust-analyzer/0.3.3113"
        ) {
          return JSON.stringify({
            version: "0.3.3113",
            preRelease: false,
            engines: { vscode: "^1.93.0" },
            downloads: {
              "linux-x64": "https://example.com/0.3.3113-linux-x64.vsix",
              universal: "https://example.com/0.3.3113.vsix",
            },
            files: { download: "https://example.com/0.3.3113.vsix" },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const httpPost = vi.fn().mockResolvedValue(
        JSON.stringify({
          results: [
            {
              extensions: [
                {
                  versions: [
                    {
                      version: "0.4.3163",
                      targetPlatform: "linux-x64",
                      properties: [
                        {
                          key: "Microsoft.VisualStudio.Code.PreRelease",
                          value: "true",
                        },
                        {
                          key: "Microsoft.VisualStudio.Code.Engine",
                          value: "^1.144.0",
                        },
                      ],
                    },
                    {
                      version: "0.3.3162",
                      targetPlatform: "linux-x64",
                      properties: [
                        {
                          key: "Microsoft.VisualStudio.Code.Engine",
                          value: "^1.144.0",
                        },
                      ],
                    },
                    {
                      version: "0.3.3113",
                      targetPlatform: "linux-x64",
                      properties: [
                        {
                          key: "Microsoft.VisualStudio.Code.Engine",
                          value: "^1.93.0",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      );

      const client = createClient({
        httpGet,
        httpPost,
        vscodeVersion: "1.100.2",
      });
      const info = await client.getExtensionInfo(
        "rust-lang.rust-analyzer",
        "linux-x64",
      );

      expect(info.version).toBe("0.3.3113");
      expect(info.targetPlatform).toBe("linux-x64");
      expect(info.downloadUrl).toBe(
        "https://example.com/0.3.3113-linux-x64.vsix",
      );
      expect(httpPost).toHaveBeenCalledTimes(1);
    });

    it("does not query gallery when latest version is already stable and compatible", async () => {
      const httpGet = vi.fn().mockResolvedValue(
        JSON.stringify({
          version: "1.2.0",
          preRelease: false,
          engines: { vscode: "^1.85.0" },
          files: { download: "https://example.com/1.2.0.vsix" },
        }),
      );
      const httpPost = vi.fn();

      const client = createClient({
        httpGet,
        httpPost,
        vscodeVersion: "1.100.2",
      });
      const info = await client.getExtensionInfo("pub.ext");

      expect(info.version).toBe("1.2.0");
      expect(httpPost).not.toHaveBeenCalled();
    });
  });
});
