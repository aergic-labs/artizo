/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Implements the vendored devcontainers CLI's `CLIHost` against an SSH-host
 * ExecServer, so the CLI (and `readResolvedConfig`) run from the apex but act
 * on the SSH host.
 *
 * - exec: ExecServer.spawn, adapted to the CLI's `Exec` (Node streams).
 * - ptyExec: plainExecAsPtyExec (no pty), matching the esbuild node-pty no-op.
 * - file ops: ExecServer.fs.
 * - terminate: close stdin. The Go exec wrapper will add real reaping.
 */

import * as path from "node:path";
import { type Readable, type Writable } from "node:stream";
import { URI } from "vscode-uri";
import { toDockerProcess } from "../utils/dockerUtils";
import { getLogger } from "../utils/logger";
import { getOrCreateExecWrapper, type ExecWrapperClient } from "./execWrapperClient";
import type { ExecServer, RemoteFs, SpawnedCommand } from "./execServerBridge";

/** The subset of the vendored `CLIHost` this implements. */
export interface RemoteCliHost {
  type: "ssh";
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
  exec: (params: ExecParams) => Promise<ExecHandle>;
  ptyExec: (params: unknown) => Promise<unknown>;
  cwd: string;
  env: NodeJS.ProcessEnv;
  path: typeof path.posix;
  homedir(): Promise<string>;
  tmpdir(): Promise<string>;
  isFile(p: string): Promise<boolean>;
  stat(p: string): Promise<{ isFile: boolean; mtimeMs: number }>;
  isFolder(p: string): Promise<boolean>;
  readFile(p: string): Promise<Buffer>;
  writeFile(p: string, content: Buffer): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdirp(dir: string): Promise<void>;
  readDir(dir: string): Promise<string[]>;
  readDirWithTypes?(dir: string): Promise<Array<[string, number]>>;
  getUsername(): Promise<string>;
  getuid?: () => Promise<number>;
  getgid?: () => Promise<number>;
  toCommonURI(filePath: string): Promise<URI | undefined>;
  connect(socketPath: string): never;
  reconnect?(): Promise<void>;
  terminate?(): Promise<void>;
}

interface ExecParams {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  cmd: string;
  args?: string[];
  stdio?: unknown;
  output?: unknown;
}

interface ExecHandle {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  exit: Promise<{ code: number | null; signal: string | null }>;
  terminate(): Promise<void>;
}

interface HostFacts {
  envInfo: { env: Record<string, string>; osPlatform: string; osRelease?: string } | undefined;
  arch: NodeJS.Architecture;
  uid: number | undefined;
  gid: number | undefined;
}

const cache = new WeakMap<ExecServer, Map<string, Promise<RemoteCliHost>>>();
const hostFactsCache = new WeakMap<ExecServer, Promise<HostFacts>>();

let hostSeq = 0;
const execServerIds = new WeakMap<object, number>();
let execSeq = 0;

function execServerTag(es: object): number {
  let id = execServerIds.get(es);
  if (id === undefined) {
    id = ++execSeq;
    execServerIds.set(es, id);
  }
  return id;
}

function getHostFacts(execServer: ExecServer): Promise<HostFacts> {
  const cached = hostFactsCache.get(execServer);
  if (cached) return cached;
  const pending = Promise.all([
    execServer.env?.(),
    runCapture(execServer, "uname", ["-m"]),
    runCapture(execServer, "id", ["-u"]),
    runCapture(execServer, "id", ["-g"]),
  ])
    .then(([envInfo, uname, uidRaw, gidRaw]) => ({
      envInfo,
      arch: normalizeArch(uname),
      uid: parseId(uidRaw),
      gid: parseId(gidRaw),
    }))
    .catch((err) => {
      if (hostFactsCache.get(execServer) === pending) {
        hostFactsCache.delete(execServer);
      }
      throw err;
    });
  hostFactsCache.set(execServer, pending);
  return pending;
}

