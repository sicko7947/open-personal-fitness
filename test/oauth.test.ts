import { describe, expect, it } from "vite-plus/test";
import customFoodsSeed from "./fixtures/custom_foods.json";
import exercisesSeed from "./fixtures/exercises.json";
import routinesSeed from "./fixtures/routines.json";
import targetsSeed from "./fixtures/targets.json";
import { createWorkerHandler } from "../src/index.ts";
import { MemoryStorageBackend } from "../src/storage/memory.ts";

const MASTER_SECRET = "super-secret-mcp-passphrase-123456";
const BASE = "https://fitness-os.example.com";

function makeHandler() {
	const storage = new MemoryStorageBackend({
		"config/exercises.json": JSON.stringify(exercisesSeed),
		"config/routines.json": JSON.stringify(routinesSeed),
		"config/targets.json": JSON.stringify(targetsSeed),
		"config/custom_foods.json": JSON.stringify(customFoodsSeed),
	});
	return createWorkerHandler({
		storage,
		now: () => new Date("2026-12-12T08:00:00Z"),
		envOverride: {
			GITHUB_REPO: "example-user/open-personal-fitness",
			GITHUB_BRANCH: "main",
			TIMEZONE: "UTC",
			MCP_AUTH_TOKEN: MASTER_SECRET,
		},
	});
}

async function pkceS256(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	const bytes = new Uint8Array(digest);
	let bin = "";
	for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

type Handler = ReturnType<typeof makeHandler>;

async function registerClient(
	handler: Handler,
	redirectUris: string[],
	authMethod = "none",
): Promise<{ client_id: string; client_secret?: string }> {
	const res = await handler.fetch(
		new Request(`${BASE}/oauth/register`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_name: "Test Client",
				redirect_uris: redirectUris,
				token_endpoint_auth_method: authMethod,
			}),
		}),
	);
	expect(res.status).toBe(201);
	return (await res.json()) as { client_id: string; client_secret?: string };
}

function authorizeGetUrl(params: {
	clientId: string;
	redirectUri: string;
	state?: string;
	scope?: string;
	codeChallenge?: string;
	codeChallengeMethod?: string;
}): string {
	const query = new URLSearchParams({
		response_type: "code",
		client_id: params.clientId,
		redirect_uri: params.redirectUri,
		state: params.state ?? "xyz",
		scope: params.scope ?? "fitness",
	});
	if (params.codeChallenge) query.set("code_challenge", params.codeChallenge);
	if (params.codeChallengeMethod) query.set("code_challenge_method", params.codeChallengeMethod);
	return `${BASE}/oauth/authorize?${query.toString()}`;
}

async function obtainCode(
	handler: Handler,
	clientId: string,
	redirectUri: string,
	verifier: string,
): Promise<{ code: string; challenge: string }> {
	const challenge = await pkceS256(verifier);
	const res = await handler.fetch(
		new Request(`${BASE}/oauth/authorize`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				client_id: clientId,
				redirect_uri: redirectUri,
				state: "xyz",
				scope: "fitness",
				code_challenge: challenge,
				code_challenge_method: "S256",
				passphrase: MASTER_SECRET,
			}).toString(),
		}),
	);
	expect(res.status).toBe(302);
	const code = new URL(res.headers.get("Location") ?? "").searchParams.get("code") ?? "";
	expect(code).toMatch(/^fos_code_/);
	return { code, challenge };
}

async function exchangeToken(handler: Handler, params: Record<string, string>): Promise<Response> {
	return handler.fetch(
		new Request(`${BASE}/oauth/token`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(params).toString(),
		}),
	);
}

