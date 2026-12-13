# Open Personal Fitness OS (MCP + GitHub Storage)

Stateless MCP server backed directly by this private GitHub repository—no database and no web dashboard. Log workouts, barcode or estimated nutrition, and morning bodyweight in natural language from phone or desktop, and query structured trends and goal forecasts for on-the-fly AI charting.

## Repository Layout

```text
open-personal-fitness/
├── cloudflare.config.ts      # Cloudflare Workers config (`cf` CLI)
├── config/
│   ├── exercises.json        # Exercise catalog with muscle_group, pattern, and EN/ZH aliases
│   ├── routines.json         # Active 6-day PPL A/B split (PUSH/PULL/LOWER A & B)
│   ├── targets.json          # Daily macro targets + weight/strength goals
│   └── custom_foods.json     # Cached Open Food Facts barcodes + personal staple foods
├── logs/
│   ├── workouts/             # YYYY-MM.jsonl (append-only workout logs)
│   ├── nutrition/            # YYYY-MM.jsonl (exact + estimated meal logs)
│   └── body/                 # YYYY.jsonl (bodyweight + flexible meta JSON)
└── src/
    ├── index.ts              # Worker entry: routing, auth, body limits, CORS
    ├── stdio.ts              # Optional local stdio MCP (reads/writes local repo directly)
    ├── config-validation.ts  # zod schemas for the four config files
    ├── auth/oauth.ts         # Stateless OAuth 2.1 + PKCE + DCR
    ├── mcp/server.ts         # Protocol adapter: 8 tools + config resources
    ├── storage/              # GitHub Contents API (CAS + retries) + local/memory backends
    └── services/
        ├── analytics.ts      # Pure analytics: e1RM, rolling weight, TDEE, forecasts
        ├── open-food-facts.ts
        ├── config-store.ts   # Typed config loading and defaults
        ├── routines.ts       # Routine mutations (dry-run before write)
        ├── workouts.ts       # Plan lookup and workout logging
        ├── nutrition.ts      # Food lookup and meal logging
        ├── body.ts           # Bodyweight logging
        ├── targets.ts        # Target updates and query/forecast orchestration
        └── shared.ts         # Injectable deps, ToolError, JSONL range loading
```

## Architecture

- **Transports** (`src/index.ts`, `src/stdio.ts`) resolve env and storage, enforce authentication, and hand off to `createFitnessMcpServer`.
- **Protocol adapter** (`src/mcp/server.ts`) owns only MCP concerns: tool registration, zod input schemas, annotations, and thin handlers that delegate to services.
- **Services** (`src/services/*`) hold use cases and domain logic. They receive `storage`, `now`, `timezone`, and `fetchImpl` as injected dependencies and never read global env, so they are testable in isolation.
- **Analytics** (`src/services/analytics.ts`) is pure calculation with no IO.
- **Storage** (`src/storage/*`) is a small port (`StorageBackend`) with GitHub, local, and in-memory adapters. Conditional writes use blob SHAs; appends are idempotent by entry `id`.
- **Auth** (`src/auth/oauth.ts`) is a stateless OAuth 2.1 authorization server and resource server.

Security model and known trade-offs: [SECURITY.md](SECURITY.md).

## MCP Tools

| Tool                 | Purpose                                                                                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `get_workout_plan`   | Fetch a split's exercises with last logged weights/reps (or list all splits + suggested next day).                                                                                               |
| `log_workout`        | Log sets for one or more exercises into `logs/workouts/YYYY-MM.jsonl` (matches EN/ZH aliases; auto-registers new lifts).                                                                         |
| `update_routine`     | Add, remove, replace, or adjust exercises in `config/routines.json` without affecting historical logs.                                                                                           |
| `lookup_food`        | Check `config/custom_foods.json` first, then query Open Food Facts (AU-prioritized) and auto-cache barcode hits.                                                                                 |
| `log_nutrition`      | Log exact (barcode/cached grams) or estimated dining-out meals; returns today's totals vs remaining P/C/F/kcal.                                                                                  |
| `log_body_metric`    | Log bodyweight (kg) and flexible `meta` JSON (sleep, waist, energy); returns 7-day rolling average and weekly rate.                                                                              |
| `query_fitness_data` | Query `overview`, `workouts`, `nutrition`, `body`, or `forecast` (e1RM curves, weekly muscle/pattern volume across swaps, 7-day rolling weight, adherence, TDEE calibration, and ETA forecasts). |
| `update_targets`     | Update daily macros, bodyweight goal, or strength targets in `config/targets.json`.                                                                                                              |

