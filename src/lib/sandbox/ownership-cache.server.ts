import { parseK8sContainerId } from "#/lib/k8s/manifests";
import { findContainerIdForProject } from "#/lib/repositories/project.repo";

const OWNERSHIP_CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 1000;

const ownershipCache = new Map<string, number>();

function pruneExpiredCacheEntries(nowMs: number): void {
	for (const [key, expiresAt] of ownershipCache.entries()) {
		if (expiresAt <= nowMs) {
			ownershipCache.delete(key);
		}
	}
}

export async function verifyUserOwnsSandbox(
	userId: string,
	projectId: number,
	vmName: string,
	findContainerId = findContainerIdForProject,
): Promise<boolean> {
	if (!userId || !Number.isInteger(projectId) || projectId <= 0 || !vmName) {
		return false;
	}

	const normalizedVmName = vmName.toLowerCase();
	const useCache = findContainerId === findContainerIdForProject;
	const cacheKey = `${userId}:${projectId}:${normalizedVmName}`;

	if (useCache) {
		const cachedExpiry = ownershipCache.get(cacheKey);
		if (cachedExpiry !== undefined) {
			if (cachedExpiry > Date.now()) {
				return true;
			}
			ownershipCache.delete(cacheKey);
		}
	}

	const containerId = await findContainerId(projectId, userId);
	if (!containerId) {
		return false;
	}

	const parsed = parseK8sContainerId(containerId);
	const owns =
		parsed !== null && parsed.name.toLowerCase() === normalizedVmName;

	if (owns && useCache) {
		const nowMs = Date.now();
		if (ownershipCache.size >= MAX_CACHE_ENTRIES) {
			pruneExpiredCacheEntries(nowMs);
		}
		ownershipCache.set(cacheKey, nowMs + OWNERSHIP_CACHE_TTL_MS);
	}

	return owns;
}

export function invalidateOwnershipCacheForProject(projectId: number): void {
	const marker = `:${projectId}:`;
	for (const key of ownershipCache.keys()) {
		if (key.includes(marker)) {
			ownershipCache.delete(key);
		}
	}
}

export function clearOwnershipCache(): void {
	ownershipCache.clear();
}
