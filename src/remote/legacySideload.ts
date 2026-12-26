/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Retire a legacy sideloaded artizo from the SSH host, from the UI side.
 *
 * Runs on the apex, which is the only side reliably active once this build
 * (UI-only) is installed. Reaches the host through `workspace.fs`, so no
 * ExecServer and no process.
 *
 * The remote extensions dir is found from the REH server process itself:
 * `workspace.fs` reads are served by that process, so `/proc/self/environ`
 * yields its `HOME`, and `<HOME>/<serverDataFolderName>/extensions` is the
 * dir. `serverDataFolderName` comes from the running fork's local
 * `product.json`. Falls back to `/root` and `/home/*` if `/proc` is
 * unreadable.
 *
 * Guarded by `.artizo-sideloaded` in the copy's own folder, so a deliberate
 * install on the host is never touched.
 *
 * See artizo-sideload-sunset-plan.md.
 */

import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";
import { parse, parseTree, type Node, type ParseError } from "jsonc-parser";
import { getLogger } from "../utils/logger";

const SIDELOAD_MARKER = ".artizo-sideloaded";
const RETIRED_DIR_NAME = "disabled-extensions";

/**
 * Authority for this window. Chained container authorities (`...@...`) are
 * skipped: the SSH window is the one that should retire the host copy.
 */
function remoteAuthority(): string | undefined {
  let raw: string | undefined;
  try {
    const fromEnv = (vscode.env as { remoteAuthority?: unknown }).remoteAuthority;
    if (typeof fromEnv === "string") raw = fromEnv;
  } catch {
    // remoteAuthority is gated behind the resolvers proposal; fall through.
  }
  raw ??= vscode.workspace.workspaceFolders?.[0]?.uri.authority;
  if (!raw) return undefined;
  if (raw.includes("@")) return undefined;
  return raw;
}

function remoteUri(authority: string, remotePath: string): vscode.Uri {
  return vscode.Uri.parse(`vscode-remote://${authority}${remotePath}`);
}

async function readRemote(
  authority: string,
  remotePath: string,
): Promise<Uint8Array | undefined> {
  try {
    return await vscode.workspace.fs.readFile(remoteUri(authority, remotePath));
  } catch {
    return undefined;
  }
}