## Remote Deploy (Cloudflare Workers via `cf`)

### 1. Create a scoped GitHub token

Create a **Fine-grained Personal Access Token** in GitHub Settings → Developer settings → Personal access tokens:

- **Repository access:** Only select repositories → `your-username/open-personal-fitness`
- **Permissions:** Repository permissions → **Contents: Read and write**

### 2. Generate an MCP bearer token

```bash
openssl rand -hex 32
```

### 3. Deploy to your Cloudflare account

Make sure `cf` is signed in to your personal Cloudflare profile (check with `cf auth whoami`), then create a temporary `0600` JSON secrets file, deploy, and always clean the file up:

```bash
umask 077
SECRETS_FILE="$(mktemp)"
# Remove the secrets file even if the deploy fails.
trap 'rm -f "$SECRETS_FILE"' EXIT
cat <<'EOF' > "$SECRETS_FILE"
{
  "GITHUB_TOKEN": "github_pat_...",
  "MCP_AUTH_TOKEN": "<generated-bearer-token>",
  "CONSENT_PASSWORD": "<optional-consent-passphrase>"
}
EOF

# Only deploy a committed tree so the deployed build matches a known commit.
test -z "$(git status --porcelain)" || { echo "working tree is dirty; commit first"; exit 1; }
echo "Deploying commit $(git rev-parse HEAD)"

# `cf deploy` builds from the current tree; `--prebuilt` would reuse a stale
# `.cloudflare/output` if you have not run the build yourself.
bun install --frozen-lockfile
bun run check
bun run test
bun run build
cf deploy --prebuilt --secrets-file "$SECRETS_FILE" --message "Deploy $(git rev-parse HEAD)"
```

