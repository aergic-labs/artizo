/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Utility functions for encoding/decoding remote authority URIs.
 *
 * Authority format: `artizo-container+<hex-encoded-id>`
 * The hex encoding avoids issues with special characters in container IDs or paths.
 *
 * Chained authority (devcontainer over SSH): an authority may carry a parent
 * remote after `@`, e.g. `artizo-container+<hex>@<parentAuthority>`. VS Code
 * core resolves chained authorities right-to-left and passes the parent's
 * ExecServer into the child's `resolve`, so the parent must implement
 * `resolveExecServer`. zygos does; most other remote-ssh extensions do not.
 */

/** Encode a container identifier into a remote authority string. */
export function encodeAuthority(scheme: string, id: string): string {
  const hex = Buffer.from(id, "utf-8").toString("hex");
  return `${scheme}+${hex}`;
}

/** Decode a remote authority string back to its container identifier. */
export function decodeAuthority(authority: string): {
  scheme: string;
  id: string;
} {
  // Strip any chained parent (e.g. `artizo-container+<hex>@ssh-remote+<hex>`).
  // Only the outermost segment is ours to decode; the parent is resolved by
  // VS Code core + the vendor SSH extension.
  const atIdx = authority.indexOf("@");
  const outer = atIdx === -1 ? authority : authority.substring(0, atIdx);

  const plusIndex = outer.indexOf("+");
  if (plusIndex === -1) {
    throw new Error(
      `Invalid authority format: missing '+' separator in "${authority}"`,
    );
  }

  const scheme = outer.substring(0, plusIndex);
  const hex = outer.substring(plusIndex + 1);

  if (hex.length === 0) {
    throw new Error(
      `Invalid authority format: empty identifier in "${authority}"`,
    );
  }

  if (!/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error(
      `Invalid authority format: non-hex characters in identifier "${hex}"`,
    );
  }

  if (hex.length % 2 !== 0) {
    throw new Error(`Invalid authority format: odd-length hex string "${hex}"`);
  }

  const id = Buffer.from(hex, "hex").toString("utf-8");
  return { scheme, id };
}

/**
 * Build a chained authority for a devcontainer over an SSH remote.
 *
 * Returns `artizo-container+<hex>@ssh-remote+<hex>` (or attached-container)
 * so a new window opened from the workspace-side extension on the SSH host
 * routes back through the SSH host before reaching our resolver. Without
 * the `@<parentAuthority>` suffix, the new window opens on the client.
 *
 * `parentAuthority` is the raw authority of the SSH remote, e.g.
 * `ssh-remote+7b22686f...` - obtainable from the workspace folder's URI.
 */
export function encodeChainedAuthority(
  scheme: string,
  id: string,
  parentAuthority: string,
): string {
  return `${encodeAuthority(scheme, id)}@${parentAuthority}`;
}

/**
 * Build the authority for an `artizo-container` / `attached-container`
 * remote URI.
 *
 * Emits a bare authority (`artizo-container+<hex>`). The devcontainer-over-SSH
 * path appends `@<parentAuthority>` itself; see `buildContainerAuthority`.
 */
export function buildRemoteAuthority(scheme: string, id: string): string {
  return encodeAuthority(scheme, id);
}

/**
 * Normalize backslashes to forward slashes in an fsPath.
 *
 * VS Code's fsPath uses the local OS path separator, which produces
 * backslashes on Windows even for Linux remote paths. Forward slashes
 * work everywhere (including Node.js fs on Windows).
 */
export function normalizeFsPath(uri: { fsPath: string }): string {
  return uri.fsPath.replace(/\\/g, "/");
}

/**
 * Resolve the workspace folder path on the host machine.
 *
 * When inside a managed container, the authority encodes the original host
 * path - decode it. Otherwise returns the host's own path:
 *
 * - **Remote windows** (`vscode-remote`): the host is the SSH machine, whose
 *   paths are POSIX. `uri.fsPath` uses the apex's separators (backslashes on
 *   Windows), which is wrong for that machine, so use `uri.path`.
 * - **Local windows**: `uri.fsPath`, kept verbatim. The
 *   `artizo.local_folder` / `devcontainer.local_folder` labels are written
 *   from this value and the resolver matches them exactly, so normalizing a
 *   local Windows path would break the match.
 */
