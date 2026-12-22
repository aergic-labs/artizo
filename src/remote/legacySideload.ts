/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Retire a legacy sideloaded artizo from the SSH host, from the UI side.
 *
 * Runs on the apex, which is the only side that is reliably active once this
 * build (UI-only) is installed: the sideloaded copy is then never started.
 * Reaches the host through `workspace.fs`, so no ExecServer and no process.
 *
 * Guarded by `.artizo-sideloaded` in the copy's own folder, so a deliberate
 * install on the host is never touched.
 *
 * The extensions directory comes from `globalState`, cached there by the
 * sideload that installed the copy.
 *
 * See artizo-sideload-sunset-plan.md.
 */

import * as vscode from "vscode";
import { parse, parseTree, type Node } from "jsonc-parser";
import { getLogger } from "../utils/logger";

const CACHE_PREFIX = "artizo.legacySideload.extDir.";
const SIDELOAD_MARKER = ".artizo-sideloaded";
const RETIRED_DIR_NAME = "disabled-extensions";

/** Authority for this window, with a chained authority's parent extracted. */
function sshAuthority(): string | undefined {
  const fromEnv = (vscode.env as { remoteAuthority?: unknown }).remoteAuthority;
  const raw =
    typeof fromEnv === "string"
      ? fromEnv
      : vscode.workspace.workspaceFolders?.[0]?.uri.authority;
  if (!raw) return undefined;
  const parent = raw.split("@").pop() ?? "";
  return parent.startsWith("ssh-remote") ? parent : undefined;
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

/** Retire every cached sideloaded copy for this window's authority. */
export async function retireLegacySideload(
  context: vscode.ExtensionContext,
): Promise<void> {
  const authority = sshAuthority();
  if (!authority) return;
  const cached = context.globalState.get<string>(CACHE_PREFIX + authority);
  if (!cached) return;

  const log = getLogger();
  const extDir = vscode.Uri.parse(cached);
  let entries: [string, vscode.FileType][];
  try {
    entries = await vscode.workspace.fs.readDirectory(extDir);
  } catch {
    return;
  }

  const prefix = `${context.extension.id.toLowerCase()}-`;
  for (const [name, type] of entries) {
    if (type !== vscode.FileType.Directory) continue;
    if (!name.toLowerCase().startsWith(prefix)) continue;
    // Per-folder isolation: one failure must not skip the rest.
    try {
      const folder = vscode.Uri.joinPath(extDir, name);
      if (!(await exists(vscode.Uri.joinPath(folder, SIDELOAD_MARKER)))) continue;

      log.info(`[legacy-sideload] retiring ${name} on ${authority}`);
      await dropIndexEntries(extDir, name, context.extension.id, log);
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
  // Sanity: never write something that no longer parses.
  if (parse(out) === undefined) {
    log.warn("[legacy-sideload] parsed index is empty; skipping write");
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

/** Character ranges of array elements matching `folderName` / `extId`. */
export function entryRanges(
  text: string,
  folderName: string,
  extId: string,
): Array<[number, number]> {
  const root = parseTree(text);
  if (!root || root.type !== "array") return [];
  const children = root.children ?? [];
  const ranges: Array<[number, number]> = [];

  for (let i = 0; i < children.length; i++) {
    const element = children[i];
    if (element.type !== "object") continue;
    if (!elementMatches(text, element, folderName, extId)) continue;
    ranges.push(removalRange(text, children, i));
  }
  return ranges;
}

function elementMatches(
  text: string,
  element: Node,
  folderName: string,
  extId: string,
): boolean {
  const relative = stringProperty(text, element, "relativeLocation");
  if (relative === folderName) return true;
  const identifier = objectProperty(text, element, "identifier");
  if (!identifier) return false;
  return (
    stringProperty(text, identifier, "id")?.toLowerCase() === extId.toLowerCase()
  );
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

/** Range covering element `index` plus its separator, so no stray comma stays. */
function removalRange(
  text: string,
  children: Node[],
  index: number,
): [number, number] {
  const element = children[index];
  let start = element.offset;
  let end = element.offset + element.length;

  const isWhitespace = (ch: string | undefined) =>
    ch !== undefined && /\s/.test(ch);

  if (index < children.length - 1) {
    let j = end;
    while (isWhitespace(text[j])) j++;
    if (text[j] === ",") {
      j++;
      while (isWhitespace(text[j])) j++;
    }
    end = j;
  } else if (index > 0) {
    let j = start - 1;
    while (j >= 0 && isWhitespace(text[j])) j--;
    if (text[j] === ",") {
      start = j;
      while (start > 0 && isWhitespace(text[start - 1])) start--;
    }
  }
  return [start, end];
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