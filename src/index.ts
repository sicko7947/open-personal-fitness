import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { env } from "cloudflare:workers";
import { handleOAuthRequest, verifyBearerToken } from "./auth/oauth.ts";
import { createFitnessMcpServer } from "./mcp/server.ts";
import { GitHubStorageBackend } from "./storage/github.ts";
import type { StorageBackend } from "./storage/interface.ts";

export interface WorkerRuntimeEnv {
	GITHUB_REPO?: string;
	GITHUB_BRANCH?: string;
	TIMEZONE?: string;
	GITHUB_TOKEN?: string;
	MCP_AUTH_TOKEN?: string;
	CONSENT_PASSWORD?: string;
}

export interface WorkerHandlerDeps {
	storage?: StorageBackend;
	fetchImpl?: typeof fetch;
	now?: () => Date;
	envOverride?: WorkerRuntimeEnv;
}

const CORS_HEADERS: Record<string, string> = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "POST, OPTIONS",
	"Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, x-api-key",
	"Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
};

const SECURITY_HEADERS: Record<string, string> = {
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
};

const OAUTH_BODY_LIMIT_BYTES = 16 * 1024;
const MCP_BODY_LIMIT_BYTES = 1024 * 1024;

function bodyLimitFor(pathname: string): number | null {
	if (pathname.startsWith("/oauth/")) return OAUTH_BODY_LIMIT_BYTES;
	if (pathname === "/mcp") return MCP_BODY_LIMIT_BYTES;
	return null;
}

function exceedsBodyLimit(request: Request, limit: number): boolean {
	const raw = request.headers.get("content-length");
	if (!raw) return false;
	const length = Number(raw);
	return Number.isFinite(length) && length > limit;
}

function withCors(response: Response): Response {
	const headers = new Headers(response.headers);
	for (const [key, value] of Object.entries({ ...SECURITY_HEADERS, ...CORS_HEADERS })) {
		headers.set(key, value);
	}
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

function jsonResponse(
	body: unknown,
	status = 200,
	extraHeaders?: Record<string, string>,
): Response {
	return withCors(
		new Response(JSON.stringify(body, null, 2), {
			status,
			headers: {
				"Content-Type": "application/json; charset=utf-8",
				"Cache-Control": "no-store",
				...extraHeaders,
			},
		}),
	);
}

function extractRequestToken(request: Request): string | null {
	const authHeader = request.headers.get("Authorization");
	if (authHeader) {
		const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
		if (match) return match[1].trim();
	}
	const apiKey = request.headers.get("x-api-key");
	if (apiKey?.trim()) return apiKey.trim();
	return null;
}

export function createWorkerHandler(deps: WorkerHandlerDeps = {}) {
	async function handle(request: Request): Promise<Response> {
		if (request.method === "OPTIONS") {
			return withCors(new Response(null, { status: 204 }));
		}

		const runtimeEnv: WorkerRuntimeEnv = deps.envOverride ?? (env as WorkerRuntimeEnv);
		const url = new URL(request.url);
		const bodyLimit = bodyLimitFor(url.pathname);
		if (bodyLimit !== null && exceedsBodyLimit(request, bodyLimit)) {
			return jsonResponse({ error: "Payload too large." }, 413);
		}
		const repo = runtimeEnv.GITHUB_REPO?.trim();
		const branch = runtimeEnv.GITHUB_BRANCH || "main";
		const timezone = runtimeEnv.TIMEZONE || "UTC";
		const nowSec = Math.floor((deps.now ? deps.now() : new Date()).getTime() / 1000);
		const consentSecret = runtimeEnv.CONSENT_PASSWORD?.trim() || runtimeEnv.MCP_AUTH_TOKEN;

		if (url.pathname === "/health" && request.method === "GET") {
			return jsonResponse({ status: "ok" });
		}

		// OAuth 2.1 + PKCE + DCR endpoints for Gemini, Claude, ChatGPT remote MCP clients
		const oauthRes = await handleOAuthRequest(
			request,
			runtimeEnv.MCP_AUTH_TOKEN,
			consentSecret,
			nowSec,
		);
		if (oauthRes) {
			return withCors(oauthRes);
		}

		if (url.pathname === "/mcp") {
			if (request.method !== "POST") {
				return jsonResponse({ error: "Method not allowed." }, 405, {
					Allow: "POST, OPTIONS",
				});
			}

			const expectedToken = runtimeEnv.MCP_AUTH_TOKEN;
			if (!expectedToken) {
				return jsonResponse(
					{
						error: "Server misconfigured: MCP_AUTH_TOKEN secret is not set.",
					},
					503,
				);
			}

			const providedToken = extractRequestToken(request);
			const authorized = providedToken
				? await verifyBearerToken(providedToken, expectedToken, nowSec)
				: false;
			if (!authorized) {
				return jsonResponse(
					{
						error: "Unauthorized. Authenticate via OAuth 2.1 or `Authorization: Bearer <token>`.",
					},
					401,
					{
						"WWW-Authenticate": `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource"`,
					},
				);
			}

			let storage = deps.storage;
			if (!storage) {
				if (!runtimeEnv.GITHUB_TOKEN || !repo) {
					return jsonResponse(
						{
							error: "Server misconfigured: GITHUB_TOKEN or GITHUB_REPO is not set.",
						},
						503,
					);
				}
				storage = new GitHubStorageBackend({
					repo,
					branch,
					token: runtimeEnv.GITHUB_TOKEN,
					fetchImpl: deps.fetchImpl,
				});
			}

			const mcpServer = createFitnessMcpServer({
				storage,
				timezone,
				fetchImpl: deps.fetchImpl,
				now: deps.now,
			});

			const transport = new WebStandardStreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			});

			await mcpServer.connect(transport);
			try {
				const response = await transport.handleRequest(request);
				return withCors(response);
			} finally {
				await mcpServer.close();
			}
		}

		return jsonResponse({ error: "Not found" }, 404);
	}

	return {
		async fetch(request: Request): Promise<Response> {
			try {
				return await handle(request);
			} catch (error) {
				console.error("[worker] unhandled error", error);
				return jsonResponse({ error: "Internal server error." }, 500);
			}
		},
	} satisfies ExportedHandler;
}

export default createWorkerHandler();
