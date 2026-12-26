/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Translate "unsupported" rejections from a remote ExecServer into a clear,
 * actionable message.
 *
 * Some SSH extensions hand out an ExecServer that implements only part of the
 * surface. SageMaker-derived ones (Kiro's built-in) reject `tcpConnect` and the
 * write-side `fs` methods with "does not implement ...". Rather than surface
 * that raw error, tell the user to install Zygos Remote SSH.
 *
 * The trigger is the error the server actually returns, not the extension's
 * identity, so this stays correct for forks we have never seen.
 */

import type { ExecServer } from "./execServerBridge";

const OS_ERRNO_UNSUPPORTED_RE =
  /\bE(?:NOTSUP|OPNOTSUPP)\b|operation not supported/i;

const UNSUPPORTED_RE =
  /does not implement|does not support|not implemented|unsupported|not supported/i;

export const EXEC_SERVER_UNSUPPORTED_MESSAGE =
  "This SSH extension's exec server does not support the operations Artizo needs. Install the Zygos Remote SSH extension instead.";

export function isUnsupportedExecServerError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (OS_ERRNO_UNSUPPORTED_RE.test(msg)) return false;
  return UNSUPPORTED_RE.test(msg);
}

/**
 * Wrap an ExecServer so any "unsupported" rejection is replaced with a clear
 * message. Calls delegate to the original server; only the error is translated.
 * Streams returned by spawn/tcpConnect pass through unchanged.
 */
export function wrapExecServer(execServer: ExecServer): ExecServer {
  const translate = (err: unknown): never => {
    if (isUnsupportedExecServerError(err)) {
      throw new Error(EXEC_SERVER_UNSUPPORTED_MESSAGE);
    }
    throw err;
  };
  const fs = execServer.fs
    ? {
        mkdirp: async (p: string) => {
          try {
            return await execServer.fs!.mkdirp(p);
          } catch (err) {
            return translate(err);
          }
        },
        write: async (p: string) => {
          try {
            return await execServer.fs!.write(p);
          } catch (err) {
            return translate(err);
          }
        },
        read: async (p: string) => {
          try {
            return await execServer.fs!.read(p);
          } catch (err) {
            return translate(err);
          }
        },
        stat: async (p: string) => {
          try {
            return await execServer.fs!.stat(p);
          } catch (err) {
            return translate(err);
          }
        },
        rm: async (p: string) => {
          try {
            return await execServer.fs!.rm(p);
          } catch (err) {
            return translate(err);
          }
        },
        rename: async (from: string, to: string) => {
          try {
            return await execServer.fs!.rename(from, to);
          } catch (err) {
            return translate(err);
          }
        },
        readdir: async (p: string) => {
          try {
            return await execServer.fs!.readdir(p);
          } catch (err) {
            return translate(err);
          }
        },
      }
    : undefined;
  return {
    tcpConnect: async (host: string, port: number) => {
      try {
        return await execServer.tcpConnect(host, port);
      } catch (err) {
        return translate(err);
      }
    },
    spawn: execServer.spawn
      ? async (cmd: string, args: string[], opts?: Record<string, unknown>) => {
          try {
            return await execServer.spawn!(cmd, args, opts);
          } catch (err) {
            return translate(err);
          }
        }
      : undefined,
    env: execServer.env
      ? async () => {
          try {
            return await execServer.env!();
          } catch (err) {
            return translate(err);
          }
        }
      : undefined,
    fs,
  };
}