/** The running fork's server data folder name, from the local product.json. */
function serverDataFolderName(): string | undefined {
  try {
    const raw = fs.readFileSync(
      path.join(vscode.env.appRoot, "product.json"),
      "utf-8",
    );
    const parsed = JSON.parse(raw) as { serverDataFolderName?: unknown };
    return typeof parsed.serverDataFolderName === "string"
      ? parsed.serverDataFolderName
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extensions dir derived from the REH server's own environment. The file
 * service that answers `workspace.fs` runs in that process, so
 * `/proc/self/environ` is its environment.
 */
async function extensionsDirFromProc(
  authority: string,
): Promise<string | undefined> {
  const bytes = await readRemote(authority, "/proc/self/environ");
  if (!bytes) return undefined;
  const env: Record<string, string> = {};
  for (const pair of new TextDecoder("utf-8").decode(bytes).split("\0")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  const folder = serverDataFolderName();
  const home = env["HOME"]?.replace(/\/+$/, "");
  if (!home || !folder) return undefined;
  return `${home}/${folder}/extensions`;
}

/** Extensions dir candidates: /proc first, then /root and /home. */
async function extensionsDirCandidates(authority: string): Promise<string[]> {
  const fromProc = await extensionsDirFromProc(authority);
  if (fromProc) return [fromProc];

  const folder = serverDataFolderName();
  if (!folder) return [];

  const homes = new Set<string>(["/root"]);
  try {
    const entries = await vscode.workspace.fs.readDirectory(
      remoteUri(authority, "/home"),
    );
    for (const [name, type] of entries) {
      if (type === vscode.FileType.Directory) homes.add(`/home/${name}`);
    }
  } catch {
    // No /home; /root only.
  }
  return [...homes].map((home) => `${home}/${folder}/extensions`);
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

/** Retire every sideloaded copy found for this window's authority. */
export async function retireLegacySideload(
  context: vscode.ExtensionContext,
): Promise<void> {
  const authority = remoteAuthority();
  if (!authority) return;
  const log = getLogger();
  for (const dir of await extensionsDirCandidates(authority)) {
    await retireInDir(remoteUri(authority, dir), context.extension.id, log);
  }
}

async function retireInDir(
  extDir: vscode.Uri,
  extId: string,
  log: ReturnType<typeof getLogger>,
): Promise<void> {
  let entries: [string, vscode.FileType][];
  try {
    entries = await vscode.workspace.fs.readDirectory(extDir);
  } catch {
    return;
  }

  const prefix = `${extId.toLowerCase()}-`;
  for (const [name, type] of entries) {
    if (type !== vscode.FileType.Directory) continue;
    if (!name.toLowerCase().startsWith(prefix)) continue;
    // Per-folder isolation: one failure must not skip the rest.
    try {
      const folder = vscode.Uri.joinPath(extDir, name);
      if (!(await exists(vscode.Uri.joinPath(folder, SIDELOAD_MARKER)))) continue;

      log.info(`[legacy-sideload] retiring ${name} in ${extDir.path}`);
      await dropIndexEntries(extDir, name, extId, log);
      await moveAside(extDir, folder, name, log);
    } catch (err) {
      log.warn(
        `[legacy-sideload] could not retire ${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/** Remove this folder's entries from `<extDir>/extensions.json`. */
async function dropIndexEntries(
  extDir: vscode.Uri,
  folderName: string,
  extId: string,
  log: ReturnType<typeof getLogger>,
): Promise<void> {
  const indexUri = vscode.Uri.joinPath(extDir, "extensions.json");
  let text: string;
  try {
    text = new TextDecoder("utf-8").decode(
      await vscode.workspace.fs.readFile(indexUri),
    );
  } catch {
    return;
  }

  const ranges = entryRanges(text, folderName, extId);
  if (ranges.length === 0) return;

  // Splice from the end so earlier offsets stay valid. Deletion only: every
  // other byte is written back unchanged.
  const out = applyRanges(text, ranges);
  // Sanity: never write something with parse errors or non-array output.
  const errors: ParseError[] = [];
  const reparsed = parse(out, errors);
  if (!Array.isArray(reparsed) || errors.length > 0) {
    log.warn("[legacy-sideload] reparsed index is invalid; skipping write");
    return;
  }
  await vscode.workspace.fs.writeFile(indexUri, new TextEncoder().encode(out));
  log.info(`[legacy-sideload] removed ${ranges.length} index entries`);
}

/** Apply ranges to `text`, normalizing an emptied array to `[]`. */
export function applyRanges(
  text: string,
  ranges: Array<[number, number]>,
): string {
  let out = text;
  for (let i = ranges.length - 1; i >= 0; i--) {
    out = out.slice(0, ranges[i][0]) + out.slice(ranges[i][1]);
  }
  // Removing the last element leaves the separator whitespace behind; the
  // server writes `[]`, and so should we.
  const parsed = parse(out);
  if (Array.isArray(parsed) && parsed.length === 0) {
    out = text.endsWith("\n") ? "[]\n" : "[]";
  }
  return out;
}

/** Character ranges of array elements matching `folderName`. */
export function entryRanges(
  text: string,
  folderName: string,
  _extId?: string,
): Array<[number, number]> {
  const root = parseTree(text);
  if (!root || root.type !== "array") return [];
  const children = root.children ?? [];
  const matched: number[] = [];

  for (let i = 0; i < children.length; i++) {
    const element = children[i];
    if (element.type !== "object") continue;
    if (!elementMatches(text, element, folderName)) continue;
    matched.push(i);
  }
  if (matched.length === 0) return [];
  if (matched.length === children.length) {
    const last = children[children.length - 1];
    return [[children[0].offset, last.offset + last.length]];
  }

  // Group contiguous matched indices into non-overlapping removal runs so
  // adjacent matches (including the last element) never splice the closing `]`.
  const ranges: Array<[number, number]> = [];
  let runStart = matched[0];
  let runEnd = matched[0];
  const flushRun = () => {
    if (runEnd < children.length - 1) {
      // Survivor follows: delete from runStart up to the start of the next survivor.
      ranges.push([children[runStart].offset, children[runEnd + 1].offset]);
    } else {
      // Trailing run with a survivor before runStart: delete from end of previous
      // survivor (eating its trailing comma) through the end of the last element.
      const prev = children[runStart - 1];
      const last = children[runEnd];
      ranges.push([prev.offset + prev.length, last.offset + last.length]);
    }
  };
  for (let k = 1; k < matched.length; k++) {
    if (matched[k] === runEnd + 1) {
      runEnd = matched[k];
    } else {
      flushRun();
      runStart = matched[k];
      runEnd = matched[k];
    }
  }
  flushRun();
  return ranges;
}

function elementMatches(
  text: string,
  element: Node,
  folderName: string,
): boolean {
  // Match by relativeLocation only so a deliberate non-sideloaded install of
  // the same extension id (lacking the sideload marker) is never stripped.
  return stringProperty(text, element, "relativeLocation") === folderName;
}

function objectProperty(
  text: string,
  node: Node,
  name: string,
): Node | undefined {
  for (const prop of node.children ?? []) {
    const key = prop.children?.[0];
    if (!key) continue;
    if (unquote(text.slice(key.offset, key.offset + key.length)) !== name) {
      continue;
    }
    return prop.children?.[1];
  }
  return undefined;
}

function stringProperty(
  text: string,
  node: Node,
  name: string,
): string | undefined {
  const value = objectProperty(text, node, name);
  if (!value || value.type !== "string") return undefined;
  return unquote(text.slice(value.offset, value.offset + value.length));
}

function unquote(raw: string): string {
  return raw.replace(/^"|"$/g, "");
}

/** Move the folder beside the extensions dir; best effort. */
async function moveAside(
  extDir: vscode.Uri,
  folder: vscode.Uri,
  name: string,
  log: ReturnType<typeof getLogger>,
): Promise<void> {
  const retiredDir = vscode.Uri.joinPath(extDir, "..", RETIRED_DIR_NAME);
  const target = vscode.Uri.joinPath(retiredDir, name);
  try {
    await vscode.workspace.fs.createDirectory(retiredDir);
    await vscode.workspace.fs.rename(folder, target, { overwrite: true });
    log.info(`[legacy-sideload] moved ${name} to ${RETIRED_DIR_NAME}`);
  } catch (err) {
    log.warn(
      `[legacy-sideload] could not move ${name}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
