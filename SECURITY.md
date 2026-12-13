# Security model

This is a single-user MCP server. It stores health data in a private GitHub
repository and exposes it over one authenticated endpoint. The threat model is
"a leaked token or a phished consent passphrase", not multi-tenant isolation.

## Secrets

| Secret             | Purpose                                                                           |
| ------------------ | --------------------------------------------------------------------------------- |
| `GITHUB_TOKEN`     | Fine-grained PAT, Contents: Read and write on this repository.                    |
| `MCP_AUTH_TOKEN`   | Static bearer token and HMAC key for all OAuth tokens.                            |
| `CONSENT_PASSWORD` | Passphrase for the OAuth approve page; falls back to `MCP_AUTH_TOKEN` when unset. |

All three are Worker secrets. They are never written to logs, error messages,
or the repository. The deployed worker holds the only copies.

## Authentication

- `POST /mcp` accepts either `Authorization: Bearer <MCP_AUTH_TOKEN>` or an
  OAuth 2.1 access token (`fos_at_…`). `x-api-key` is accepted for older
  clients.
- OAuth uses DCR + PKCE S256. `client_id` is HMAC-signed and embeds the
  registered `redirect_uris` and token-endpoint auth method, so a client cannot
  swap its callback or be downgraded to a public client.
- Authorization codes are bound to the client, redirect URI, and PKCE
  challenge. Codes expire after 5 minutes; access tokens after 30 days; refresh
  tokens after 1 year.

## Known trade-offs

These are deliberate, not oversights.

- **Tokens are stateless.** Nothing is stored server-side, which keeps the
  worker dependency-free. The cost is that authorization codes are not
  one-time within their 5-minute window, refresh tokens are not invalidated
  when rotated, and there is no per-token revoke endpoint. Rotating
  `MCP_AUTH_TOKEN` revokes everything at once.
- **DCR is open.** Anyone can register a client with any `https` or
  `localhost` redirect URI. The consent page shows the full redirect URI and
  requires a passphrase; there is no redirect-host allowlist.
- **No in-worker rate limiting.** The consent endpoint is unauthenticated by
  design. Use a random `CONSENT_PASSWORD` (32 bytes), and put Cloudflare Rate
  Limiting in front of `/oauth/*` if the worker is advertised publicly.
- **Health data lives in Git history.** Commit messages contain bodyweight and
  calorie totals. The repository is private; deleting history is the only way
  to remove it.

## Reporting

Open a private security advisory on the repository rather than a public issue.
