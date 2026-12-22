/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*
 * Feature and lockfile file operations that follow the CLI host.
 *
 * Upstream these go through `spec-utils/pfs` (plain `node:fs`), which is the
 * apex when the CLI runs against a remote host. Paths like the feature staging
 * folder come from the CLI host's tmpdir, so they belong on that host. This
 * module routes the same operations through the host when one is available.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as tar from 'tar';
import { randomUUID } from 'crypto';
import {
	FileHost,
	cpDirectoryLocal,
	isLocalFile,
	mkdirpLocal,
	readLocalFile,
	writeLocalFile,
} from './pfs';
import { injectedHost } from '../spec-common/cliHost';

export type TarEntryKind = 'file' | 'directory' | 'other';

/** The CLI host's file surface, plus the extras CLIHost adds. */
export type OpsHost = FileHost & {
	tmpdir?: () => Promise<string>;
	homedir?: () => Promise<string>;
	stat?: (p: string) => Promise<{ isFile: boolean; mtimeMs: number }>;
	rename?: (from: string, to: string) => Promise<void>;
};

export interface FileStatInfo {
	isFile: boolean;
	mtimeMs: number;
}

export interface FileOps {
	/** Path module for target-side paths. */
	path: typeof path.posix;
	tmpdir(): Promise<string>;
	mkdirp(dir: string): Promise<void>;
	readFile(p: string): Promise<Buffer>;
	writeFile(p: string, content: Buffer): Promise<void>;
	isFile(p: string): Promise<boolean>;
	stat(p: string): Promise<FileStatInfo>;
	rename(from: string, to: string): Promise<void>;
	/** Optional: hosts without it skip cache-timestamp refreshes. */
	utimes?(p: string, at: Date): Promise<void>;
	cpDirectory(srcDir: string, destDir: string): Promise<void>;
	extractTarball(
		buffer: Buffer,
		destDir: string,
		filter?: (entryPath: string, kind: TarEntryKind) => boolean,
	): Promise<string[]>;
}

function localEntryKind(stat: any): TarEntryKind {
	if (stat && typeof stat === 'object') {
		if ('type' in stat) {
			if (stat.type === 'File') return 'file';
			if (stat.type === 'Directory') return 'directory';
			return 'other';
		}
		if (typeof stat.isFile === 'function' && stat.isFile()) return 'file';
		if (typeof stat.isDirectory === 'function' && stat.isDirectory()) return 'directory';
	}
	return 'other';
}

const localOps: FileOps = {
	path: path as unknown as typeof path.posix,
	async tmpdir() {
		return os.tmpdir();
	},
	mkdirp: mkdirpLocal,
	readFile: readLocalFile,
	writeFile: writeLocalFile,
	isFile: isLocalFile,
	async stat(p) {
		const st = await fs.promises.stat(p);
		return { isFile: st.isFile(), mtimeMs: st.mtimeMs };
	},
	rename: (from, to) => fs.promises.rename(from, to),
	async utimes(p, at) {
		await fs.promises.utimes(p, at, at);
	},
	async cpDirectory(srcDir, destDir) {
		await cpDirectoryLocal(srcDir, destDir);
	},
	async extractTarball(buffer, destDir, filter) {
		const tmpFile = path.join(os.tmpdir(), `devcontainer-artifact-${randomUUID()}.tgz`);
		await fs.promises.writeFile(tmpFile, buffer);
		const files: string[] = [];
		try {
			await tar.x({
				file: tmpFile,
				cwd: destDir,
				filter: (entryPath, stat) => {
					const kind = localEntryKind(stat);
					if (filter && !filter(entryPath, kind)) {
						return false;
					}
					if (kind === 'file') {
						files.push(entryPath);
					}
					return true;
				},
			});
		} finally {
			await fs.promises.unlink(tmpFile).catch(() => undefined);
		}
		return files;
	},
};

