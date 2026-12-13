import {
	BaseStorageBackend,
	RetryableStorageError,
	StorageConflictError,
	type ReadTextResult,
	type WriteResult,
} from "./interface.ts";

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function isRetryableStatus(status: number): boolean {
	return RETRYABLE_STATUSES.has(status);
}

function retryAfterMs(response: Response): number | undefined {
	const header = response.headers.get("retry-after");
	if (!header) return undefined;
	const seconds = Number(header);
	if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
	const date = Date.parse(header);
	if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
	return undefined;
}

function responseMessage(body: string): string | undefined {
	try {
		const parsed = JSON.parse(body) as { message?: unknown };
		return typeof parsed.message === "string" ? parsed.message : undefined;
	} catch {
		return undefined;
	}
}

function isShaConflictMessage(message: string | undefined): boolean {
	if (!message) return false;
	return /sha/i.test(message) && /(match|supplied|conflict)/i.test(message);
}

export interface GitHubStorageOptions {
	repo: string;
	token: string;
	branch?: string;
	apiBaseUrl?: string;
	fetchImpl?: typeof fetch;
}

interface GitHubFileResponse {
	type: string;
	sha: string;
	content?: string;
	encoding?: string;
}

interface GitHubDirEntry {
	name: string;
	path: string;
	type: string;
}

interface GitHubPutResponse {
	content?: { sha?: string };
	commit?: { sha?: string };
}

export function encodeUtf8ToBase64(text: string): string {
	const bytes = new TextEncoder().encode(text);
	const chunkSize = 0x8000;
	let binary = "";
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const slice = bytes.subarray(i, i + chunkSize);
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary);
}

export function decodeBase64ToUtf8(base64: string): string {
	const clean = base64.replace(/\s+/g, "");
	const binary = atob(clean);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		bytes[i] = binary.charCodeAt(i);
	}
	return new TextDecoder().decode(bytes);
}

function encodeRepoPath(filePath: string): string {
	return filePath
		.replace(/^\/+|\/+$/g, "")
		.split("/")
		.filter(Boolean)
		.map((segment) => encodeURIComponent(segment))
		.join("/");
}

export class GitHubStorageBackend extends BaseStorageBackend {
	readonly name = "github";
	private readonly owner: string;
	private readonly repoName: string;
	private readonly branch: string;
	private readonly token: string;
	private readonly apiBaseUrl: string;
	private readonly fetchImpl: typeof fetch;

	constructor(options: GitHubStorageOptions) {
		super();
		const parts = options.repo.trim().split("/");
		if (parts.length !== 2 || !parts[0] || !parts[1]) {
			throw new Error(
				`Invalid GITHUB_REPO "${options.repo}". Expected "owner/repo" (e.g. "example-user/open-personal-fitness").`,
			);
		}
		this.owner = parts[0];
		this.repoName = parts[1];
		this.branch = options.branch?.trim() || "main";
		this.token = options.token;
		this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
		this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
	}

	private buildUrl(repoPath: string, withRef = false): string {
		const encoded = encodeRepoPath(repoPath);
		const base = `${this.apiBaseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repoName)}/contents/${encoded}`;
		return withRef ? `${base}?ref=${encodeURIComponent(this.branch)}` : base;
	}

