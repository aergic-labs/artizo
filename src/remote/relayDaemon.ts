/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Standalone relay daemon for devcontainer-over-SSH.
 *
 * Runs on the SSH host's bundled Node, detached from the extension host.
 * Listens on `127.0.0.1:<port>` and, per connection, spawns `docker exec -i
 * <container> <node> -e <inner>` to pipe bytes to the container's
 * `server-main.js`. It is a dumb byte pipe: the apex passes the connection
 * token, so no frame rewriting happens here.
 *
 * Bundled separately as `dist/relay-daemon.cjs` and launched with a JSON
 * config as `argv[2]`. No vscode imports.
 */

import * as net from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";

export interface RelayConfig {
  /** Docker container ID on the SSH host. */
  containerId: string;
  /** Port server-main.js listens on inside the container. */
  containerPort: number;
  /** Node binary inside the container. */
  nodePath: string;
  /** Docker binary path on the SSH host. */
  dockerPath: string;
  /** TCP port to listen on. 0 picks an ephemeral port. */
  port: number;
  pidFile: string;
  metaFile: string;
  /** SSH-host node that launched the relay. */
  hostNodePath: string;
  idleTimeoutMs: number;
  maxFailures: number;
  /** File the daemon appends its log to. */
  logFile: string;
  /** Who started this daemon. */
  spawnedBy: "extension" | "heal";
  /** Hash of the daemon bundle; the extension reuses a relay only on match. */
  daemonHash: string;
}

const PORT_PLACEHOLDER = "__ARTIZO_PORT__";
const INNER_TEMPLATE = `const n=require("net"),c=n.createConnection(${PORT_PLACEHOLDER},"127.0.0.1",()=>{process.stdin.pipe(c);c.pipe(process.stdout);process.stdin.resume()});c.on("error",()=>process.exit(1));c.on("close",()=>process.exit(0));process.stdin.on("close",()=>process.exit(0))`;

/**
 * Create the relay directory if needed, and refuse one that is not a real
 * 0700 directory owned by this user.
 */