/** Normalize a tar entry path to a relative path, or undefined if unsafe. */
function safeRelative(entryPath: string): string | undefined {
	const normalized = path.posix
		.normalize(entryPath.replace(/\\/g, '/'))
		.replace(/^\.\//, '')
		.replace(/^\/+/, '');
	if (!normalized || normalized === '.' || normalized.startsWith('../')) {
		return undefined;
	}
	return normalized;
}

interface TarEntry {
	path: string;
	kind: TarEntryKind;
	content: Buffer;
}

/** Read every entry of an in-memory tarball, without touching the filesystem. */
function readTarEntries(buffer: Buffer): Promise<TarEntry[]> {
	return new Promise((resolve, reject) => {
		const entries: TarEntry[] = [];
		const pending: Promise<void>[] = [];
		// tar v7 (vendored) exports the parser as `Parser`.
		const ParserClass = (tar as any).Parser;
		const parser = new ParserClass();
		parser.on('entry', (entry: any) => {
			const chunks: Buffer[] = [];
			const kind: TarEntryKind =
				entry.type === 'File' ? 'file' : entry.type === 'Directory' ? 'directory' : 'other';
			pending.push(
				new Promise<void>((entryDone) => {
					entry.on('end', () => {
						entries.push({ path: entry.path, kind, content: Buffer.concat(chunks) });
						entryDone();
					});
				}),
			);
			entry.on('data', (chunk: Buffer) => chunks.push(chunk));
			entry.resume();
		});
		parser.on('error', reject);
		parser.on('end', () => {
			void Promise.all(pending).then(() => resolve(entries), reject);
		});
		parser.end(buffer);
	});
}

function remoteOps(host: OpsHost): FileOps {
	const hostPath = host.path as unknown as typeof path.posix;
	return {
		path: hostPath,
		async tmpdir() {
			return host.tmpdir ? await host.tmpdir() : '/tmp';
		},
		mkdirp: (dir) => host.mkdirp(dir),
		readFile: (p) => host.readFile(p),
		writeFile: async (p, content) => {
			await host.mkdirp(hostPath.dirname(p));
			await host.writeFile(p, content);
		},
		isFile: (p) => host.isFile(p),
		async stat(p) {
			if (host.stat) return host.stat(p);
			return { isFile: await host.isFile(p), mtimeMs: 0 };
		},
		async rename(from, to) {
			if (!host.rename) {
				throw new Error('The CLI host cannot rename files');
			}
			await host.rename(from, to);
		},
		async cpDirectory(srcDir, destDir) {
			await host.mkdirp(destDir);
			const entries = await readDirWithTypes(host, srcDir);
			for (const entry of entries) {
				const src = hostPath.join(srcDir, entry.name);
				const dest = hostPath.join(destDir, entry.name);
				if (entry.kind === 'directory') {
					await remoteOps(host).cpDirectory(src, dest);
				} else if (entry.kind === 'file') {
					await remoteOps(host).writeFile(dest, await host.readFile(src));
				}
			}
		},
		async extractTarball(buffer, destDir, filter) {
			const files: string[] = [];
			const created = new Set<string>();
			for (const entry of await readTarEntries(buffer)) {
				if (filter && !filter(entry.path, entry.kind)) {
					continue;
				}
				const rel = safeRelative(entry.path);
				if (!rel) {
					continue;
				}
				const dest = hostPath.join(destDir, rel);
				if (entry.kind === 'directory') {
					await host.mkdirp(dest);
				} else if (entry.kind === 'file') {
					const dir = hostPath.dirname(dest);
					if (!created.has(dir)) {
						await host.mkdirp(dir);
						created.add(dir);
					}
					await host.writeFile(dest, entry.content);
					files.push(entry.path);
				}
			}
			return files;
		},
	};
}

async function readDirWithTypes(
	host: OpsHost,
	dir: string,
): Promise<{ name: string; kind: TarEntryKind }[]> {
	const names = await host.readDir(dir);
	const out: { name: string; kind: TarEntryKind }[] = [];
	for (const name of names) {
		// readDir gives names only; stat through mkdirp-free probes.
		const full = (host.path as unknown as typeof path.posix).join(dir, name);
		out.push({ name, kind: (await host.isFile(full)) ? 'file' : 'directory' });
	}
	return out;
}

/** Operations for the CLI host, or the local filesystem when none is set. */
export function fileOps(host?: OpsHost): FileOps {
	return host ? remoteOps(host) : localOps;
}

/**
 * File operations for the host bound to the current call chain.
 * This is the single shim every vendored call site should use: inside
 * `runWithCLIHost` it is the remote host, otherwise local.
 */
export function hostIo(): FileOps {
	return fileOps(injectedHost());
}

/** Path module for the current call chain's host. */
export function hostPath(): typeof path.posix {
	const host = injectedHost();
	return (host?.path ?? path) as typeof path.posix;
}

/** tmpdir of the current call chain's host. */
export async function hostTmpdir(): Promise<string> {
	const host = injectedHost();
	return host ? await host.tmpdir() : os.tmpdir();
}

/** Home directory of the current call chain's host. */
export async function hostHomedir(): Promise<string> {
	const host = injectedHost();
	return host ? await host.homedir() : os.homedir();
}