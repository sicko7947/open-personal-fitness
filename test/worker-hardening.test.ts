import { describe, expect, it } from "vite-plus/test";
import { createWorkerHandler } from "../src/index.ts";
import { MemoryStorageBackend } from "../src/storage/memory.ts";

function makeHandler() {
	return createWorkerHandler({
		storage: new MemoryStorageBackend(),
		envOverride: {
			GITHUB_REPO: "example-user/open-personal-fitness",
			GITHUB_BRANCH: "main",
			TIMEZONE: "UTC",
			MCP_AUTH_TOKEN: "secret-test-token",
		},
	});
}

describe("Worker hardening", () => {
	it("sets baseline security headers on every response", async () => {
		const handler = makeHandler();
		const res = await handler.fetch(new Request("https://fitness.example.com/health"));
		expect(res.status).toBe(200);
		expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
		expect(res.headers.get("Cache-Control")).toBe("no-store");
	});

	it("rejects an oversized /mcp body before parsing it", async () => {
		const handler = makeHandler();
		const res = await handler.fetch(
			new Request("https://fitness.example.com/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Content-Length": String(2 * 1024 * 1024),
				},
				body: "{}",
			}),
		);
		expect(res.status).toBe(413);
	});

	it("rejects an oversized OAuth body before parsing it", async () => {
		const handler = makeHandler();
		const res = await handler.fetch(
			new Request("https://fitness.example.com/oauth/register", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Content-Length": String(32 * 1024),
				},
				body: "{}",
			}),
		);
		expect(res.status).toBe(413);
	});

	it("rejects non-POST /mcp requests with an Allow header", async () => {
		const handler = makeHandler();
		const res = await handler.fetch(new Request("https://fitness.example.com/mcp"));
		expect(res.status).toBe(405);
		expect(res.headers.get("Allow")).toBe("POST, OPTIONS");
	});
});