export function ensureRelayDir(dir: string): void {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Relay dir ${dir} is not a directory`);
  }
  if (process.platform === "win32") return;
  if ((st.mode & 0o777) !== 0o700) {
    throw new Error(`Relay dir ${dir} must be mode 0700`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`Relay dir ${dir} is owned by another user`);
  }
}

export function startRelay(config: RelayConfig): void {
  const {
    containerId,
    containerPort,
    nodePath,
    dockerPath,
    port,
    pidFile,
    metaFile,
    hostNodePath,
    idleTimeoutMs,
    maxFailures,
    logFile,
    spawnedBy,
    daemonHash,
  } = config;

  let logDirReady = false;
  const log = (msg: string): void => {
    try {
      if (!logDirReady) {
        logDirReady = true;
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
      }
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${msg}\n`);
    } catch {
      /* logging must never break the relay */
    }
  };

  log(
    `start spawnedBy=${spawnedBy} daemonHash=${daemonHash} container=${containerId} containerPort=${containerPort} nodePath=${nodePath} dockerPath=${dockerPath} port=${port} logFile=${logFile}`,
  );

  process.title = "artizo-remote-ssh-helper";

  // Both launchers (extension and heal) point us at
  // /tmp/artizo-<uid>/<hash>.{pid,meta.json}. Verify the directory is a real
  // 0700 dir owned by this user before listening or writing files.
  ensureRelayDir(path.dirname(metaFile));

  let consecutiveFailures = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let activeConnections = 0;

  const resetIdleTimer = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      log("idle timeout, exiting");
      process.exit(0);
    }, idleTimeoutMs);
  };

  // Only the PID file is removed, and only if it still belongs to us. When a
  // replacement relay starts before this one exits, both share `pidFile`, so
  // an unconditional unlink would delete the new relay's PID file. The meta
  // file must survive exit/reboot so the apex can re-spawn the relay.
  const cleanup = (): void => {
    try {
      const owner = fs.readFileSync(pidFile, "utf-8").trim();
      if (owner === String(process.pid)) {
        fs.unlinkSync(pidFile);
      }
    } catch {
      /* already gone */
    }
  };

  const inner = INNER_TEMPLATE.replace(PORT_PLACEHOLDER, String(containerPort));

  let connCounter = 0;
  const server = net.createServer({ pauseOnConnect: true }, (socket) => {
    const connId = ++connCounter;
    const clog = (msg: string): void => log(`[${connId}] ${msg}`);
    clog("connection accepted");
    activeConnections++;
    if (idleTimer) clearTimeout(idleTimer);

    clog(`spawning docker exec container=${containerId} node=${nodePath}`);
    const child = spawn(
      dockerPath,
      ["exec", "-i", containerId, nodePath, "-e", inner],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    let finished = false;
    const done = (graceful = false): void => {
      if (finished) return;
      finished = true;
      try {
        child.kill("SIGTERM");
      } catch {
        /* already dead */
      }
      try {
        if (graceful && !socket.destroyed) {
          socket.end();
        } else {
          socket.destroy();
        }
      } catch {
        /* already closed */
      }
      activeConnections--;
      if (activeConnections <= 0) resetIdleTimer();
    };

    const recordFailure = (reason: string): void => {
      consecutiveFailures++;
      log(`${reason} failures=${consecutiveFailures}`);
      if (consecutiveFailures >= maxFailures) {
        log("max failures reached, exiting");
        cleanup();
        process.exit(1);
      }
    };

    socket.on("close", () => done(false));
    socket.on("error", () => done(false));

    child.stdin?.on("error", () => {
      /* client went away */
    });
    child.stdout?.once("data", () => {
      consecutiveFailures = 0;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8").trim();
      if (text) clog(`docker exec stderr: ${text}`);
    });
    child.on("error", (err) => {
      recordFailure(`child error: ${err.message}`);
      done(false);
    });
    // Wait for "close" (after stdio drains) rather than "exit" so trailing
    // stdout bytes are not truncated before socket.end().
    child.on("close", (code) => {
      if (code === 0) {
        consecutiveFailures = 0;
      } else if (code !== null) {
        recordFailure(`docker exec exit code=${code}`);
      }
      done(code === 0);
    });

    if (child.stdin) socket.pipe(child.stdin);
    if (child.stdout) child.stdout.pipe(socket);
    socket.resume();
  });

  server.on("error", (err) => {
    log(`server error: ${err.message}`);
    cleanup();
    process.exit(1);
  });

  let boundPort = 0;
  server.listen(port, "127.0.0.1", () => {
    const addr = server.address();
    boundPort = typeof addr === "object" && addr ? addr.port : port;
    // Write metaFile atomically BEFORE pidFile so pidFile appearance guarantees
    // readers (healRelay / resolver) see the new port, never a stale or partial file.
    const tmpMeta = `${metaFile}.tmp.${process.pid}`;
    try {
      fs.writeFileSync(
        tmpMeta,
        JSON.stringify({
          hostNodePath,
          nodePath,
          containerId,
          containerPort,
          dockerPath,
          port: boundPort,
          daemonHash,
          logFile,
        }),
        { mode: 0o600 },
      );
      try {
        fs.chmodSync(tmpMeta, 0o600);
      } catch {
        /* best effort */
      }
      fs.renameSync(tmpMeta, metaFile);
    } catch (err) {
      try {
        fs.unlinkSync(tmpMeta);
      } catch {
        /* best effort */
      }
      log(
        `meta write failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
    fs.writeFileSync(pidFile, String(process.pid), { mode: 0o600 });
    try {
      fs.chmodSync(pidFile, 0o600);
    } catch {
      /* best effort */
    }
    log(`listening on 127.0.0.1:${boundPort}`);
    resetIdleTimer();
  });

  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("exit", () => {
    cleanup();
  });
}

/** Env flag marking the detached daemon copy. */
export const RELAY_DAEMON_ENV = "ARTIZO_RELAY_DAEMON";

/**
 * Re-exec a detached copy of the daemon. `ExecServer.spawn` has no detach, so
 * the spawned process is the launcher; `detached: true` (POSIX `setsid()`)
 * makes the copy its own session, so it outlives the transport. Returns the
 * child and an accessor for the async spawn error; the caller exits.
 */
export function launchDetachedDaemon(config: RelayConfig): {
  child: ReturnType<typeof spawn>;
  getError: () => Error | undefined;
} {
  let spawnError: Error | undefined;
  const child = spawn(
    process.execPath,
    [process.argv[1], JSON.stringify(config)],
    {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, [RELAY_DAEMON_ENV]: "1" },
    },
  );
  child.on("error", (err: Error) => {
    spawnError = err;
  });
  child.unref();
  return { child, getError: () => spawnError };
}

// Entry point when run as a script (the bundled CJS daemon). Importing this
// module from tests must not start anything.
if (typeof require !== "undefined" && require.main === module) {
  const raw = process.argv[2];
  if (!raw) {
    console.error("[relay] missing config argument");
    process.exit(2);
  }
  let config: RelayConfig;
  try {
    config = JSON.parse(raw) as RelayConfig;
  } catch (err) {
    console.error(
      `[relay] invalid config: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(2);
  }
  if (process.env[RELAY_DAEMON_ENV] === "1") {
    startRelay(config);
  } else {
    const { getError } = launchDetachedDaemon(config);
    // Give the async spawn error event a tick before exiting.
    setImmediate(() => {
      const err = getError();
      if (err) {
        console.error(`[relay] launcher spawn failed: ${err.message}`);
        process.exit(1);
      }
      process.exit(0);
    });
  }
}