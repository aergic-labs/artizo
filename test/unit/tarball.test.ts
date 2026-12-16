/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect } from "vitest";
import { gzipSync } from "node:zlib";
import {
  checkTarEntryName,
  validateServerTarball,
} from "../../src/remote/tarball";

interface Entry {
  name: string;
  type?: string;
  content?: string;
  prefix?: string;
}

function header(name: string, size: number, type: string, prefix = ""): Buffer {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100);
  b.write("0000644\0", 100);
  b.write("0000000\0", 108);
  b.write("0000000\0", 116);
  b.write(size.toString(8).padStart(11, "0") + "\0", 124);
  b.write("00000000000\0", 136);
  b.fill(0x20, 148, 156);
  b.write(type, 156);
  b.write("ustar\0", 257);
  b.write("00", 263);
  if (prefix) b.write(prefix, 345, 155);
  return b;
}

function makeTarGz(entries: Entry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.content ?? "", "utf-8");
    blocks.push(header(e.name, data.length, e.type ?? "0", e.prefix ?? ""));
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

/** Build a PAX record with the length prefix tar uses. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = body.length + 1;
  while (String(len).length + body.length !== len) {
    len = String(len).length + body.length;
  }
  return `${len}${body}`;
}

describe("validateServerTarball", () => {
  const good = [
    { name: "artizo-reh-linux-x64/", type: "5" },
    { name: "artizo-reh-linux-x64/out/", type: "5" },
    {
      name: "artizo-reh-linux-x64/out/server-main.js",
      content: "console.log('srv')",
    },
    { name: "artizo-reh-linux-x64/node", content: "binary" },
  ];

  it("accepts a plain server tarball", () => {
    expect(() => validateServerTarball(makeTarGz(good))).not.toThrow();
  });

  it("accepts a ./ rooted tarball", () => {
    const gz = makeTarGz([
      { name: "./", type: "5" },
      { name: "./node", content: "binary" },
      { name: "./out/server-main.js", content: "srv" },
    ]);
    expect(() => validateServerTarball(gz)).not.toThrow();
  });

  it("rejects a symlink entry", () => {
    const gz = makeTarGz([
      ...good,
      { name: "artizo-reh-linux-x64/link", type: "2" },
    ]);
    expect(() => validateServerTarball(gz)).toThrow(/is a link/);
  });

  it("rejects a hardlink entry", () => {
    const gz = makeTarGz([
      ...good,
      { name: "artizo-reh-linux-x64/hard", type: "1" },
    ]);
    expect(() => validateServerTarball(gz)).toThrow(/is a link/);
  });

  it("rejects a name that climbs out after the strip", () => {
    const gz = makeTarGz([
      { name: "top/../../escape.txt", content: "pwn" },
    ]);
    expect(() => validateServerTarball(gz)).toThrow(/escapes/);
  });

  it("rejects an absolute entry name", () => {
    const gz = makeTarGz([{ name: "/etc/evil", content: "pwn" }]);
    expect(() => validateServerTarball(gz)).toThrow(/absolute/);
  });

  it("rejects a GNU long name that climbs out", () => {
    const gz = makeTarGz([
      {
        name: "././@LongLink",
        type: "L",
        content: "top/../../escape.txt\0",
      },
      { name: "truncated", content: "pwn" },
    ]);
    expect(() => validateServerTarball(gz)).toThrow(/escapes/);
  });

  it("rejects a PAX path override that climbs out", () => {
    const gz = makeTarGz([
      {
        name: "PaxHeader/x",
        type: "x",
        content: paxRecord("path", "top/../../escape.txt"),
      },
      { name: "ignored", content: "pwn" },
    ]);
    expect(() => validateServerTarball(gz)).toThrow(/escapes/);
  });

  it("rejects data that is not gzip", () => {
    expect(() => validateServerTarball(Buffer.from("not gzip"))).toThrow(
      /not valid gzip/,
    );
  });
});

describe("checkTarEntryName", () => {
  it("accepts nested names and drops one component", () => {
    expect(() => checkTarEntryName("top/out/file.js")).not.toThrow();
    expect(() => checkTarEntryName("./out/file.js")).not.toThrow();
  });

  it("rejects .. in a stripped component", () => {
    expect(() => checkTarEntryName("top/../file")).toThrow(/escapes/);
  });
});
