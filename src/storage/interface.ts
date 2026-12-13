export interface ReadTextResult {
	content: string;
	sha?: string;
}

export interface WriteResult {
	path: string;
	sha?: string;
	commitSha?: string;
}

export class StorageConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StorageConflictError";
	}
}

export class RetryableStorageError extends Error {
	readonly retryAfterMs?: number;

	constructor(message: string, retryAfterMs?: number) {
		super(message);
		this.name = "RetryableStorageError";
		this.retryAfterMs = retryAfterMs;
	}
}

function isRetryableStorageError(error: unknown): boolean {
	return error instanceof StorageConflictError || error instanceof RetryableStorageError;
}

async function waitBeforeRetry(attempt: number, error: unknown): Promise<void> {
	const backoff = 50 * 2 ** attempt + Math.random() * 25;
	const retryAfterMs = error instanceof RetryableStorageError ? error.retryAfterMs : undefined;
	const delayMs = Math.min(Math.max(backoff, retryAfterMs ?? 0), 2000);
	await new Promise<void>((resolve) => {
		setTimeout(resolve, delayMs);
	});
}

function readEntryId(entry: unknown): string | undefined {
	if (typeof entry !== "object" || entry === null) return undefined;
	const id = (entry as { id?: unknown }).id;
	return typeof id === "string" ? id : undefined;
}

function collectEntryIds<T>(content: string): Set<string> {
	const ids = new Set<string>();
	for (const line of content.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const id = readEntryId(JSON.parse(trimmed) as T);
			if (id !== undefined) ids.add(id);
		} catch {
			// Ignore malformed historical lines while deduplicating. Strict readers
			// (readJsonl/parseJsonl) still fail loudly so corruption is not hidden.
		}
	}
	return ids;
}

export interface StorageBackend {
	readonly name: string;
	readText(path: string): Promise<ReadTextResult | null>;
	writeText(
		path: string,
		content: string,
		message: string,
		expectedSha?: string,
	): Promise<WriteResult>;
	listFiles(dirPath: string): Promise<string[]>;
	readJson<T>(path: string): Promise<{ data: T; sha?: string } | null>;
	writeJson<T>(path: string, data: T, message: string, expectedSha?: string): Promise<WriteResult>;
	readJsonl<T>(path: string): Promise<T[]>;
	appendJsonl<T>(
		path: string,
		entries: T[],
		message: string,
	): Promise<{ path: string; appended: number; commitSha?: string }>;
	mutateJson<T>(
		path: string,
		message: string,
		mutator: (current: T | null) => T,
	): Promise<{ data: T; commitSha?: string }>;
}

function formatJson(data: unknown): string {
	return `${JSON.stringify(data, null, "\t")}\n`;
}

function parseJsonl<T>(content: string, path: string): T[] {
	const results: T[] = [];
	const lines = content.split(/\r?\n/);
	for (let i = 0; i < lines.length; i += 1) {
		const trimmed = lines[i].trim();
		if (!trimmed) continue;
		try {
			results.push(JSON.parse(trimmed) as T);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new Error(`Malformed JSONL in ${path} at line ${i + 1}: ${detail}`);
		}
	}
	return results;
}

function serializeJsonlLines<T>(entries: T[]): string {
	return entries.map((entry) => JSON.stringify(entry)).join("\n");
}

export abstract class BaseStorageBackend implements StorageBackend {
	abstract readonly name: string;
	protected readonly maxRetries = 3;

	abstract readText(path: string): Promise<ReadTextResult | null>;
	abstract writeText(
		path: string,
		content: string,
		message: string,
		expectedSha?: string,
	): Promise<WriteResult>;
	abstract listFiles(dirPath: string): Promise<string[]>;

	async readJson<T>(path: string): Promise<{ data: T; sha?: string } | null> {
		const file = await this.readText(path);
		if (!file) return null;
		let data: T;
		try {
			data = JSON.parse(file.content) as T;
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new Error(`Malformed JSON in ${path}: ${detail}`);
		}
		return { data, sha: file.sha };
	}

	async writeJson<T>(
		path: string,
		data: T,
		message: string,
		expectedSha?: string,
	): Promise<WriteResult> {
		return this.writeText(path, formatJson(data), message, expectedSha);
	}

	async readJsonl<T>(path: string): Promise<T[]> {
		const file = await this.readText(path);
		if (!file) return [];
		return parseJsonl<T>(file.content, path);
	}

	async appendJsonl<T>(
		path: string,
		entries: T[],
		message: string,
	): Promise<{ path: string; appended: number; commitSha?: string }> {
		if (entries.length === 0) {
			return { path, appended: 0 };
		}

		for (let attempt = 0; ; attempt += 1) {
			try {
				const existing = await this.readText(path);
				const existingIds = collectEntryIds<T>(existing?.content ?? "");
				const freshEntries = entries.filter((entry) => {
					const id = readEntryId(entry);
					return id === undefined || !existingIds.has(id);
				});
				if (freshEntries.length === 0) {
					return { path, appended: 0 };
				}

				const block = serializeJsonlLines(freshEntries);
				const prefix =
					existing && existing.content.length > 0
						? existing.content.endsWith("\n")
							? existing.content
							: `${existing.content}\n`
						: "";
				const result = await this.writeText(path, `${prefix}${block}\n`, message, existing?.sha);
				return {
					path,
					appended: freshEntries.length,
					commitSha: result.commitSha,
				};
			} catch (error) {
				if (!isRetryableStorageError(error) || attempt >= this.maxRetries) {
					throw error;
				}
				await waitBeforeRetry(attempt, error);
			}
		}
	}

	async mutateJson<T>(
		path: string,
		message: string,
		mutator: (current: T | null) => T,
	): Promise<{ data: T; commitSha?: string }> {
		for (let attempt = 0; ; attempt += 1) {
			let existing: { data: T; sha?: string } | null;
			try {
				existing = await this.readJson<T>(path);
			} catch (error) {
				// Transient read failures are safe to retry: nothing has been written yet.
				if (error instanceof RetryableStorageError && attempt < this.maxRetries) {
					await waitBeforeRetry(attempt, error);
					continue;
				}
				throw error;
			}

			const nextData = mutator(existing ? existing.data : null);
			try {
				const result = await this.writeJson(path, nextData, message, existing?.sha);
				return {
					data: nextData,
					commitSha: result.commitSha,
				};
			} catch (error) {
				// A conflict means the write did not land, so re-running the mutator
				// against fresh data is safe. Other write failures (5xx/network) may have
				// succeeded server-side; retrying those would re-run a non-idempotent
				// mutator and duplicate the change, so surface them instead.
				if (error instanceof StorageConflictError && attempt < this.maxRetries) {
					await waitBeforeRetry(attempt, error);
					continue;
				}
				throw error;
			}
		}
	}
}