Omit `CONSENT_PASSWORD` from the file to fall back to `MCP_AUTH_TOKEN` for the OAuth consent page (see [Remote MCP OAuth 2.1](#remote-mcp-oauth-21)).

### 4. Deploy from GitHub Actions (manual)

CI (`.github/workflows/ci.yml`) runs check/test/build on every pull request and on pushes to `main`. Deploys are manual: `.github/workflows/deploy.yml` (`workflow_dispatch`, scoped to the `production` environment) re-runs the checks, refuses to deploy a dirty working tree, writes any provided secrets to a `0600` temp file (removed via `trap`), and runs `cf deploy --prebuilt`.

Authentication uses `CLOUDFLARE_API_TOKEN` (and, if set, `CLOUDFLARE_ACCOUNT_ID`) from the environment — the same variables Wrangler reads — so no interactive `cf auth login` is needed in CI. The only required repository secret is `CLOUDFLARE_API_TOKEN`.

| Secret                  | Purpose                                                                            |
| ----------------------- | ---------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`  | **Required.** Worker deploy token scoped to the account.                           |
| `CLOUDFLARE_ACCOUNT_ID` | Optional; defaults to `accountId` in `cloudflare.config.ts`.                       |
| `FITNESS_GITHUB_TOKEN`  | Optional; fine-grained PAT (Contents: Read and write), uploaded as `GITHUB_TOKEN`. |
| `MCP_AUTH_TOKEN`        | Optional; bearer token / OAuth master secret.                                      |
| `CONSENT_PASSWORD`      | Optional OAuth consent passphrase (falls back to `MCP_AUTH_TOKEN`).                |

Runtime secrets persist on the Worker across code deployments, so omitting one keeps its existing value; the workflows never deploy empty values. When you do provide `FITNESS_GITHUB_TOKEN`, it is uploaded as the `GITHUB_TOKEN` binding.

> GitHub reserves the `GITHUB_TOKEN` secret name for the ephemeral workflow token, which expires when the job ends. The worker's runtime token must outlive the job, so store the PAT as `FITNESS_GITHUB_TOKEN`.

### 5. Roll back

List deployments (the first entry is the one currently serving traffic) and re-deploy an earlier version:

```bash
cf workers deployments list --worker fitness-os
# Copy the version_id of the last known-good deployment, then:
cf workers deployments create --worker fitness-os --versions '[{"version_id":"<version-id>","percentage":100}]'
```

The previous `cf deploy` version is still retained, so a rollback does not require a rebuild.

Verify health:

```bash
curl https://fitness-os.<your-subdomain>.workers.dev/health
```

Connect any Streamable HTTP MCP client using:

- **URL:** `https://fitness-os.<your-subdomain>.workers.dev/mcp`
- **Header:** `Authorization: Bearer <MCP_AUTH_TOKEN>`

## Remote MCP OAuth 2.1

`/mcp` also accepts OAuth 2.1 access tokens, so clients that cannot send a static bearer header (Gemini, Claude, ChatGPT remote MCP connectors) can connect through standard discovery and authorization. The endpoints are:

- Protected Resource Metadata (RFC 9728): `/.well-known/oauth-protected-resource`
- Authorization Server Metadata (RFC 8414): `/.well-known/oauth-authorization-server`
- Dynamic Client Registration (RFC 7591): `POST /oauth/register`
- Authorization / consent page: `GET`+`POST /oauth/authorize`
- Token (authorization code + refresh): `POST /oauth/token`

Security properties:

- **PKCE S256 is mandatory.** An authorize request without `code_challenge` and `code_challenge_method=S256` is rejected with `invalid_request`.
- **`client_id` is issued by DCR and signed.** The signed value embeds the registered `redirect_uris`, so a client minted for one redirect cannot be reused for another. Only `https` and `http://localhost` redirect URIs are accepted.
- **Token lifetimes:** access tokens last **30 days**, refresh tokens **1 year**, authorization codes expire after 5 minutes. A new refresh token is issued on each refresh, but because tokens are stateless the previous one stays valid until it expires — only rotating the master secret revokes it.
- **Consent passphrase:** the approve page validates the passphrase against `CONSENT_PASSWORD`. If that secret is unset, the worker falls back to `MCP_AUTH_TOKEN`. Use a random value (`openssl rand -hex 32`), not a memorable phrase: DCR is public, so anyone can reach the consent form and guess a weak passphrase without rate limiting.
- **Stateless:** every token is an HMAC-signed value keyed by the master secret, so nothing is stored server-side.

> **Upgrading from a pre-signing build:** `client_id`s issued before signed IDs were introduced are rejected, so existing MCP connectors must be removed and re-added to run DCR again. Access tokens already issued keep working until they expire; refresh tokens are rejected (fail-closed) so a confidential client cannot be downgraded to a public one.

### Revoking OAuth access

Because all tokens derive from the master secret, rotate the secret to revoke every outstanding access and refresh token at once:

```bash
openssl rand -hex 32   # new MCP_AUTH_TOKEN (and CONSENT_PASSWORD, if used)
# Rebuild and redeploy with the refreshed secrets file.
bun run build
cf deploy --prebuilt --secrets-file "$SECRETS_FILE"
```

After rotation, existing tokens stop verifying immediately and clients must re-run the authorization flow.

## Local Stdio MCP (Desktop Agents)

For local agents on this machine, run over stdio directly against the local working tree:

```json
{
	"command": "bun",
	"args": ["run", "/path/to/open-personal-fitness/src/stdio.ts"],
	"env": {
		"FITNESS_REPO_DIR": "/path/to/open-personal-fitness"
	}
}
```

Set `FITNESS_STORAGE=github` with `GITHUB_TOKEN` to point stdio mode at GitHub directly instead of local files.

## Development

```bash
bun install
cp .dev.vars.example .dev.vars   # fill in GITHUB_TOKEN and MCP_AUTH_TOKEN for local dev
bun run dev                      # local Cloudflare Worker via `cf dev`
bun run check                    # generate Worker types + typecheck + lint + format check
bun run test                     # run test suite in workerd (Vitest)
bun run build                    # production Worker bundle via `cf build`
```

> **`bun run dev` talks to the real repository.** `cf dev` loads `cloudflare.config.ts`, so `GITHUB_REPO` (`your-username/open-personal-fitness`) and `GITHUB_BRANCH` (`main`) point at production — a local run can read and **write** real workout/nutrition/body logs. For local experimentation, either point `GITHUB_REPO` at a scratch repository, or use the stdio backend (`bun run mcp:stdio`) which defaults to `FITNESS_STORAGE=local` and operates on the local working tree (`FITNESS_REPO_DIR` or the current directory) without touching GitHub.

## Observability

Workers observability is enabled in `cloudflare.config.ts`: `logs` (including invocation logs), `traces`, and `issues` are all persisted to Cloudflare. To inspect a running deployment:

```bash
# Stream live events for this Worker (newline-delimited JSON).
cf observability tail --worker fitness-os

# Ad-hoc / historical queries.
cf o11y telemetry query
```

Historical logs, traces, and issues are also available in the Cloudflare dashboard under the `fitness-os` Worker → **Observability**.