import * as vscode from "vscode";
import { getLogger } from "./logger";
/**
 * Path of `uri` as the machine that owns it sees it.
 *
 * `uri.fsPath` uses the apex's separators, so on Windows a remote URI comes
 * back as `\home\ubuntu\foo`. Anything that goes to the SSH host, to docker,
 * or into a label must use this instead.
 */
export function hostPathOf(uri: {
  scheme: string;
  path: string;
  fsPath: string;
}): string {
  return uri.scheme === "vscode-remote" ? uri.path : uri.fsPath;
}

/**
 * Parent remote authority from a container payload, if it carries one.
 *
 * `via` is the current field. `sshAuthority` and the ssh endpoint fields are
 * from older payloads; rebuild the authority from the endpoint when neither
 * authority string is present.
 */
function payloadSshAuthority(
  payload: Record<string, unknown>,
): string | undefined {
  if (typeof payload.via === "string" && payload.via) {
    return payload.via;
  }
  if (typeof payload.sshAuthority === "string" && payload.sshAuthority) {
    return payload.sshAuthority;
  }
  if (typeof payload.sshHost !== "string" || !payload.sshHost) {
    return undefined;
  }
  const json = JSON.stringify({
    hostName: payload.sshHost,
    user: typeof payload.sshUser === "string" ? payload.sshUser : undefined,
    port: typeof payload.sshPort === "number" ? payload.sshPort : 22,
  });
  return `ssh-remote+${Buffer.from(json, "utf-8").toString("hex")}`;
}

export function getHostWorkspaceFolder(): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  if (!folder) {
    getLogger().info("getHostWorkspaceFolder: no workspace folders");
    return undefined;
  }

  if (
    folder.authority?.startsWith("artizo-container") ||
    folder.authority?.startsWith("attached-container")
  ) {
    const decoded = decodeAuthority(folder.authority).id;

    // Devcontainer-over-SSH payload: the decoded id is a JSON object, not a
    // filesystem path. "Reopen in Host" should reopen the SSH-remote
    // workspace, so reconstruct the vscode-remote URI from the payload's
    // parent authority + hostWorkspacePath.
    if (decoded.startsWith("{")) {
      try {
        const payload = JSON.parse(decoded) as Record<string, unknown>;
        const parentAuthority = payloadSshAuthority(payload);
        if (
          (payload.proxy === true || payload.v === 1) &&
          parentAuthority &&
          typeof payload.hostWorkspacePath === "string" &&
          payload.hostWorkspacePath
        ) {
          const hostPath = payload.hostWorkspacePath;
          const uriPath = hostPath.startsWith("/") ? hostPath : "/" + hostPath;
          const uri = `vscode-remote://${parentAuthority}${uriPath}`;
          getLogger().info(
            `getHostWorkspaceFolder: payload -> reopening SSH remote "${uri}"`,
          );
          return uri;
        }
        getLogger().info(
          "getHostWorkspaceFolder: payload missing parent authority or hostWorkspacePath",
        );
      } catch {
        getLogger().info(
          "getHostWorkspaceFolder: payload JSON parse failed",
        );
      }
      return undefined;
    }

    // Attached containers encode the container ID (64-char hex) as the id.
    // That's not a host path, so "Reopen in Host" is not available.
    if (/^[0-9a-f]{64}$/i.test(decoded)) {
      getLogger().info(
        `getHostWorkspaceFolder: decoded id is a container ID, not a host path`,
      );
      return undefined;
    }

    return decoded;
  }

  // A remote window's host is the remote machine: POSIX path from the URI,
  // not fsPath (which would carry the apex's separators on Windows).
  if (folder.scheme === "vscode-remote") {
    getLogger().info(
      `getHostWorkspaceFolder: remote path -> "${folder.path}"`,
    );
    return folder.path;
  }

  getLogger().info(`getHostWorkspaceFolder: fsPath -> "${folder.fsPath}"`);
  return folder.fsPath;
}
