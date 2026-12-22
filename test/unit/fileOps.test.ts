/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Guards the artizo file-ops layer for the vendored CLI.
 *
 * Feature staging and the lockfile use paths on the CLI host's tmpdir. Upstream
 * runs those through `spec-utils/pfs` (local `node:fs`), which writes to the
 * apex when the CLI is pointed at a remote host. `spec-utils/fileOps.ts` routes
 * the same operations through the host when one is provided.
 */

import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Non-analyzable on purpose: tsc must not follow this into the vendor tree.
const vendorRoot = "../../vendor/devcontainers-cli/src";

interface FileOpsModule {
  fileOps: (host?: unknown) => Ops;
  hostIo: () => Ops;
  hostHomedir: () => Promise<string>;
}

interface Ops {
  path: typeof path.posix;
  tmpdir(): Promise<string>;
  mkdirp(dir: string): Promise<void>;
  readFile(p: string): Promise<Buffer>;
  writeFile(p: string, content: Buffer): Promise<void>;
  isFile(p: string): Promise<boolean>;
  stat(p: string): Promise<{ isFile: boolean; mtimeMs: number }>;
  rename(from: string, to: string): Promise<void>;
  cpDirectory(srcDir: string, destDir: string): Promise<void>;
  extractTarball(
    buffer: Buffer,
    destDir: string,
    filter?: (entryPath: string, kind: "file" | "directory" | "other") => boolean,
  ): Promise<string[]>;
}

async function load(): Promise<FileOpsModule> {
  return (await import(`${vendorRoot}/spec-utils/fileOps`)) as FileOpsModule;
}

async function loadCliHost(): Promise<{
  runWithCLIHost: <T>(host: unknown, fn: () => T) => T;
}> {
  return (await import(`${vendorRoot}/spec-common/cliHost`)) as never;
}

/** Minimal ustar entry header. */
function tarHeader(name: string, size: number, typeflag: "0" | "5"): Buffer {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100);
  b.write("0000644\0", 100);
  b.write("0000000\0", 108);
  b.write("0000000\0", 116);
  b.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  b.write("00000000000\0", 136);
  b.write("        ", 148);
  b.write(typeflag, 156);
  b.write("ustar\0", 257);
  b.write("00", 263);
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return b;
}

/** Build a tar with the given files. Sizes are small enough for one block. */
function buildTar(entries: { name: string; content?: string }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content ?? "");
    blocks.push(tarHeader(entry.name, content.length, "0"));
    if (content.length) {
      const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512);
      content.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

interface FakeHost {
  files: Map<string, Buffer>;
  dirs: Set<string>;
  host: Record<string, unknown>;
}

function makeHost(): FakeHost {
  const files = new Map<string, Buffer>();
  const dirs = new Set<string>(["/"]);
  const host: Record<string, unknown> = {
    platform: "linux",
    path: path.posix,
    tmpdir: async () => "/tmp",
    isFile: async (p: string) => files.has(p),
    stat: async (p: string) => {
      if (!files.has(p)) {
        const err = new Error(`ENOENT: ${p}`) as Error & { code?: string };
        err.code = "ENOENT";
        throw err;
      }
      return { isFile: true, mtimeMs: 0 };
    },
    rename: async (from: string, to: string) => {
      const file = files.get(from);
      if (!file) throw new Error(`ENOENT: ${from}`);
      files.set(to, file);
      files.delete(from);
    },
    readFile: async (p: string) => {
      const file = files.get(p);
      if (!file) throw new Error(`ENOENT: ${p}`);
      return file;
    },
    writeFile: async (p: string, content: Buffer) => {
      files.set(p, Buffer.from(content));
    },
    mkdirp: async (p: string) => {
      dirs.add(p);
    },
    readDir: async (p: string) => {
      const prefix = p.endsWith("/") ? p : `${p}/`;
      const names = new Set<string>();
      for (const key of [...files.keys(), ...dirs]) {
        if (key.startsWith(prefix) && key !== p) {
          names.add(key.substring(prefix.length).split("/")[0]);
        }
      }
      return [...names].filter(Boolean);
    },
    toCommonURI: async () => undefined,
  };
  return { files, dirs, host };
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "artizo-fileops-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("fileOps", () => {
  it("extracts a tarball on the local filesystem", async () => {
    const { fileOps } = await load();
    const ops = fileOps();
    const dest = makeTempDir();
    const tar = buildTar([{ name: "./package/hello.txt", content: "hi" }]);

    await ops.mkdirp(dest);
    const files = await ops.extractTarball(tar, dest);

    expect(files).toEqual(["./package/hello.txt"]);
    expect(fs.readFileSync(path.join(dest, "package", "hello.txt"), "utf-8")).toBe("hi");
  });

  it("extracts a tarball through a host instead of the apex", async () => {
    const { fileOps } = await load();
    const fake = makeHost();
    const ops = fileOps(fake.host);
    const tar = buildTar([{ name: "./package/hello.txt", content: "hi" }]);

    const files = await ops.extractTarball(tar, "/tmp/stage/feature");

    expect(files).toEqual(["./package/hello.txt"]);
    expect(fake.files.get("/tmp/stage/feature/package/hello.txt")?.toString()).toBe("hi");
    // Nothing was created outside the host's own state.
    expect(fake.dirs.has("/tmp/stage/feature/package")).toBe(true);
  });

  it("applies the extraction filter on both paths", async () => {
    const { fileOps } = await load();
    const fake = makeHost();
    const ops = fileOps(fake.host);
    const tar = buildTar([
      { name: "./keep.txt", content: "keep" },
      { name: "./drop.txt", content: "drop" },
    ]);

    const files = await ops.extractTarball(tar, "/tmp/stage", (entryPath) =>
      entryPath === "./keep.txt",
    );

    expect(files).toEqual(["./keep.txt"]);
    expect(fake.files.has("/tmp/stage/keep.txt")).toBe(true);
    expect(fake.files.has("/tmp/stage/drop.txt")).toBe(false);
  });

  it("copies a directory tree through a host", async () => {
    const { fileOps } = await load();
    const fake = makeHost();
    fake.files.set("/src/a.txt", Buffer.from("a"));
    fake.dirs.add("/src/sub");
    fake.files.set("/src/sub/b.txt", Buffer.from("b"));
    const ops = fileOps(fake.host);

    await ops.cpDirectory("/src", "/dst");

    expect(fake.files.get("/dst/a.txt")?.toString()).toBe("a");
    expect(fake.files.get("/dst/sub/b.txt")?.toString()).toBe("b");
  });

  it("uses the host path module and tmpdir", async () => {
    const { fileOps } = await load();
    const fake = makeHost();
    const ops = fileOps(fake.host);

    expect(ops.path.join("a", "b")).toBe("a/b");
    expect(await ops.tmpdir()).toBe("/tmp");
  });

  it("hostIo follows the injected host", async () => {
    const { hostIo } = await load();
    const { runWithCLIHost } = await loadCliHost();
    const fake = makeHost();
    fake.files.set("/x.txt", Buffer.from("hi"));

    const text = await runWithCLIHost(fake.host, async () =>
      (await hostIo().readFile("/x.txt")).toString(),
    );
    expect(text).toBe("hi");
  });

  it("hostIo falls back to the local filesystem outside the seam", async () => {
    const { hostIo } = await load();
    const dir = makeTempDir();
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "local");

    const io = hostIo();
    expect((await io.readFile(file)).toString()).toBe("local");
    expect((await io.stat(file)).isFile).toBe(true);
  });
});