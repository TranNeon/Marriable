const activeHistoryIds = new Set<number>();

export function acquireHistoryLock(historyId: number): (() => void) | null {
	if (activeHistoryIds.has(historyId)) {
		return null;
	}

	activeHistoryIds.add(historyId);
	let released = false;

	return () => {
		if (released) return;
		released = true;
		activeHistoryIds.delete(historyId);
	};
}

export function isHistoryLocked(historyId: number): boolean {
	return activeHistoryIds.has(historyId);
}
