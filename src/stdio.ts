import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import process from "node:process";
import { createFitnessMcpServer } from "./mcp/server.ts";
import { GitHubStorageBackend } from "./storage/github.ts";
import type { StorageBackend } from "./storage/interface.ts";
import { LocalStorageBackend } from "./storage/local.ts";

async function main() {
	const mode = process.env.FITNESS_STORAGE?.toLowerCase() ?? "local";
	const timezone = process.env.TIMEZONE ?? "UTC";

	let storage: StorageBackend;
	if (mode === "github") {
		const token = process.env.GITHUB_TOKEN;
		const repo = process.env.GITHUB_REPO ?? "example-user/open-personal-fitness";
		const branch = process.env.GITHUB_BRANCH ?? "main";
		if (!token) {
			throw new Error("GITHUB_TOKEN is required when FITNESS_STORAGE=github");
		}
		storage = new GitHubStorageBackend({ repo, branch, token });
	} else {
		const repoDir = process.env.FITNESS_REPO_DIR ?? process.cwd();
		storage = new LocalStorageBackend(repoDir);
	}

	const server = createFitnessMcpServer({ storage, timezone });
	const transport = new StdioServerTransport();
	await server.connect(transport);
}

main().catch((error: unknown) => {
	const message = error instanceof Error ? error.stack || error.message : String(error);
	process.stderr.write(`fitness-os stdio MCP failed: ${message}\n`);
	process.exit(1);
});