	private headers(): Record<string, string> {
		return {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${this.token}`,
			"User-Agent": "fitness-os-mcp/1.0",
			"X-GitHub-Api-Version": "2022-11-28",
		};
	}

	private async fetchOnce(url: string, init: RequestInit, label: string): Promise<Response> {
		try {
			return await this.fetchImpl(url, init);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new RetryableStorageError(`${label} network error: ${detail}`);
		}
	}

	private async readRawContent(url: string, path: string): Promise<string> {
		const response = await this.fetchOnce(
			url,
			{
				method: "GET",
				headers: { ...this.headers(), Accept: "application/vnd.github.raw" },
			},
			`GitHub raw GET ${path}`,
		);

		if (isRetryableStatus(response.status)) {
			const body = await response.text();
			throw new RetryableStorageError(
				`GitHub raw GET ${path} failed (${response.status}): ${body.slice(0, 300)}`,
				retryAfterMs(response),
			);
		}
		if (!response.ok) {
			const body = await response.text();
			throw new Error(`GitHub raw GET ${path} failed (${response.status}): ${body.slice(0, 300)}`);
		}
		return response.text();
	}

	async readText(path: string): Promise<ReadTextResult | null> {
		const url = this.buildUrl(path, true);
		const response = await this.fetchOnce(
			url,
			{ method: "GET", headers: this.headers() },
			`GitHub GET ${path}`,
		);

		if (response.status === 404) {
			return null;
		}
		if (isRetryableStatus(response.status)) {
			const body = await response.text();
			throw new RetryableStorageError(
				`GitHub GET ${path} failed (${response.status}): ${body.slice(0, 300)}`,
				retryAfterMs(response),
			);
		}
		if (!response.ok) {
			const body = await response.text();
			throw new Error(`GitHub GET ${path} failed (${response.status}): ${body.slice(0, 300)}`);
		}

		const json = (await response.json()) as GitHubFileResponse;
		if (json.type !== "file") {
			throw new Error(`Expected file at ${path}, got ${json.type}`);
		}
		const content =
			json.encoding === "base64" && typeof json.content === "string"
				? decodeBase64ToUtf8(json.content)
				: await this.readRawContent(url, path);

		return {
			content,
			sha: json.sha,
		};
	}

	async writeText(
		path: string,
		content: string,
		message: string,
		expectedSha?: string,
	): Promise<WriteResult> {
		const payload: Record<string, string> = {
			message,
			content: encodeUtf8ToBase64(content),
			branch: this.branch,
		};
		if (expectedSha) {
			payload.sha = expectedSha;
		}

		const response = await this.fetchOnce(
			this.buildUrl(path, false),
			{
				method: "PUT",
				headers: {
					...this.headers(),
					"Content-Type": "application/json",
				},
				body: JSON.stringify(payload),
			},
			`GitHub PUT ${path}`,
		);

		if (response.status === 409) {
			const body = await response.text();
			throw new StorageConflictError(`GitHub conflict writing ${path}: ${body.slice(0, 200)}`);
		}
		if (response.status === 422) {
			const body = await response.text();
			const message = responseMessage(body);
			if (isShaConflictMessage(message)) {
				throw new StorageConflictError(`GitHub SHA mismatch writing ${path}: ${message}`);
			}
			throw new Error(`GitHub PUT ${path} validation failed (422): ${body.slice(0, 300)}`);
		}
		if (isRetryableStatus(response.status)) {
			const body = await response.text();
			throw new RetryableStorageError(
				`GitHub PUT ${path} failed (${response.status}): ${body.slice(0, 300)}`,
				retryAfterMs(response),
			);
		}
		if (!response.ok) {
			const body = await response.text();
			throw new Error(`GitHub PUT ${path} failed (${response.status}): ${body.slice(0, 300)}`);
		}

		const json = (await response.json()) as GitHubPutResponse;
		return {
			path,
			sha: json.content?.sha,
			commitSha: json.commit?.sha,
		};
	}

	async listFiles(dirPath: string): Promise<string[]> {
		const response = await this.fetchOnce(
			this.buildUrl(dirPath, true),
			{ method: "GET", headers: this.headers() },
			`GitHub listFiles(${dirPath})`,
		);

		if (response.status === 404) {
			return [];
		}
		if (isRetryableStatus(response.status)) {
			const body = await response.text();
			throw new RetryableStorageError(
				`GitHub listFiles(${dirPath}) failed (${response.status}): ${body.slice(0, 300)}`,
				retryAfterMs(response),
			);
		}
		if (!response.ok) {
			const body = await response.text();
			throw new Error(
				`GitHub listFiles(${dirPath}) failed (${response.status}): ${body.slice(0, 300)}`,
			);
		}

		const json = (await response.json()) as GitHubDirEntry[] | GitHubDirEntry;
		if (!Array.isArray(json)) return [];

		return json
			.filter((item) => item.type === "file" && !item.name.startsWith("."))
			.map((item) => item.path)
			.toSorted();
	}
}
