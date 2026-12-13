import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	accountId: "REPLACE_WITH_YOUR_CLOUDFLARE_ACCOUNT_ID",
	worker: {
		name: "fitness-os",
		compatibilityDate: "2026-11-27",
		compatibilityFlags: ["nodejs_compat"],
		previewUrls: false,
		entrypoint,
		observability: {
			enabled: true,
			logs: { enabled: true, invocationLogs: true, persist: true },
			traces: { enabled: true, persist: true },
			issues: { enabled: true },
		},
		env: {
			GITHUB_REPO: bindings.text("example-user/open-personal-fitness"),
			GITHUB_BRANCH: bindings.text("main"),
			TIMEZONE: bindings.text("UTC"),
			GITHUB_TOKEN: bindings.secret(),
			MCP_AUTH_TOKEN: bindings.secret(),
			// Passphrase for the OAuth consent page only. When unset, the worker
			// falls back to MCP_AUTH_TOKEN at runtime.
			CONSENT_PASSWORD: bindings.secret(),
		},
	},
});
