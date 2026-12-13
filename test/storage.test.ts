import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
	GitHubStorageBackend,
	decodeBase64ToUtf8,
	encodeUtf8ToBase64,
} from "../src/storage/github.ts";
import { StorageConflictError } from "../src/storage/interface.ts";
import { LocalStorageBackend } from "../src/storage/local.ts";
import { MemoryStorageBackend } from "../src/storage/memory.ts";

describe("GitHubStorageBackend", () => {
	it("round-trips UTF-8 text with Chinese characters and symbols via base64", () => {
		const sample = 'Low Incline Smith (15°) — 一碗牛肉面 680 kcal 💪\n{"ok":true}\n';
		const encoded = encodeUtf8ToBase64(sample);
		// Simulate GitHub inserting newlines every 60 chars
		const withLineBreaks = encoded.match(/.{1,60}/g)?.join("\n") ?? encoded;
		expect(decodeBase64ToUtf8(withLineBreaks)).toBe(sample);
	});

	it("retries appendJsonl automatically on HTTP 409 SHA conflict", async () => {
		const store = new Map<string, { content: string; sha: string }>();
		store.set("logs/workouts/2026-12.jsonl", {
			content: '{"id":"wk_1"}\n',
			sha: "sha_v1",
		});

		let putCalls = 0;
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = init?.method ?? "GET";
			const pathMatch = /\/contents\/([^?]+)/.exec(url);
			const repoPath = pathMatch ? decodeURIComponent(pathMatch[1]) : "";

			if (method === "GET") {
				const entry = store.get(repoPath);
				if (!entry) return new Response("Not Found", { status: 404 });
				return Response.json({
					type: "file",
					sha: entry.sha,
					encoding: "base64",
					content: encodeUtf8ToBase64(entry.content),
				});
			}

			if (method === "PUT") {
				putCalls += 1;
				const rawBody = typeof init?.body === "string" ? init.body : "";
				const body = JSON.parse(rawBody) as {
					content: string;
					sha?: string;
					message: string;
				};
				// Simulate a concurrent write landing before our first PUT
				if (putCalls === 1) {
					store.set(repoPath, {
						content: '{"id":"wk_1"}\n{"id":"wk_concurrent"}\n',
						sha: "sha_v2",
					});
					return new Response('{"message":"sha does not match"}', { status: 409 });
				}
				const existing = store.get(repoPath);
				if (existing && body.sha !== existing.sha) {
					return new Response('{"message":"sha conflict"}', { status: 409 });
				}
				const nextSha = `sha_v${putCalls + 2}`;
				store.set(repoPath, {
					content: decodeBase64ToUtf8(body.content),
					sha: nextSha,
				});
				return Response.json({
					content: { sha: nextSha },
					commit: { sha: `commit_${putCalls}` },
				});
			}

			return new Response("Method Not Allowed", { status: 405 });
		};

		const backend = new GitHubStorageBackend({
			repo: "example-user/open-personal-fitness",
			token: "test-token",
			branch: "main",
			fetchImpl: mockFetch,
		});

		const result = await backend.appendJsonl(
			"logs/workouts/2026-12.jsonl",
			[{ id: "wk_2", notes: "史密斯上斜卧推" }],
			"log(workout): PUSH A",
		);

		expect(putCalls).toBe(2);
		expect(result.appended).toBe(1);
		expect(result.commitSha).toBe("commit_2");

		const rows = await backend.readJsonl<{ id: string; notes?: string }>(
			"logs/workouts/2026-12.jsonl",
		);
		expect(rows).toEqual([
			{ id: "wk_1" },
			{ id: "wk_concurrent" },
			{ id: "wk_2", notes: "史密斯上斜卧推" },
		]);
	});

	it("does not retry a mutateJson write that may have already landed", async () => {
		let putCalls = 0;
		const mockFetch: typeof fetch = async (_input, init) => {
			const method = init?.method ?? "GET";
			if (method === "GET") {
				return Response.json({
					type: "file",
					sha: "sha_v1",
					encoding: "base64",
					content: encodeUtf8ToBase64('{"count":1}'),
				});
			}
			putCalls += 1;
			return new Response("upstream boom", { status: 503 });
		};
		const backend = new GitHubStorageBackend({ repo: "o/r", token: "t", fetchImpl: mockFetch });

		await expect(
			backend.mutateJson<{ count: number }>("config/test.json", "inc", (cur) => ({
				count: (cur?.count ?? 0) + 1,
			})),
		).rejects.toThrow(/503/);
		// A 5xx on write may have succeeded server-side; retrying a non-idempotent
		// mutator would duplicate the change.
		expect(putCalls).toBe(1);
	});

	it("retries mutateJson when the read fails transiently", async () => {
		let getCalls = 0;
		let putCalls = 0;
		const mockFetch: typeof fetch = async (_input, init) => {
			const method = init?.method ?? "GET";
			if (method === "GET") {
				getCalls += 1;
				if (getCalls === 1) return new Response("boom", { status: 503 });
				return new Response("Not Found", { status: 404 });
			}
			putCalls += 1;
			return Response.json({ content: { sha: "s" }, commit: { sha: "c" } });
		};
		const backend = new GitHubStorageBackend({ repo: "o/r", token: "t", fetchImpl: mockFetch });

		const result = await backend.mutateJson<{ count: number }>("config/test.json", "init", () => ({
			count: 1,
		}));
		expect(getCalls).toBe(2);
		expect(putCalls).toBe(1);
		expect(result.data.count).toBe(1);
	});

	it("returns empty arrays for 404 JSONL files and missing directories", async () => {
		const mockFetch: typeof fetch = async () => new Response("Not Found", { status: 404 });
		const backend = new GitHubStorageBackend({
			repo: "example-user/open-personal-fitness",
			token: "test-token",
			fetchImpl: mockFetch,
		});

		expect(await backend.readJsonl("logs/workouts/2026-12.jsonl")).toEqual([]);
		expect(await backend.listFiles("logs/workouts")).toEqual([]);
	});

	it("supports mutateJson and listFiles in MemoryStorageBackend", async () => {
		const mem = new MemoryStorageBackend();
		await mem.appendJsonl("logs/body/2026.jsonl", [{ date: "2026-12-12", weight_kg: 80.0 }], "log");
		await mem.writeText("logs/body/.gitkeep", "", "keep");

		const files = await mem.listFiles("logs/body");
		expect(files).toEqual(["logs/body/2026.jsonl"]);

		const mutated = await mem.mutateJson<{ count: number }>("config/test.json", "inc", (cur) => ({
			count: (cur?.count ?? 0) + 1,
		}));
		expect(mutated.data.count).toBe(1);
	});
});

