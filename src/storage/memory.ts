import {
	BaseStorageBackend,
	StorageConflictError,
	type ReadTextResult,
	type WriteResult,
} from "./interface.ts";

interface StoredFile {
	content: string;
	sha: string;
}

export class MemoryStorageBackend extends BaseStorageBackend {
	readonly name = "memory";
	private readonly files = new Map<string, StoredFile>();
	private counter = 0;
	readonly commits: Array<{ path: string; message: string; sha: string }> = [];

	constructor(initialFiles?: Record<string, string>) {
		super();
		if (initialFiles) {
			for (const [path, content] of Object.entries(initialFiles)) {
				this.counter += 1;
				this.files.set(normalizePath(path), {
					content,
					sha: `mem-sha-${this.counter}`,
				});
			}
		}
	}

	async readText(path: string): Promise<ReadTextResult | null> {
		const entry = this.files.get(normalizePath(path));
		if (!entry) return null;
		return { content: entry.content, sha: entry.sha };
	}

	async writeText(
		path: string,
		content: string,
		message: string,
		expectedSha?: string,
	): Promise<WriteResult> {
		const key = normalizePath(path);
		const existing = this.files.get(key);
		if (existing && expectedSha !== existing.sha) {
			throw new StorageConflictError(
				`SHA mismatch for ${key}: expected ${expectedSha ?? "none"}, got ${existing.sha}`,
			);
		}
		if (!existing && expectedSha) {
			throw new StorageConflictError(`File ${key} does not exist, cannot match sha ${expectedSha}`);
		}
		this.counter += 1;
		const sha = `mem-sha-${this.counter}`;
		const commitSha = `mem-commit-${this.counter}`;
		this.files.set(key, { content, sha });
		this.commits.push({ path: key, message, sha: commitSha });
		return { path: key, sha, commitSha };
	}

	async listFiles(dirPath: string): Promise<string[]> {
		const prefix = `${normalizePath(dirPath)}/`;
		const matches: string[] = [];
		for (const key of this.files.keys()) {
			if (key.startsWith(prefix)) {
				const rest = key.slice(prefix.length);
				if (!rest.includes("/") && !rest.startsWith(".")) {
					matches.push(key);
				}
			}
		}
		return matches.toSorted();
	}
}

function normalizePath(p: string): string {
	return p.replace(/^\/+|\/+$/g, "");
}
