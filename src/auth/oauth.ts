const AUTH_CODE_TTL_SECONDS = 300; // 5 minutes
const ACCESS_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 365; // 1 year

type TokenPurpose = "auth_code" | "access_token" | "refresh_token" | "dcr_secret" | "client_id";

interface ClientIdPayload {
	ru: string[];
	am: string;
	n: string;
}

interface AuthCodePayload {
	cid: string;
	ru: string;
	cc?: string;
	ccm?: string;
	sc: string;
	exp: number;
}

interface AccessTokenPayload {
	cid: string;
	sc: string;
	exp: number;
}

interface RefreshTokenPayload {
	cid: string;
	sc: string;
	exp: number;
}

function bytesToBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 1) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array {
	const padded =
		input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

function timingSafeEqual(a: string, b: string): boolean {
	const enc = new TextEncoder();
	const bytesA = enc.encode(a);
	const bytesB = enc.encode(b);
	const maxLen = Math.max(bytesA.length, bytesB.length);
	let diff = bytesA.length ^ bytesB.length;
	for (let i = 0; i < maxLen; i += 1) {
		diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
	}
	return diff === 0;
}

async function hmacSign(
	masterSecret: string,
	purpose: TokenPurpose,
	data: string,
): Promise<string> {
	const enc = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		enc.encode(`${purpose}:${masterSecret}`),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
	return bytesToBase64Url(new Uint8Array(sig));
}

async function sha256Base64Url(input: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
	return bytesToBase64Url(new Uint8Array(digest));
}

async function mintSignedToken(
	masterSecret: string,
	purpose: Exclude<TokenPurpose, "dcr_secret">,
	prefix: string,
	payload: object,
): Promise<string> {
	const encodedPayload = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
	const sig = await hmacSign(masterSecret, purpose, encodedPayload);
	return `${prefix}${encodedPayload}.${sig}`;
}

async function verifySignedToken<T extends { exp: number }>(
	masterSecret: string,
	purpose: Exclude<TokenPurpose, "dcr_secret">,
	prefix: string,
	token: string,
	nowSec: number,
): Promise<T | null> {
	if (!token.startsWith(prefix)) return null;
	const body = token.slice(prefix.length);
	const dot = body.indexOf(".");
	if (dot <= 0 || dot === body.length - 1) return null;

	const encodedPayload = body.slice(0, dot);
	const providedSig = body.slice(dot + 1);
	const expectedSig = await hmacSign(masterSecret, purpose, encodedPayload);
	if (!timingSafeEqual(providedSig, expectedSig)) return null;

	try {
		const decoded = new TextDecoder().decode(base64UrlToBytes(encodedPayload));
		const parsed = JSON.parse(decoded) as T;
		if (typeof parsed.exp !== "number" || parsed.exp <= nowSec) return null;
		return parsed;
	} catch {
		return null;
	}
}

export async function verifyBearerToken(
	token: string,
	masterSecret: string,
	nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
	if (timingSafeEqual(token, masterSecret)) return true;
	const accessPayload = await verifySignedToken<AccessTokenPayload>(
		masterSecret,
		"access_token",
		"fos_at_",
		token,
		nowSec,
	);
	return accessPayload !== null;
}

function isAllowedRedirectUri(uri: string): boolean {
	try {
		const parsed = new URL(uri);
		if (parsed.protocol === "https:") return true;
		if (
			parsed.protocol === "http:" &&
			(parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
		) {
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

/**
 * Decode and verify a stateless DCR client_id issued by /oauth/register.
 * Returns the embedded registration metadata, or null for unknown/forged IDs.
 */
async function decodeClientId(
	masterSecret: string,
	clientId: string,
): Promise<ClientIdPayload | null> {
	const prefix = "fos_cli_";
	if (!clientId.startsWith(prefix)) return null;
	const body = clientId.slice(prefix.length);
	const dot = body.indexOf(".");
	if (dot <= 0 || dot === body.length - 1) return null;

	const encodedPayload = body.slice(0, dot);
	const providedSig = body.slice(dot + 1);
	const expectedSig = await hmacSign(masterSecret, "client_id", encodedPayload);
	if (!timingSafeEqual(providedSig, expectedSig)) return null;

	try {
		const parsed = JSON.parse(
			new TextDecoder().decode(base64UrlToBytes(encodedPayload)),
		) as Partial<ClientIdPayload>;
		if (
			!parsed ||
			typeof parsed !== "object" ||
			!Array.isArray(parsed.ru) ||
			!parsed.ru.every((uri) => typeof uri === "string") ||
			typeof parsed.am !== "string"
		) {
			return null;
		}
		return { ru: parsed.ru, am: parsed.am, n: typeof parsed.n === "string" ? parsed.n : "" };
	} catch {
		return null;
	}
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function renderAuthorizePage(params: {
	clientId: string;
	redirectUri: string;
	state: string;
	scope: string;
	codeChallenge: string;
	codeChallengeMethod: string;
	error?: string;
}): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Authorize Fitness OS MCP</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0d1117; color: #e6edf3; display: flex; min-height: 100vh; margin: 0; align-items: center; justify-content: center; padding: 20px; }
  .card { width: 100%; max-width: 420px; background: #161b22; border: 1px solid #30363d; border-radius: 14px; padding: 24px; box-sizing: border-box; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 0 0 16px; color: #8b949e; font-size: 14px; line-height: 1.5; }
  .meta { background: #0d1117; border: 1px solid #30363d; border-radius: 8px; padding: 10px 12px; font-size: 13px; margin-bottom: 16px; word-break: break-all; }
  .meta div { margin: 4px 0; }
  .meta span { color: #8b949e; }
  label { display: block; font-size: 13px; margin-bottom: 6px; color: #c9d1d9; }
  input[type="password"] { width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: 8px; border: 1px solid #30363d; background: #0d1117; color: #e6edf3; font-size: 15px; margin-bottom: 14px; }
  button { width: 100%; padding: 11px 14px; border: 0; border-radius: 8px; background: #238636; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
  button:hover { background: #2ea043; }
  .err { background: rgba(248,81,73,0.15); border: 1px solid #f85149; color: #ffb4ae; border-radius: 8px; padding: 10px 12px; font-size: 13px; margin-bottom: 14px; }
  .warn { color: #d29922; font-size: 12px; margin: -4px 0 14px; }
</style>
</head>
<body>
  <main class="card">
    <h1>Authorize Fitness OS</h1>
    <p>Enter your personal MCP passphrase to grant access to this client.</p>
    <div class="meta">
      <div><span>Client:</span> ${escapeHtml(params.clientId)}</div>
      <div><span>Redirect:</span> ${escapeHtml(params.redirectUri)}</div>
      <div><span>Scope:</span> ${escapeHtml(params.scope)}</div>
    </div>
    <p class="warn">Only approve if you recognize this client and redirect host.</p>
    ${params.error ? `<div class="err">${escapeHtml(params.error)}</div>` : ""}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <label for="passphrase">MCP Passphrase</label>
      <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required autofocus />
      <button type="submit">Approve Connection</button>
    </form>
  </main>
</body>
</html>`;
}

function htmlResponse(html: string, status = 200): Response {
	return new Response(html, {
		status,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"X-Frame-Options": "DENY",
			"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
		},
	});
}

function oauthJson(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body, null, 2), {
		status,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
			Pragma: "no-cache",
		},
	});
}

function isSameOriginRequest(request: Request, url: URL): boolean {
	const originHeader = request.headers.get("Origin");
	if (originHeader) return originHeader === url.origin;
	const referer = request.headers.get("Referer");
	if (referer) {
		try {
			return new URL(referer).origin === url.origin;
		} catch {
			return false;
		}
	}
	return true;
}

function extractClientAuth(
	request: Request,
	bodyParams: URLSearchParams,
): { clientId?: string; clientSecret?: string } {
	const auth = request.headers.get("Authorization");
	if (auth && /^Basic\s+/i.test(auth)) {
		try {
			const decoded = atob(auth.replace(/^Basic\s+/i, "").trim());
			const sep = decoded.indexOf(":");
			if (sep >= 0) {
				return {
					clientId: decodeURIComponent(decoded.slice(0, sep)),
					clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
				};
			}
		} catch {
			// Fall through to form body
		}
	}
	return {
		clientId: bodyParams.get("client_id") || undefined,
		clientSecret: bodyParams.get("client_secret") || undefined,
	};
}

export async function handleOAuthRequest(
	request: Request,
	masterSecret: string | undefined,
	consentSecret: string | undefined,
	nowSec = Math.floor(Date.now() / 1000),
): Promise<Response | null> {
	const url = new URL(request.url);
	const origin = url.origin;
	const effectiveConsentSecret = consentSecret?.trim() || masterSecret || "";

	// RFC 9728 OAuth Protected Resource Metadata
	if (
		request.method === "GET" &&
		(url.pathname === "/.well-known/oauth-protected-resource" ||
			url.pathname === "/.well-known/oauth-protected-resource/mcp")
	) {
		return oauthJson({
			resource: `${origin}/mcp`,
			authorization_servers: [origin],
			bearer_methods_supported: ["header"],
			scopes_supported: ["fitness"],
		});
	}

	// RFC 8414 OAuth Authorization Server Metadata
	if (
		request.method === "GET" &&
		(url.pathname === "/.well-known/oauth-authorization-server" ||
			url.pathname === "/.well-known/openid-configuration")
	) {
		return oauthJson({
			issuer: origin,
			authorization_endpoint: `${origin}/oauth/authorize`,
			token_endpoint: `${origin}/oauth/token`,
			registration_endpoint: `${origin}/oauth/register`,
			response_types_supported: ["code"],
			response_modes_supported: ["query"],
			grant_types_supported: ["authorization_code", "refresh_token"],
			code_challenge_methods_supported: ["S256"],
			token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "none"],
			scopes_supported: ["fitness"],
		});
	}

	// RFC 7591 Dynamic Client Registration (stateless)
	if (url.pathname === "/oauth/register" && request.method === "POST") {
		if (!masterSecret) {
			return oauthJson(
				{ error: "server_error", error_description: "Auth secret not configured." },
				503,
			);
		}
		let body: Record<string, unknown>;
		try {
			body = (await request.json()) as Record<string, unknown>;
		} catch {
			return oauthJson(
				{ error: "invalid_client_metadata", error_description: "Invalid JSON body." },
				400,
			);
		}

		const rawUris = body.redirect_uris;
		if (!Array.isArray(rawUris) || rawUris.length === 0) {
			return oauthJson(
				{
					error: "invalid_redirect_uri",
					error_description: "redirect_uris must be a non-empty array.",
				},
				400,
			);
		}
		const redirectUris = rawUris.filter(
			(u): u is string => typeof u === "string" && isAllowedRedirectUri(u),
		);
		if (redirectUris.length !== rawUris.length) {
			return oauthJson(
				{
					error: "invalid_redirect_uri",
					error_description: "All redirect_uris must use https or localhost.",
				},
				400,
			);
		}

		const requestedAuthMethod =
			typeof body.token_endpoint_auth_method === "string"
				? body.token_endpoint_auth_method
				: "none";
		const clientIdPayload: ClientIdPayload = {
			ru: redirectUris,
			am: requestedAuthMethod,
			n: crypto.randomUUID(),
		};
		const encodedClientPayload = bytesToBase64Url(
			new TextEncoder().encode(JSON.stringify(clientIdPayload)),
		);
		const clientIdSig = await hmacSign(masterSecret, "client_id", encodedClientPayload);
		const clientId = `fos_cli_${encodedClientPayload}.${clientIdSig}`;
		const needsSecret = requestedAuthMethod !== "none";
		const clientSecret = needsSecret
			? `fos_cs_${await hmacSign(masterSecret, "dcr_secret", clientId)}`
			: undefined;

		return oauthJson(
			{
				client_id: clientId,
				...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
				client_id_issued_at: nowSec,
				client_name: typeof body.client_name === "string" ? body.client_name : "MCP Client",
				redirect_uris: redirectUris,
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: requestedAuthMethod,
			},
			201,
		);
	}

	// OAuth 2.1 Authorization Endpoint (GET shows passphrase form; POST validates & redirects)
	if (url.pathname === "/oauth/authorize" && request.method === "GET") {
		if (!masterSecret) {
			return oauthJson(
				{ error: "server_error", error_description: "Auth secret not configured." },
				503,
			);
		}
		const responseType = url.searchParams.get("response_type") ?? "";
		const clientId = url.searchParams.get("client_id") ?? "";
		const redirectUri = url.searchParams.get("redirect_uri") ?? "";
		const state = url.searchParams.get("state") ?? "";
		const scope = url.searchParams.get("scope") || "fitness";
		const codeChallenge = url.searchParams.get("code_challenge") ?? "";
		const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "S256";

		if (responseType !== "code") {
			return oauthJson(
				{
					error: "unsupported_response_type",
					error_description: "Only response_type=code is supported.",
				},
				400,
			);
		}
		const clientPayload = clientId ? await decodeClientId(masterSecret, clientId) : null;
		if (!clientPayload) {
			return oauthJson(
				{ error: "invalid_request", error_description: "Unknown or unsigned client_id." },
				400,
			);
		}
		if (!redirectUri || !clientPayload.ru.includes(redirectUri)) {
			return oauthJson(
				{
					error: "invalid_request",
					error_description: "redirect_uri does not match a registered redirect_uri.",
				},
				400,
			);
		}
		if (!codeChallenge || codeChallengeMethod !== "S256") {
			return oauthJson(
				{
					error: "invalid_request",
					error_description: "PKCE with code_challenge_method=S256 is required.",
				},
				400,
			);
		}

		return htmlResponse(
			renderAuthorizePage({
				clientId,
				redirectUri,
				state,
				scope,
				codeChallenge,
				codeChallengeMethod,
			}),
		);
	}

	if (url.pathname === "/oauth/authorize" && request.method === "POST") {
		if (!masterSecret) {
			return oauthJson(
				{ error: "server_error", error_description: "Auth secret not configured." },
				503,
			);
		}
		const formText = await request.text();
		const form = new URLSearchParams(formText);
		const clientId = form.get("client_id") ?? "";
		const redirectUri = form.get("redirect_uri") ?? "";
		const state = form.get("state") ?? "";
		const scope = form.get("scope") || "fitness";
		const codeChallenge = form.get("code_challenge") ?? "";
		const codeChallengeMethod = form.get("code_challenge_method") || "S256";
		const passphrase = (form.get("passphrase") ?? "").trim();

		if (!isSameOriginRequest(request, url)) {
			return oauthJson(
				{ error: "invalid_request", error_description: "Cross-origin authorize request blocked." },
				403,
			);
		}

		const clientPayload = clientId ? await decodeClientId(masterSecret, clientId) : null;
		if (!clientPayload) {
			return oauthJson(
				{ error: "invalid_request", error_description: "Unknown or unsigned client_id." },
				400,
			);
		}
		if (!redirectUri || !clientPayload.ru.includes(redirectUri)) {
			return oauthJson(
				{
					error: "invalid_request",
					error_description: "redirect_uri does not match a registered redirect_uri.",
				},
				400,
			);
		}
		if (!codeChallenge || codeChallengeMethod !== "S256") {
			return oauthJson(
				{
					error: "invalid_request",
					error_description: "PKCE with code_challenge_method=S256 is required.",
				},
				400,
			);
		}

		if (!passphrase || !timingSafeEqual(passphrase, effectiveConsentSecret)) {
			return htmlResponse(
				renderAuthorizePage({
					clientId,
					redirectUri,
					state,
					scope,
					codeChallenge,
					codeChallengeMethod,
					error: "Invalid passphrase. Check your configured MCP passphrase and try again.",
				}),
				401,
			);
		}

		const codePayload: AuthCodePayload = {
			cid: clientId,
			ru: redirectUri,
			cc: codeChallenge,
			ccm: "S256",
			sc: scope,
			exp: nowSec + AUTH_CODE_TTL_SECONDS,
		};
		const code = await mintSignedToken(masterSecret, "auth_code", "fos_code_", codePayload);

		const callbackUrl = new URL(redirectUri);
		callbackUrl.searchParams.set("code", code);
		if (state) callbackUrl.searchParams.set("state", state);

		return new Response(null, {
			status: 302,
			headers: {
				Location: callbackUrl.toString(),
				"Cache-Control": "no-store",
			},
		});
	}

	// OAuth 2.1 Token Endpoint
	if (url.pathname === "/oauth/token" && request.method === "POST") {
		if (!masterSecret) {
			return oauthJson(
				{ error: "server_error", error_description: "Auth secret not configured." },
				503,
			);
		}
		const contentType = request.headers.get("Content-Type") ?? "";
		let params: URLSearchParams;
		if (contentType.includes("application/json")) {
			try {
				const json = (await request.json()) as Record<string, unknown>;
				params = new URLSearchParams();
				for (const [k, v] of Object.entries(json)) {
					if (typeof v === "string") params.set(k, v);
				}
			} catch {
				return oauthJson(
					{ error: "invalid_request", error_description: "Invalid JSON body." },
					400,
				);
			}
		} else {
			params = new URLSearchParams(await request.text());
		}

		const grantType = params.get("grant_type") ?? "";
		const { clientId: authClientId, clientSecret } = extractClientAuth(request, params);

		const verifyClientSecretForClient = async (
			cid: string,
			providedSecret: string | undefined,
		): Promise<boolean> => {
			const cidPayload = await decodeClientId(masterSecret, cid);
			// Unknown or unsigned client_id (e.g. tokens minted before this release):
			// fail closed so a confidential client cannot be downgraded to a public one.
			if (!cidPayload) return false;
			if (cidPayload.am === "none") return true;
			if (!providedSecret) return false;
			const expectedDcr = `fos_cs_${await hmacSign(masterSecret, "dcr_secret", cid)}`;
			return timingSafeEqual(providedSecret, expectedDcr);
		};

		if (grantType === "authorization_code") {
			const code = params.get("code") ?? "";
			const redirectUri = params.get("redirect_uri") ?? "";
			const codeVerifier = params.get("code_verifier") ?? "";

			const payload = await verifySignedToken<AuthCodePayload>(
				masterSecret,
				"auth_code",
				"fos_code_",
				code,
				nowSec,
			);
			if (!payload) {
				return oauthJson(
					{ error: "invalid_grant", error_description: "Invalid or expired authorization code." },
					400,
				);
			}
			if (!authClientId || authClientId !== payload.cid) {
				return oauthJson({ error: "invalid_grant", error_description: "client_id mismatch." }, 400);
			}
			if (!redirectUri || redirectUri !== payload.ru) {
				return oauthJson(
					{ error: "invalid_grant", error_description: "redirect_uri mismatch." },
					400,
				);
			}
			if (!(await verifyClientSecretForClient(payload.cid, clientSecret))) {
				return oauthJson(
					{ error: "invalid_client", error_description: "Invalid client_secret." },
					401,
				);
			}
			if (!payload.cc) {
				return oauthJson(
					{ error: "invalid_grant", error_description: "Authorization code is missing PKCE data." },
					400,
				);
			}
			if (!codeVerifier) {
				return oauthJson(
					{ error: "invalid_grant", error_description: "Missing PKCE code_verifier." },
					400,
				);
			}
			const computedChallenge = await sha256Base64Url(codeVerifier);
			if (!timingSafeEqual(computedChallenge, payload.cc)) {
				return oauthJson(
					{ error: "invalid_grant", error_description: "PKCE code_verifier check failed." },
					400,
				);
			}

			const accessToken = await mintSignedToken(masterSecret, "access_token", "fos_at_", {
				cid: payload.cid,
				sc: payload.sc,
				exp: nowSec + ACCESS_TOKEN_TTL_SECONDS,
			} satisfies AccessTokenPayload);
			const refreshToken = await mintSignedToken(masterSecret, "refresh_token", "fos_rt_", {
				cid: payload.cid,
				sc: payload.sc,
				exp: nowSec + REFRESH_TOKEN_TTL_SECONDS,
			} satisfies RefreshTokenPayload);

			return oauthJson({
				access_token: accessToken,
				token_type: "Bearer",
				expires_in: ACCESS_TOKEN_TTL_SECONDS,
				refresh_token: refreshToken,
				scope: payload.sc,
			});
		}

		if (grantType === "refresh_token") {
			const refreshTokenIn = params.get("refresh_token") ?? "";
			const payload = await verifySignedToken<RefreshTokenPayload>(
				masterSecret,
				"refresh_token",
				"fos_rt_",
				refreshTokenIn,
				nowSec,
			);
			if (!payload) {
				return oauthJson(
					{ error: "invalid_grant", error_description: "Invalid or expired refresh_token." },
					400,
				);
			}
			if (!authClientId || authClientId !== payload.cid) {
				return oauthJson({ error: "invalid_grant", error_description: "client_id mismatch." }, 400);
			}
			if (!(await verifyClientSecretForClient(payload.cid, clientSecret))) {
				return oauthJson(
					{ error: "invalid_client", error_description: "Invalid client_secret." },
					401,
				);
			}

			const accessToken = await mintSignedToken(masterSecret, "access_token", "fos_at_", {
				cid: payload.cid,
				sc: payload.sc,
				exp: nowSec + ACCESS_TOKEN_TTL_SECONDS,
			} satisfies AccessTokenPayload);
			const nextRefreshToken = await mintSignedToken(masterSecret, "refresh_token", "fos_rt_", {
				cid: payload.cid,
				sc: payload.sc,
				exp: nowSec + REFRESH_TOKEN_TTL_SECONDS,
			} satisfies RefreshTokenPayload);

			return oauthJson({
				access_token: accessToken,
				token_type: "Bearer",
				expires_in: ACCESS_TOKEN_TTL_SECONDS,
				refresh_token: nextRefreshToken,
				scope: payload.sc,
			});
		}

		return oauthJson(
			{
				error: "unsupported_grant_type",
				error_description: "Use authorization_code or refresh_token.",
			},
			400,
		);
	}

	return null;
}
