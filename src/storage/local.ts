import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
	BaseStorageBackend,
	StorageConflictError,
	type ReadTextResult,
	type WriteResult,
} from "./interface.ts";

async function sha256Hex(content: string): Promise<string> {
	const bytes = new TextEncoder().encode(content);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class LocalStorageBackend extends BaseStorageBackend {
	readonly name = "local";
	private readonly rootDir: string;

	constructor(rootDir: string) {
		super();
		this.rootDir = resolve(rootDir);
	}

	private resolveSafe(relPath: string): string {
		const cleaned = relPath.replace(/^\/+/, "");
		const fullPath = resolve(this.rootDir, cleaned);
		if (fullPath !== this.rootDir && !fullPath.startsWith(`${this.rootDir}/`)) {
			throw new Error(`Path escapes repository root: ${relPath}`);
		}
		return fullPath;
	}

	async readText(path: string): Promise<ReadTextResult | null> {
		const fullPath = this.resolveSafe(path);
		try {
			const content = await readFile(fullPath, "utf8");
			return { content, sha: await sha256Hex(content) };
		} catch (error) {
			if (isEnoent(error)) return null;
			throw error;
		}
	}

	async writeText(
		path: string,
		content: string,
		_message: string,
		expectedSha?: string,
	): Promise<WriteResult> {
		const fullPath = this.resolveSafe(path);
		if (expectedSha !== undefined) {
			const existing = await this.readText(path);
			if (!existing || existing.sha !== expectedSha) {
				throw new StorageConflictError(
					`SHA mismatch for ${path}: expected ${expectedSha}, got ${existing?.sha ?? "none"}`,
				);
			}
		}
		await mkdir(dirname(fullPath), { recursive: true });
		await writeFile(fullPath, content, "utf8");
		return { path, sha: await sha256Hex(content) };
	}

	async listFiles(dirPath: string): Promise<string[]> {
		const fullPath = this.resolveSafe(dirPath);
		try {
			const entries = await readdir(fullPath, { withFileTypes: true });
			const cleaned = dirPath.replace(/^\/+|\/+$/g, "");
			return entries
				.filter((entry) => entry.isFile() && !entry.name.startsWith("."))
				.map((entry) => join(cleaned, entry.name).replace(/\\/g, "/"))
				.toSorted();
		} catch (error) {
			if (isEnoent(error)) return [];
			throw error;
		}
	}
}

function isEnoent(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "ENOENT"
	);
}