describe("appendJsonl idempotency", () => {
	it("skips entries whose string id already exists", async () => {
		const mem = new MemoryStorageBackend({ "logs/test.jsonl": '{"id":"abc","n":1}\n' });

		const result = await mem.appendJsonl(
			"logs/test.jsonl",
			[
				{ id: "abc", n: 2 },
				{ id: "def", n: 3 },
			],
			"append",
		);

		expect(result.appended).toBe(1);
		expect(await mem.readJsonl("logs/test.jsonl")).toEqual([
			{ id: "abc", n: 1 },
			{ id: "def", n: 3 },
		]);
	});

	it("does not write when every entry is already present", async () => {
		const mem = new MemoryStorageBackend({ "logs/test.jsonl": '{"id":"abc"}\n' });
		const commitsBefore = mem.commits.length;

		const result = await mem.appendJsonl("logs/test.jsonl", [{ id: "abc" }], "append");

		expect(result.appended).toBe(0);
		expect(mem.commits.length).toBe(commitsBefore);
	});

	it("still appends entries without a string id", async () => {
		const mem = new MemoryStorageBackend({ "logs/test.jsonl": '{"id":"abc"}\n' });

		const result = await mem.appendJsonl(
			"logs/test.jsonl",
			[{ id: "abc" }, { date: "2026-12-12" }],
			"append",
		);

		expect(result.appended).toBe(1);
		expect(await mem.readJsonl("logs/test.jsonl")).toEqual([{ id: "abc" }, { date: "2026-12-12" }]);
	});
});