/** Build (or reuse) a RemoteCliHost for `cwd` on this ExecServer. */
export function getOrCreateRemoteCliHost(
  execServer: ExecServer,
  cwd: string,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<RemoteCliHost> {
  let byCwd = cache.get(execServer);
  if (!byCwd) {
    byCwd = new Map();
    cache.set(execServer, byCwd);
  }
  // Env overrides change behavior (e.g. DOCKER_BUILDKIT), so they key the
  // cache as well. Same cwd with different overrides must not share a host.
  const key = extraEnv ? `${cwd}\u0000${JSON.stringify(extraEnv)}` : cwd;
  let pending = byCwd.get(key);
  if (!pending) {
    pending = createRemoteCliHost(execServer, cwd, extraEnv).catch((err) => {
      if (byCwd!.get(key) === pending) {
        byCwd!.delete(key);
      }
      throw err;
    });
    byCwd.set(key, pending);
  }
  return pending;
}

export async function createRemoteCliHost(
  execServer: ExecServer,
  cwd: string,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<RemoteCliHost> {
  const remoteFs = execServer.fs;
  // ExecServer methods are class methods on the other side; calling a
  // destructured reference loses `this`.
  const spawn = execServer.spawn?.bind(execServer);
  if (!remoteFs || !spawn) {
    throw new Error("ExecServer is missing fs/spawn; cannot build RemoteCliHost");
  }

  const { envInfo, arch, uid, gid } = await getHostFacts(execServer);
  const env = {
    ...((envInfo?.env ?? {}) as NodeJS.ProcessEnv),
    ...(extraEnv ?? {}),
  };
  const platform = (envInfo?.osPlatform ?? "linux") as NodeJS.Platform;
  const hostId = ++hostSeq;
  const esTag = execServerTag(execServer);

  // Preferred: the Go exec wrapper, which holds the process handles so
  // terminate() is real. Fallback: ExecServer.spawn, where terminate() closes
  // stdin.
  const wrapperArch = arch === "x64" || arch === "arm64" ? arch : undefined;
  let wrapper = await getOrCreateExecWrapper(execServer, {
    envInfo,
    arch: wrapperArch,
  });

  getLogger().info(
    `[cliHost] RemoteCliHost#${hostId} execServer#${esTag} cwd=${cwd} platform=${platform} arch=${arch} home=${env.HOME ?? "(none)"} execWrapper=${wrapper ? "yes" : "no"}`,
  );

  const exec = async (params: ExecParams): Promise<ExecHandle> => {
      const merged = params.env ? { ...env, ...params.env } : env;
      getLogger().info(
        `[cliHost] #${hostId} exec ${params.cmd} ${(params.args ?? []).join(" ")} (cwd=${params.cwd ?? cwd})`,
      );
      if (wrapper?.isClosed?.()) {
        wrapper = await getOrCreateExecWrapper(execServer);
      }
      if (wrapper) {
        return wrapperExec(wrapper, params.cmd, params.args ?? [], params.cwd ?? cwd, merged);
      }
      const spawned = await spawn(params.cmd, params.args ?? [], {
        cwd: params.cwd ?? cwd,
        env: merged,
      });
      return wrapExec(spawned);
    };
  // Built lazily: only the docker-build path uses ptyExec, and requiring the
  // vendored commonUtils is deferred so callers that never build (and tests)
  // don't load the vendor.
  const ptyExec = (params: unknown) =>
    loadPlainExecAsPtyExec()(exec as never, false)(params as never);

  return {
    type: "ssh",
    platform,
    arch,
    exec,
    ptyExec,
    cwd,
    env,
    path: path.posix,
    homedir: async () => env.HOME ?? "/root",
    tmpdir: async () => "/tmp",
    isFile: async (p) => {
      let res = false;
      try {
        res = (await remoteFs.stat(p)).type === 1;
      } catch (err: unknown) {
        if (!isMissingError(err)) throw err;
      }
      getLogger().info(`[cliHost] #${hostId} isFile ${p} -> ${res}`);
      return res;
    },
    stat: async (p) => {
      try {
        const st = await remoteFs.stat(p);
        return { isFile: st.type === 1, mtimeMs: (st.mtime ?? 0) * 1000 };
      } catch (err: unknown) {
        if (isMissingError(err)) throw fileNotFound(p);
        throw err;
      }
    },
    isFolder: async (p) => {
      try {
        return (await remoteFs.stat(p)).type === 2;
      } catch (err: unknown) {
        if (!isMissingError(err)) throw err;
        return false;
      }
    },
    readFile: async (p) => {
      try {
        const buf = await readAll(remoteFs, p);
        getLogger().debug(`[cliHost] #${hostId} readFile ${p} -> ${buf.length} bytes`);
        return buf;
      } catch (err: unknown) {
        // The vendored CLI branches on `err.code === 'ENOENT'` (compose .env,
        // lockfile). The exec server reports missing files as status 2 or a
        // "not found" message, so translate rather than leaking that shape.
        if (isMissingError(err)) throw fileNotFound(p);
        getLogger().warn(
          `[cliHost] #${hostId} readFile ${p} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        throw err;
      }
    },
    writeFile: (p, content) => writeAll(remoteFs, p, content),
    rename: (from, to) => remoteFs.rename(from, to),
    mkdirp: (dir) => remoteFs.mkdirp(dir),
    readDir: async (dir) => (await remoteFs.readdir(dir)).map((e) => e.name),
    readDirWithTypes: async (dir) =>
      (await remoteFs.readdir(dir)).map((e) => [e.name, e.type] as [string, number]),
    getUsername: async () => env.USER ?? env.LOGNAME ?? "root",
    getuid: uid !== undefined ? async () => uid : undefined,
    getgid: gid !== undefined ? async () => gid : undefined,
    toCommonURI: async (p) => URI.file(p),
    connect: () => {
      throw new Error("RemoteCliHost.connect is not used");
    },
  };
}

function wrapperExec(
  wrapper: ExecWrapperClient,
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ExecHandle {
  return wrapper.exec({
    cmd,
    args,
    cwd,
    env: env as Record<string, string>,
  });
}

function wrapExec(spawned: SpawnedCommand): ExecHandle {
  const proc = toDockerProcess(spawned);
  const exit = new Promise<{
    code: number | null;
    signal: string | null;
  }>((resolve) => {
    proc.on("exit", (code) => resolve({ code, signal: null }));
    proc.on("error", () => resolve({ code: 1, signal: null }));
  });
  return {
    stdin: proc.stdin as Writable,
    stdout: proc.stdout as Readable,
    stderr: proc.stderr as Readable,
    exit,
    terminate: async () => {
      try {
        proc.kill();
      } catch {
        /* best effort */
      }
    },
  };
}

async function readAll(remoteFs: RemoteFs, p: string): Promise<Buffer> {
  const stream = await remoteFs.read(p);
  const chunks: Uint8Array[] = [];
  stream.onDidReceiveMessage((d) => chunks.push(d));
  await stream.onEnd;
  return Buffer.concat(chunks);
}

async function writeAll(
  remoteFs: RemoteFs,
  p: string,
  content: Buffer,
): Promise<void> {
  const { stream, done } = await remoteFs.write(p);
  stream.write(new Uint8Array(content));
  stream.end();
  await done;
}

/** True for the exec server's "file not found" shapes. */
function isMissingError(err: unknown): boolean {
  // zygos's transport reports a missing file as status 2 (ST.MISSING).
  if ((err as { status?: unknown } | undefined)?.status === 2) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /not found|no such file|ENOENT|failed:\s*2$/i.test(message);
}

/** Node-style ENOENT, for callers that branch on `err.code`. */
function fileNotFound(p: string): NodeJS.ErrnoException {
  const err = new Error(`ENOENT: no such file or directory, open '${p}'`) as NodeJS.ErrnoException;
  err.code = "ENOENT";
  err.path = p;
  return err;
}

async function runCapture(
  execServer: ExecServer,
  cmd: string,
  args: string[],
): Promise<string | undefined> {
  const spawn = execServer.spawn?.bind(execServer);
  if (!spawn) return undefined;
  try {
    const spawned = await spawn(cmd, args);
    const chunks: Uint8Array[] = [];
    spawned.stdout.onDidReceiveMessage((d) => chunks.push(d));
    spawned.stderr.onDidReceiveMessage(() => {});
    const exit = await spawned.onExit;
    if (exit.status !== 0) return undefined;
    return Buffer.concat(chunks).toString("utf-8").trim();
  } catch {
    return undefined;
  }
}

function normalizeArch(uname: string | undefined): NodeJS.Architecture {
  switch ((uname ?? "").trim()) {
    case "x86_64":
    case "amd64":
      return "x64";
    case "aarch64":
    case "arm64":
      return "arm64";
    case "armv7l":
    case "armv6l":
      return "arm";
    case "i386":
    case "i686":
      return "ia32";
    default:
      return ((uname ?? "").trim() || "x64") as NodeJS.Architecture;
  }
}

function parseId(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  return Number(raw);
}

function loadPlainExecAsPtyExec(): (
  exec: (params: unknown) => Promise<unknown>,
  allowInheritTTY: boolean,
) => (params: unknown) => Promise<unknown> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require("../../vendor/devcontainers-cli/src/spec-common/commonUtils");
  return mod.plainExecAsPtyExec;
}