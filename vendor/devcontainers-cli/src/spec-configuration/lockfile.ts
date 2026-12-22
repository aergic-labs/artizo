/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import { DevContainerConfig } from './configuration';
import { uriToFsPath } from './configurationCommonUtils';
import { OpsHost, fileOps } from '../spec-utils/fileOps';
import { ContainerFeatureInternalParams, DirectTarballSourceInformation, FeatureSet, FeaturesConfig, OCISourceInformation } from './containerFeaturesConfiguration';


export interface Lockfile {
	features: Record<string, { version: string; resolved: string; integrity: string }>;
}

export async function generateLockfile(featuresConfig: FeaturesConfig, config?: DevContainerConfig, additionalFeatures?: Record<string, string | boolean | Record<string, string | boolean>>): Promise<Lockfile> {
	// Features supplied only via `--additional-features` (i.e., not present in `config.features`)
	// should not be written to the lockfile.
	const configFeatureKeys = new Set(Object.keys(config?.features || {}));
	const excludeUserFeatureIds = new Set(Object.keys(additionalFeatures || {}).filter(key => !configFeatureKeys.has(key)));
	return featuresConfig.featureSets
		.map(f => [f, f.sourceInformation] as const)
		.filter((tup): tup is [FeatureSet, OCISourceInformation | DirectTarballSourceInformation] => ['oci', 'direct-tarball'].indexOf(tup[1].type) !== -1)
		.filter(([, source]) => !excludeUserFeatureIds.has(source.userFeatureId))
		.map(([set, source]) => {
			const dependsOn = Object.keys(set.features[0].dependsOn || {});
			return {
				id: source.userFeatureId,
				version: set.features[0].version!,
				resolved: source.type === 'oci' ?
					`${source.featureRef.registry}/${source.featureRef.path}@${set.computedDigest}` :
					source.tarballUri,
				integrity: set.computedDigest!,
				dependsOn: dependsOn.length ? dependsOn : undefined,
			};
		})
		.sort((a, b) => a.id.localeCompare(b.id))
		.reduce((acc, cur) => {
			const feature = { ...cur };
			delete (feature as any).id;
			acc.features[cur.id] = feature;
			return acc;
		}, {
			features: {} as Record<string, { version: string; resolved: string; integrity: string }>,
		});
}

export async function writeLockfile(params: ContainerFeatureInternalParams, config: DevContainerConfig, lockfile: Lockfile): Promise<string | undefined> {
	if (params.noLockfile) {
		return;
	}

	const ops = fileOps(params.cliHost);
	const lockfilePath = getLockfilePath(config, params.cliHost?.platform ?? process.platform);
	const oldLockfileContent = await ops.readFile(lockfilePath)
		.catch(err => {
			if (err?.code !== 'ENOENT') {
				throw err;
			}
		});

	// Trailing newline per POSIX convention
	const newLockfileContentString = JSON.stringify(lockfile, null, 2) + '\n';
	const newLockfileContent = Buffer.from(newLockfileContentString);
	if (params.frozenLockfile && !oldLockfileContent) {
		throw new Error('Lockfile does not exist.');
	}
	// Normalize the existing lockfile through JSON.parse -> JSON.stringify to produce
	// the same canonical format as newLockfileContentString, so that the string comparison
	// below ignores cosmetic differences (indentation, trailing whitespace, etc.).
	let oldLockfileNormalized: string | undefined;
	if (oldLockfileContent) {
		try {
			oldLockfileNormalized = JSON.stringify(JSON.parse(oldLockfileContent.toString()), null, 2) + '\n';
		} catch {
			// Empty or invalid JSON; treat as needing rewrite.
		}
	}
	if (!oldLockfileNormalized || oldLockfileNormalized !== newLockfileContentString) {
		if (params.frozenLockfile) {
			throw new Error('Lockfile does not match.');
		}
		await ops.writeFile(lockfilePath, newLockfileContent);
	}
	return;
}

export async function readLockfile(config: DevContainerConfig, host?: OpsHost): Promise<{ lockfile?: Lockfile; initLockfile?: boolean }> {
	const ops = fileOps(host);
	try {
		const content = await ops.readFile(getLockfilePath(config, host?.platform ?? process.platform));
		// If empty file, use as marker to initialize lockfile when build completes.
		if (content.toString().trim() === '') {
			return { initLockfile: true };
		}
		return { lockfile: JSON.parse(content.toString()) as Lockfile };
	} catch (err) {
		if (err?.code === 'ENOENT') {
			return {};
		}
		throw err;
	}
}

export function getLockfilePath(configOrPath: DevContainerConfig | string, platform: NodeJS.Platform = process.platform) {
	// `fsPath` is formatted for the machine running this code (the apex), so a
	// remote target would get `\home\...` and a relative lockfilePath. Convert
	// with the target platform, the same way the CLI resolves config paths.
	const configPath = typeof configOrPath === 'string' ? configOrPath : uriToFsPath(configOrPath.configFilePath!, platform);
	const pathModule = platform === 'win32' ? path.win32 : path.posix;
	return pathModule.join(pathModule.dirname(configPath), pathModule.basename(configPath).startsWith('.') ? '.devcontainer-lock.json' : 'devcontainer-lock.json');
}
