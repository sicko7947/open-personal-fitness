import { analyzeBodyMetrics } from "./analytics.ts";
import { loadTargets, makeEntryId } from "./config-store.ts";
import { ToolError, loadJsonlInRange, type ServiceDeps } from "./shared.ts";
import { addDays, getLocalDateString, roundTo, type BodyMetricLogEntry } from "../types.ts";

export interface LogBodyMetricArgs {
	weight_kg?: number;
	date?: string;
	meta?: Record<string, unknown>;
	notes?: string;
}

export async function loadBodyMetricsInRange(
	storage: ServiceDeps["storage"],
	startDate: string,
	endDate: string,
): Promise<BodyMetricLogEntry[]> {
	return loadJsonlInRange<BodyMetricLogEntry>(storage, "logs/body", startDate, endDate, "year");
}

export async function logBodyMetric(deps: ServiceDeps, args: LogBodyMetricArgs) {
	const { storage } = deps;
	if (
		args.weight_kg === undefined &&
		(!args.meta || Object.keys(args.meta).length === 0) &&
		!args.notes
	) {
		throw new ToolError("Provide at least one of `weight_kg`, `meta`, or `notes`.");
	}
	const targets = await loadTargets(storage, deps.timezone);
	const tz = targets.timezone || deps.timezone;
	const now = deps.now();
	const logDate = args.date ?? getLocalDateString(tz, now);

	const entry: BodyMetricLogEntry = {
		id: makeEntryId("bm"),
		date: logDate,
		logged_at: now.toISOString(),
		...(args.weight_kg !== undefined ? { weight_kg: roundTo(args.weight_kg, 2) } : {}),
		...(args.meta && Object.keys(args.meta).length > 0 ? { meta: args.meta } : {}),
		...(args.notes ? { notes: args.notes } : {}),
	};

	const year = logDate.slice(0, 4);
	const commitLabel = args.weight_kg !== undefined ? `${entry.weight_kg} kg` : "meta/notes";
	const writeResult = await storage.appendJsonl(
		`logs/body/${year}.jsonl`,
		[entry],
		`log(body): ${logDate} (${commitLabel})`,
	);

	const recentStart = addDays(logDate, -30);
	const recentBody = await loadBodyMetricsInRange(storage, recentStart, logDate);
	const analytics = analyzeBodyMetrics(recentBody);

	return {
		logged: true,
		entry,
		file: writeResult.path,
		commit_sha: writeResult.commitSha,
		rolling_7d_kg: analytics.latest_rolling_7d_kg,
		rate_kg_per_week_30d: analytics.rate_kg_per_week,
		weigh_ins_last_30d: analytics.weigh_ins_count,
	};
}
