/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Port forwarding between container and host using net.Server + docker exec Node.js relay.
 *
 * For each forwarded port:
 * 1. Creates a local net.Server listening on localPort
 * 2. On each incoming connection, spawns a Node.js relay inside the container
 *    via docker exec that connects to the target port and pipes stdin/stdout
 * 3. Pipes the local socket and docker exec stdio bidirectionally
 */

import {
  dockerSpawn,
  tcpRelayScript,
  pipeDockerRelay,
  type DockerProcess,
} from '../utils/dockerUtils.js';
import { getLogger } from '../utils/logger.js';
import { createServer, type Server, type Socket } from 'node:net';
import { EventEmitter } from 'node:events';
import { getDockerPath } from '../docker/execPolicy.js';
import { normalizeContainerHost } from './portTarget.js';

export interface ForwardedPort {
  containerPort: number;
  /**
   * Container-side host for a `"host:port"` entry (Compose service name or
   * network alias). Absent means loopback inside the container.
   */
  containerHost?: string;
  localPort: number;
  label?: string;
  protocol: 'tcp';
  source: 'config' | 'auto-detected' | 'user';
}

export interface IPortForwarder {
  forwardPort(
    containerPort: number,
    localPort?: number,
    label?: string,
    source?: "user" | "config" | "auto-detected",
    containerHost?: string,
  ): Promise<ForwardedPort>;
  unforwardPort(containerPort: number): Promise<void>;
  getForwardedPorts(): ForwardedPort[];
  dispose(): void;
}

/**
 * Active forwards are keyed by target, not just port: `["db:5432",
 * "cache:5432"]` is two different targets on the same port.
 */
function targetKey(containerHost: string | undefined, port: number): string {
  return `${containerHost ?? ""}:${port}`;
}

interface ActiveForward {
  port: ForwardedPort;
  server: Server;
  connections: Set<{ socket: Socket; process: DockerProcess }>;
}

export interface PortForwarderOptions {
  containerId: string;
  dockerPath?: string;
  /** Path to the bundled node binary in the container (e.g. `<installPath>/node`). */
  nodePath?: string;
}

export class PortForwarder implements IPortForwarder {
  private containerId: string;
  private dockerPathOverride: string | undefined;
  private nodePath: string | undefined;
  private readonly forwards = new Map<string, ActiveForward>();
  private readonly emitter = new EventEmitter();
  private disposed = false;

  constructor(options: PortForwarderOptions) {
    this.containerId = options.containerId;
    this.dockerPathOverride = options.dockerPath;
    this.nodePath = options.nodePath;
  }

  /**
   * Re-point the forwarder at a (possibly new) container. Unforwards every
   * existing port first (they belonged to the prior container), then updates
   * the target. Reuses the same instance so PortViewProvider's reference stays
   * valid across re-attach.
   */
  async retarget(containerId: string, nodePath?: string): Promise<void> {
    for (const containerPort of this.forwardedPortNumbers()) {
      await this.unforwardPort(containerPort);
    }
    this.containerId = containerId;
    this.nodePath = nodePath;
    // Always read getDockerPath() live so a runtime config change (e.g.
    // Podman users setting artizo.dockerPath after the first attach) takes
    // effect on the next connection.
    this.dockerPathOverride = undefined;
    this.disposed = false;
  }

  /**
   * Forward a container port to a local port.
   * If localPort is not specified, uses the same port number as containerPort.
   */
  async forwardPort(
    containerPort: number,
    localPort?: number,
    label?: string,
    source: 'user' | 'config' | 'auto-detected' = 'user',
    containerHost?: string,
  ): Promise<ForwardedPort> {
    if (this.disposed) {
      throw new Error('PortForwarder has been disposed');
    }

    // A loopback alias is the same target as a bare port.
    const host = normalizeContainerHost(containerHost);

    const key = targetKey(host, containerPort);
    if (this.forwards.has(key)) {
      const target = host ? `${host}:${containerPort}` : `Port ${containerPort}`;
      throw new Error(`${target} is already forwarded`);
    }

    const resolvedLocalPort = localPort ?? containerPort;

    const server = createServer((socket: Socket) => {
      void this.handleConnection(key, socket).catch((err: unknown) => {
        getLogger().error(
          `[ports] relay setup failed for ${containerPort}: ${err instanceof Error ? err.message : String(err)}`,
        );
        socket.destroy();
      });
    });

    await this.listenOnPort(server, resolvedLocalPort);

    if (this.disposed || this.forwards.has(key)) {
      server.close();
      if (this.disposed) {
        throw new Error('PortForwarder has been disposed');
      }
      const target = host ? `${host}:${containerPort}` : `Port ${containerPort}`;
      throw new Error(`${target} is already forwarded`);
    }

    const forwardedPort: ForwardedPort = {
      containerPort,
      ...(host ? { containerHost: host } : {}),
      localPort: resolvedLocalPort,
      label,
      protocol: 'tcp',
      source,
    };

    const activeForward: ActiveForward = {
      port: forwardedPort,
      server,
      connections: new Set(),
    };

    this.forwards.set(key, activeForward);
    const target = host
      ? `${host}:${containerPort}`
      : `container ${containerPort}`;
    getLogger().info(
      `[ports] listening 127.0.0.1:${resolvedLocalPort} -> ${target} (node: ${this.nodePath ?? "<PATH>"})`,
    );
    this.emitter.emit('didForwardPort', forwardedPort);

    return forwardedPort;
  }