describe("GitHubStorageBackend large files and retries", () => {
	it("falls back to the raw media type when the Contents API omits content", async () => {
		const rawText = `${"x".repeat(1024)}\nsecond line\n`;
		let calls = 0;

		const mockFetch: typeof fetch = async (_input, init) => {
			calls += 1;
			const headers = init?.headers as Record<string, string> | undefined;
			if (headers?.Accept === "application/vnd.github.raw") {
				return new Response(rawText, { status: 200 });
			}
			return Response.json({
				type: "file",
				sha: "sha_big",
				encoding: "none",
				content: "",
			});
		};

		const backend = new GitHubStorageBackend({
			repo: "example-user/open-personal-fitness",
			token: "test-token",
			fetchImpl: mockFetch,
		});

		const file = await backend.readText("logs/workouts/big.jsonl");

		expect(calls).toBe(2);
		expect(file).toEqual({ content: rawText, sha: "sha_big" });
	});

	it("treats an empty base64 file as valid empty content", async () => {
		const mockFetch: typeof fetch = async () =>
			Response.json({ type: "file", sha: "sha_empty", encoding: "base64", content: "" });
		const backend = new GitHubStorageBackend({
			repo: "example-user/open-personal-fitness",
			token: "test-token",
			fetchImpl: mockFetch,
		});

		expect(await backend.readText("logs/empty.jsonl")).toEqual({
			content: "",
			sha: "sha_empty",
		});
	});

	it("retries appendJsonl after transient 429 and 503 responses", async () => {
		for (const status of [429, 503]) {
			let getCalls = 0;
			const mockFetch: typeof fetch = async (_input, init) => {
				if ((init?.method ?? "GET") === "GET") {
					getCalls += 1;
					if (getCalls === 1) {
						return new Response("transient", { status });
					}
					return new Response("Not Found", { status: 404 });
				}
				return Response.json({
					content: { sha: "sha_written" },
					commit: { sha: "commit_written" },
				});
			};
			const backend = new GitHubStorageBackend({
				repo: "example-user/open-personal-fitness",
				token: "test-token",
				fetchImpl: mockFetch,
			});

			const result = await backend.appendJsonl(
				"logs/workouts/2026-12.jsonl",
				[{ id: "wk_2" }],
				"append",
			);

			expect(getCalls).toBe(2);
			expect(result.appended).toBe(1);
			expect(result.commitSha).toBe("commit_written");
		}
	});
});

describe("LocalStorageBackend compare-and-swap", () => {
	it("computes content SHA-256 and rejects stale writes", async () => {
		const dir = await mkdtemp(join(tmpdir(), "fitness-storage-"));
		try {
			const backend = new LocalStorageBackend(dir);
			const first = await backend.writeText("data/config.json", '{"a":1}\n', "init");
			expect(first.sha).toMatch(/^[0-9a-f]{64}$/);

			const current = await backend.readText("data/config.json");
			expect(current?.sha).toBe(first.sha);

			await expect(
				backend.writeText("data/config.json", '{"a":2}\n', "stale", "deadbeef"),
			).rejects.toBeInstanceOf(StorageConflictError);

			const updated = await backend.writeText("data/config.json", '{"a":2}\n', "cas", current?.sha);
			expect(updated.sha).not.toBe(first.sha);
			expect((await backend.readText("data/config.json"))?.content).toBe('{"a":2}\n');

			await expect(
				backend.writeText("data/config.json", '{"a":3}\n', "stale again", current?.sha),
			).rejects.toBeInstanceOf(StorageConflictError);

			await expect(
				backend.writeText("data/missing.json", "x", "missing file", first.sha),
			).rejects.toBeInstanceOf(StorageConflictError);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