describe("OAuth 2.1 + PKCE + DCR for Remote MCP clients (Gemini / Claude / ChatGPT)", () => {
	it("exposes RFC 9728 / RFC 8414 discovery metadata without leaking GitHub details", async () => {
		const handler = makeHandler();

		const unauth = await handler.fetch(
			new Request(`${BASE}/mcp`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
			}),
		);
		expect(unauth.status).toBe(401);
		expect(unauth.headers.get("WWW-Authenticate")).toBe(
			`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"`,
		);

		const prmRes = await handler.fetch(new Request(`${BASE}/.well-known/oauth-protected-resource`));
		expect(prmRes.status).toBe(200);
		const prmText = await prmRes.text();
		expect(prmText).not.toContain("example-user");
		expect(prmText).not.toContain("github");
		const prm = JSON.parse(prmText) as { resource: string; authorization_servers: string[] };
		expect(prm.resource).toBe(`${BASE}/mcp`);
		expect(prm.authorization_servers).toEqual([BASE]);

		const asmRes = await handler.fetch(
			new Request(`${BASE}/.well-known/oauth-authorization-server`),
		);
		expect(asmRes.status).toBe(200);
		const asm = (await asmRes.json()) as {
			authorization_endpoint: string;
			token_endpoint: string;
			registration_endpoint: string;
			code_challenge_methods_supported: string[];
		};
		expect(asm.authorization_endpoint).toBe(`${BASE}/oauth/authorize`);
		expect(asm.token_endpoint).toBe(`${BASE}/oauth/token`);
		expect(asm.registration_endpoint).toBe(`${BASE}/oauth/register`);
		expect(asm.code_challenge_methods_supported).toContain("S256");
	});

	it("completes DCR + PKCE authorization_code + /mcp call + refresh_token renewal", async () => {
		const handler = makeHandler();
		const redirectUri = "https://oauth-redirect.googleusercontent.com/r/test-app";

		// 1. Dynamic Client Registration returns a signed, self-describing client_id.
		const client = await registerClient(handler, [redirectUri], "client_secret_post");
		expect(typeof client.client_id).toBe("string");
		expect(client.client_id.length).toBeGreaterThan(0);
		expect(client.client_secret).toMatch(/^fos_cs_/);

		// 2. PKCE challenge + GET /oauth/authorize
		const verifier = "verifier-random-string-with-sufficient-entropy-0123456789";
		const challenge = await pkceS256(verifier);

		const authFormRes = await handler.fetch(
			new Request(
				authorizeGetUrl({
					clientId: client.client_id,
					redirectUri,
					codeChallenge: challenge,
					codeChallengeMethod: "S256",
				}),
			),
		);
		expect(authFormRes.status).toBe(200);
		const html = await authFormRes.text();
		expect(html).toContain("Authorize Fitness OS");
		expect(html).toContain("Only approve if you recognize this client and redirect host.");
		expect(html).not.toContain("example-user");

		// 3. Wrong passphrase rejected
		const wrongPost = await handler.fetch(
			new Request(`${BASE}/oauth/authorize`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					client_id: client.client_id,
					redirect_uri: redirectUri,
					state: "xyz",
					scope: "fitness",
					code_challenge: challenge,
					code_challenge_method: "S256",
					passphrase: "wrong-password",
				}).toString(),
			}),
		);
		expect(wrongPost.status).toBe(401);

		// 4. Correct passphrase redirects with signed auth code
		const { code } = await obtainCode(handler, client.client_id, redirectUri, verifier);

		// 5. Wrong PKCE verifier rejected
		const badVerifierRes = await exchangeToken(handler, {
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: client.client_id,
			client_secret: client.client_secret ?? "",
			code_verifier: "wrong-verifier",
		});
		expect(badVerifierRes.status).toBe(400);

		// 6. Correct PKCE verifier + DCR client_secret issues tokens
		const tokenRes = await exchangeToken(handler, {
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: client.client_id,
			client_secret: client.client_secret ?? "",
			code_verifier: verifier,
		});
		expect(tokenRes.status).toBe(200);
		const tokens = (await tokenRes.json()) as {
			access_token: string;
			refresh_token: string;
			token_type: string;
		};
		expect(tokens.token_type).toBe("Bearer");
		expect(tokens.access_token).toMatch(/^fos_at_/);
		expect(tokens.refresh_token).toMatch(/^fos_rt_/);

		// 7. Auth code and refresh token cannot be used as access tokens
		for (const nonAccess of [code, tokens.refresh_token]) {
			const rejected = await handler.fetch(
				new Request(`${BASE}/mcp`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json, text/event-stream",
						Authorization: `Bearer ${nonAccess}`,
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
				}),
			);
			expect(rejected.status).toBe(401);
		}

		// 8. Access token works on /mcp
		const mcpRes = await handler.fetch(
			new Request(`${BASE}/mcp`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					Authorization: `Bearer ${tokens.access_token}`,
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
			}),
		);
		expect(mcpRes.status).toBe(200);

		// 9. Refresh token issues a fresh access token
		const refreshRes = await exchangeToken(handler, {
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token,
			client_id: client.client_id,
			client_secret: client.client_secret ?? "",
		});
		expect(refreshRes.status).toBe(200);
		const refreshed = (await refreshRes.json()) as { access_token: string };
		expect(refreshed.access_token).toMatch(/^fos_at_/);
	});

	it("requires a DCR-registered client and validates its client_secret", async () => {
		const handler = makeHandler();
		const redirectUri = "https://oauth-redirect.googleusercontent.com/r/static-app";

		// Unsafe redirect URIs are rejected at registration.
		const badReg = await handler.fetch(
			new Request(`${BASE}/oauth/register`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ redirect_uris: ["javascript:alert(1)"] }),
			}),
		);
		expect(badReg.status).toBe(400);

		// Arbitrary / unregistered client IDs are rejected at authorize.
		const forgedGet = await handler.fetch(
			new Request(
				authorizeGetUrl({
					clientId: "fitness-os",
					redirectUri,
					codeChallenge: await pkceS256("some-verifier"),
					codeChallengeMethod: "S256",
				}),
			),
		);
		expect(forgedGet.status).toBe(400);

		// Register a confidential client, then complete the flow with Basic auth.
		const client = await registerClient(handler, [redirectUri], "client_secret_post");
		const verifier = "static-flow-verifier-with-sufficient-entropy-0123456789";
		const { code } = await obtainCode(handler, client.client_id, redirectUri, verifier);

		const goodRes = await handler.fetch(
			new Request(`${BASE}/oauth/token`, {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					Authorization: `Basic ${btoa(`${client.client_id}:${client.client_secret ?? ""}`)}`,
				},
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code,
					redirect_uri: redirectUri,
					code_verifier: verifier,
				}).toString(),
			}),
		);
		expect(goodRes.status).toBe(200);

		// An arbitrary client_id at the token endpoint is rejected.
		const forgedClientRes = await exchangeToken(handler, {
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: "fitness-os",
			code_verifier: verifier,
		});
		expect(forgedClientRes.status).toBe(400);

		// A wrong client_secret is rejected for a confidential client.
		const wrongSecretRes = await exchangeToken(handler, {
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: client.client_id,
			client_secret: "fos_cs_wrong",
			code_verifier: verifier,
		});
		expect(wrongSecretRes.status).toBe(401);
	});

	it("rejects authorize GET without a PKCE code_challenge", async () => {
		const handler = makeHandler();
		const redirectUri = "https://oauth-redirect.googleusercontent.com/r/no-pkce";
		const client = await registerClient(handler, [redirectUri]);

		const res = await handler.fetch(
			new Request(
				authorizeGetUrl({
					clientId: client.client_id,
					redirectUri,
					codeChallengeMethod: "S256",
				}),
			),
		);
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toBe("invalid_request");
	});

	it("rejects authorize GET when redirect_uri is not registered", async () => {
		const handler = makeHandler();
		const client = await registerClient(handler, ["https://allowed.example.com/callback"]);

		const res = await handler.fetch(
			new Request(
				authorizeGetUrl({
					clientId: client.client_id,
					redirectUri: "https://attacker.example.com/callback",
					codeChallenge: await pkceS256("verifier-with-enough-entropy-0123456789"),
					codeChallengeMethod: "S256",
				}),
			),
		);
		expect(res.status).toBe(400);
	});

	it("rejects authorize GET with an arbitrary or forged client_id", async () => {
		const handler = makeHandler();
		const redirectUri = "https://oauth-redirect.googleusercontent.com/r/forged";
		const challenge = await pkceS256("verifier-with-enough-entropy-0123456789");

		for (const clientId of ["fitness-os", "fos_cli_forged.signature"]) {
			const res = await handler.fetch(
				new Request(
					authorizeGetUrl({
						clientId,
						redirectUri,
						codeChallenge: challenge,
						codeChallengeMethod: "S256",
					}),
				),
			);
			expect(res.status).toBe(400);
		}
	});

	it("rejects token exchange when redirect_uri does not match", async () => {
		const handler = makeHandler();
		const redirectUri = "https://oauth-redirect.googleusercontent.com/r/match";
		const client = await registerClient(handler, [redirectUri]);
		const verifier = "redirect-mismatch-verifier-0123456789";
		const { code } = await obtainCode(handler, client.client_id, redirectUri, verifier);

		const res = await exchangeToken(handler, {
			grant_type: "authorization_code",
			code,
			redirect_uri: "https://oauth-redirect.googleusercontent.com/r/other",
			client_id: client.client_id,
			code_verifier: verifier,
		});
		expect(res.status).toBe(400);
	});

	it("rejects token exchange when code_verifier is missing", async () => {
		const handler = makeHandler();
		const redirectUri = "https://oauth-redirect.googleusercontent.com/r/missing-verifier";
		const client = await registerClient(handler, [redirectUri]);
		const verifier = "missing-verifier-flow-0123456789";
		const { code } = await obtainCode(handler, client.client_id, redirectUri, verifier);

		const res = await exchangeToken(handler, {
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: client.client_id,
		});
		expect(res.status).toBe(400);
	});

	it("rejects cross-origin POST /oauth/authorize", async () => {
		const handler = makeHandler();
		const redirectUri = "https://oauth-redirect.googleusercontent.com/r/cross-origin";
		const client = await registerClient(handler, [redirectUri]);
		const challenge = await pkceS256("cross-origin-verifier-0123456789");

		const res = await handler.fetch(
			new Request(`${BASE}/oauth/authorize`, {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					Origin: "https://evil.example.com",
				},
				body: new URLSearchParams({
					client_id: client.client_id,
					redirect_uri: redirectUri,
					state: "xyz",
					scope: "fitness",
					code_challenge: challenge,
					code_challenge_method: "S256",
					passphrase: MASTER_SECRET,
				}).toString(),
			}),
		);
		expect(res.status).toBe(403);
	});
});