  /**
   * Stop forwarding a container port. Removes every target on that port
   * (`["db:5432", "cache:5432"]` gives two forwards for port 5432).
   */
  async unforwardPort(containerPort: number): Promise<void> {
    const keys = [...this.forwards.entries()]
      .filter(([, forward]) => forward.port.containerPort === containerPort)
      .map(([key]) => key);
    if (keys.length === 0) {
      return;
    }

    for (const key of keys) {
      const forward = this.forwards.get(key);
      if (!forward) continue;
      this.forwards.delete(key);

      // Kill all active relay processes and close sockets
      for (const conn of forward.connections) {
        conn.process.kill('SIGTERM');
        conn.socket.destroy();
      }
      forward.connections.clear();

      // Close the local server
      await this.closeServer(forward.server);
    }

    this.emitter.emit('didUnforwardPort', containerPort);
  }

  /** Get all currently forwarded ports. */
  getForwardedPorts(): ForwardedPort[] {
    return Array.from(this.forwards.values()).map((f) => f.port);
  }

  /** Distinct container port numbers across all active targets. */
  private forwardedPortNumbers(): number[] {
    return [
      ...new Set(
        Array.from(this.forwards.values()).map((f) => f.port.containerPort),
      ),
    ];
  }

  /** Register a listener for port forward events. */
  onDidForwardPort(listener: (port: ForwardedPort) => void): void {
    this.emitter.on('didForwardPort', listener);
  }

  /** Register a listener for port unforward events. */
  onDidUnforwardPort(listener: (containerPort: number) => void): void {
    this.emitter.on('didUnforwardPort', listener);
  }

  /** Dispose all forwarded ports and clean up resources. */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    // Snapshot the keys first: unforwardPort() deletes from `this.forwards`
    // synchronously, and mutating a Map while iterating it with for..of can
    // skip entries, leaving some servers/relays un-closed. Attach a catch so
    // fire-and-forget cleanup can't raise an unhandled rejection.
    for (const containerPort of this.forwardedPortNumbers()) {
      void this.unforwardPort(containerPort).catch((err) => {
        getLogger().error(
          `[ports] error unforwarding port ${containerPort} during dispose: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    this.emitter.removeAllListeners();
  }

  /**
   * Handle an incoming connection on a forwarded port.
   * Spawns a Node.js relay inside the container via docker exec that connects
   * to the target and pipes stdin/stdout bidirectionally.
   */
  private async handleConnection(key: string, socket: Socket): Promise<void> {
    const forward = this.forwards.get(key);
    if (!forward) {
      socket.destroy();
      return;
    }
    const containerPort = forward.port.containerPort;
    const containerHost = forward.port.containerHost;

    // Track early socket close while async dockerSpawn is in flight so a
    // client disconnecting mid-spawn does not leak the remote docker exec.
    let socketClosed = false;
    const onEarlyClose = () => {
      socketClosed = true;
    };
    socket.on('close', onEarlyClose);
    socket.on('error', onEarlyClose);

    // Use the bundled node (same one the server control channel uses) with the
    // inline relay script. relay.js is NOT under installPath; it lives at
    // /tmp/.artizo/bin/relay.js, so a path-based relay is wrong here.
    const nodeBin = this.nodePath ?? 'node';
    getLogger().info(`[ports] relay spawn for ${containerPort} using ${nodeBin}`);
    const child = await dockerSpawn(this.dockerPathOverride ?? getDockerPath(), [
      'exec',
      '-i',
      this.containerId,
      nodeBin,
      '-e',
      tcpRelayScript(containerPort, containerHost),
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

    socket.removeListener('close', onEarlyClose);
    socket.removeListener('error', onEarlyClose);

    if (socketClosed || socket.destroyed || this.disposed || this.forwards.get(key) !== forward) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* best effort */
      }
      socket.destroy();
      return;
    }

    const connEntry = { socket, process: child };
    forward.connections.add(connEntry);

    // Relay failures are otherwise invisible: the host listener accepts the
    // connection, the child dies, and the client just sees an empty reply.
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (text) {
        getLogger().warn(`[ports] relay ${containerPort} stderr: ${text}`);
      }
    });

    pipeDockerRelay(child, socket);

    // Clean up on socket close
    socket.on('close', () => {
      socketClosed = true;
      forward.connections.delete(connEntry);
    });

    socket.on('error', () => {
      child.kill('SIGTERM');
      forward.connections.delete(connEntry);
    });

    // Clean up on process exit
    child.on('exit', (code) => {
      if (code !== 0 && !socketClosed) {
        getLogger().warn(
          `[ports] relay ${containerPort} exited with code ${code} before the connection completed (node: ${nodeBin})`,
        );
      }
      socket.destroy();
      forward.connections.delete(connEntry);
    });

    child.on('error', () => {
      socket.destroy();
      forward.connections.delete(connEntry);
    });
  }

  /**
   * Start listening on a port, returning a promise that resolves when the server is ready.
   */
  private listenOnPort(server: Server, port: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onListenError = (err: Error): void => reject(err);
      server.once('error', onListenError);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onListenError);
        // Keep a persistent error handler after listening. Without one, a
        // runtime 'error' event (e.g. an accept failure) has no listener and
        // Node throws, crashing the extension host.
        server.on('error', (err: Error) => {
          getLogger().error(
            `[ports] server error on port ${port}: ${err.message}`,
          );
        });
        resolve();
      });
    });
  }

  /** Close a server, returning a promise that resolves when closed. */
  private closeServer(server: Server): Promise<void> {
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}