import type { StorageBackend } from "../storage/interface.ts";
import { getMonthsBetween, getYearsBetween } from "../types.ts";

export interface ServiceDeps {
	storage: StorageBackend;
	now: () => Date;
	timezone: string;
	fetchImpl?: typeof fetch;
}

/**
 * A validation failure caused by the tool arguments rather than an unexpected
 * fault. The MCP layer renders it as a plain `{ error }` result without the
 * `[mcp] tool error` log line.
 */
export class ToolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ToolError";
	}
}

export function compareLogEntries(
	a: { date: string; logged_at: string },
	b: { date: string; logged_at: string },
): number {
	return a.date === b.date ? a.logged_at.localeCompare(b.logged_at) : a.date.localeCompare(b.date);
}

/**
 * Read JSONL logs for every month (or year) between two dates and return the
 * entries inside the inclusive window, ordered by date then logged_at.
 */
export async function loadJsonlInRange<T extends { date: string; logged_at: string }>(
	storage: StorageBackend,
	dir: string,
	startDate: string,
	endDate: string,
	unit: "month" | "year",
): Promise<T[]> {
	const periods =
		unit === "year" ? getYearsBetween(startDate, endDate) : getMonthsBetween(startDate, endDate);
	const chunks = await Promise.all(
		periods.map((period) => storage.readJsonl<T>(`${dir}/${period}.jsonl`)),
	);
	return chunks
		.flat()
		.filter((entry) => entry.date >= startDate && entry.date <= endDate)
		.toSorted(compareLogEntries);
}
