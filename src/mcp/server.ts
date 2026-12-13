import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { logBodyMetric } from "../services/body.ts";
import { toolErrorMessage } from "../services/config-store.ts";
import { lookupFood, logNutrition } from "../services/nutrition.ts";
import { updateRoutine } from "../services/routines.ts";
import { ToolError } from "../services/shared.ts";
import { queryFitnessData, updateTargets } from "../services/targets.ts";
import { getWorkoutPlan, logWorkout } from "../services/workouts.ts";
import type { StorageBackend } from "../storage/interface.ts";
import { MUSCLE_GROUPS } from "../types.ts";

export interface FitnessServerOptions {
	storage: StorageBackend;
	timezone?: string;
	fetchImpl?: typeof fetch;
	now?: () => Date;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function jsonToolResult(payload: unknown) {
	return {
		content: [
			{
				type: "text" as const,
				text: JSON.stringify(payload, null, 2),
			},
		],
	};
}

function errorToolResult(message: string) {
	return {
		isError: true,
		content: [
			{
				type: "text" as const,
				text: JSON.stringify({ error: message }, null, 2),
			},
		],
	};
}

function toolError(tool: string, error: unknown) {
	const message = toolErrorMessage(error);
	console.error("[mcp] tool error", JSON.stringify({ tool, message }));
	return errorToolResult(message);
}

/**
 * Argument-validation failures are expected, so they render as a plain error
 * result without the error log. Everything else goes through `toolError`.
 */
function handleToolError(tool: string, error: unknown) {
	if (error instanceof ToolError) return errorToolResult(error.message);
	return toolError(tool, error);
}

export function createFitnessMcpServer(options: FitnessServerOptions): McpServer {
	const { storage, fetchImpl } = options;
	const defaultTz = options.timezone ?? "UTC";
	const getNow = options.now ?? (() => new Date());
	const deps = { storage, now: getNow, timezone: defaultTz, fetchImpl };

	const server = new McpServer({
		name: "fitness-os",
		version: "1.0.0",
	});

	// Read-only resources for direct config inspection
	for (const resource of [
		{ name: "routines", path: "config/routines.json", desc: "Current PPL A/B training splits" },
		{
			name: "exercises",
			path: "config/exercises.json",
			desc: "Exercise dictionary with muscle_group and pattern tags",
		},
		{
			name: "targets",
			path: "config/targets.json",
			desc: "Daily macro, bodyweight, and strength targets",
		},
		{
			name: "custom_foods",
			path: "config/custom_foods.json",
			desc: "Cached barcodes and staple foods",
		},
	]) {
		server.registerResource(
			resource.name,
			`fitness://${resource.path}`,
			{
				title: resource.name,
				description: resource.desc,
				mimeType: "application/json",
			},
			async (uri) => {
				const file = await storage.readText(resource.path);
				return {
					contents: [
						{
							uri: uri.href,
							mimeType: "application/json",
							text: file?.content ?? "{}",
						},
					],
				};
			},
		);
	}

	// 1. get_workout_plan
	server.registerTool(
		"get_workout_plan",
		{
			title: "Get Workout Plan",
			description:
				"Get the active exercises for a training split (e.g. PUSH A, PULL A, LOWER A, PUSH B, PULL B, LOWER B) along with the last logged weights/reps for each lift. Omit `split` to list all splits and see the suggested next split in rotation.",
			inputSchema: {
				split: z
					.string()
					.optional()
					.describe("Split name, e.g. 'PUSH A', 'PULL B', 'LOWER A'. Omit to view all splits."),
			},
			annotations: {
				readOnlyHint: true,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ split }) => {
			try {
				return jsonToolResult(await getWorkoutPlan(deps, { split }));
			} catch (error) {
				return handleToolError("get_workout_plan", error);
			}
		},
	);

	// 2. log_workout
	server.registerTool(
		"log_workout",
		{
			title: "Log Workout",
			description:
				"Log one or more exercises and sets for a workout session into logs/workouts/YYYY-MM.jsonl. Matches exercise IDs, English names, or Chinese aliases automatically, and auto-registers new exercises in config/exercises.json.",
			inputSchema: {
				split: z
					.string()
					.min(1)
					.describe("Split name, e.g. 'PUSH A', 'PULL A', 'LOWER A', or 'CUSTOM'."),
				date: z
					.string()
					.regex(DATE_RE, "Date must be YYYY-MM-DD")
					.optional()
					.describe("Workout date (YYYY-MM-DD). Defaults to today in configured timezone."),
				session_notes: z.string().optional().describe("Optional notes for the whole session."),
				entries: z
					.array(
						z.object({
							exercise: z
								.string()
								.min(1)
								.describe("Exercise ID, name, or alias (English or Chinese)."),
							sets: z
								.array(
									z.object({
										weight_kg: z
											.number()
											.min(0)
											.describe("Load in kg (use 0 for bodyweight if no added load)."),
										reps: z.number().int().min(1).describe("Completed reps."),
										completed: z
											.enum(["Y", "N", "W"])
											.optional()
											.describe("Y = hit target reps, N = missed target, W = working/in-progress."),
										rpe: z.number().min(1).max(10).optional().describe("Optional RPE 1-10."),
										notes: z.string().optional(),
									}),
								)
								.min(1),
							notes: z.string().optional(),
							muscle_group: z
								.enum(MUSCLE_GROUPS)
								.optional()
								.describe("Optional override if introducing a brand-new exercise."),
							pattern: z
								.string()
								.optional()
								.describe("Optional movement pattern if introducing a brand-new exercise."),
						}),
					)
					.min(1),
			},
			annotations: {
				readOnlyHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async (args) => {
			try {
				return jsonToolResult(await logWorkout(deps, args));
			} catch (error) {
				return handleToolError("log_workout", error);
			}
		},
	);

	// 3. update_routine
	server.registerTool(
		"update_routine",
		{
			title: "Update Routine",
			description:
				"Add, remove, replace, or update an exercise in a training split (config/routines.json) without touching historical workout logs. Auto-adds new exercises to config/exercises.json with muscle_group and pattern tags.",
			inputSchema: {
				split: z.string().min(1).describe("Split name, e.g. 'PUSH A', 'PULL B'."),
				action: z.enum(["add", "remove", "replace", "update"]),
				exercise: z
					.string()
					.min(1)
					.describe(
						"Exercise ID or name. For 'replace', this is the NEW exercise to put into the routine.",
					),
				replace_exercise: z
					.string()
					.optional()
					.describe(
						"For action='replace': the existing exercise ID, name, or slot letter (e.g. 'A') to replace.",
					),
				slot: z.string().optional().describe("Optional slot letter, e.g. 'A', 'B'."),
				target_sets: z.number().int().min(1).max(20).optional(),
				target_reps: z.string().optional().describe("e.g. '8-10', '10-12 each'."),
				muscle_group: z.enum(MUSCLE_GROUPS).optional(),
				pattern: z.string().optional(),
				unilateral: z.boolean().optional(),
				notes: z.string().optional(),
				focus: z
					.string()
					.optional()
					.describe("Optional split focus label when creating a new split."),
			},
			annotations: {
				readOnlyHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async (args) => {
			try {
				return jsonToolResult(await updateRoutine(deps, args));
			} catch (error) {
				return handleToolError("update_routine", error);
			}
		},
	);

	// 4. lookup_food
	server.registerTool(
		"lookup_food",
		{
			title: "Lookup Food",
			description:
				"Look up nutrition info per 100g by barcode or food name. Checks personal config/custom_foods.json cache first, then queries Open Food Facts (Australia-prioritized for search) and automatically caches barcode hits.",
			inputSchema: {
				barcode: z.string().optional().describe("EAN/UPC barcode digits (e.g. '9300675024235')."),
				query: z
					.string()
					.optional()
					.describe("Food name or keyword (e.g. 'chicken breast', 'protein powder')."),
				refresh: z
					.boolean()
					.optional()
					.describe("Force refresh from Open Food Facts even if cached."),
				limit: z
					.number()
					.int()
					.min(1)
					.max(10)
					.optional()
					.describe("Max search results (default 5)."),
			},
			annotations: {
				readOnlyHint: false,
				idempotentHint: false,
				openWorldHint: true,
			},
		},
		async (args) => {
			try {
				return jsonToolResult(await lookupFood(deps, args));
			} catch (error) {
				return handleToolError("lookup_food", error);
			}
		},
	);

	// 5. log_nutrition
	server.registerTool(
		"log_nutrition",
		{
			title: "Log Nutrition",
			description:
				"Log one or more foods/meals into logs/nutrition/YYYY-MM.jsonl and return today's totals vs remaining calories and P/C/F targets. Supports exact barcode/cached foods by grams/servings OR fuzzy estimated dining-out entries.",
			inputSchema: {
				date: z
					.string()
					.regex(DATE_RE, "Date must be YYYY-MM-DD")
					.optional()
					.describe("Date (YYYY-MM-DD). Defaults to today."),
				items: z
					.array(
						z.object({
							food_name: z.string().min(1).describe("Name of the food or meal."),
							food_id: z
								.string()
								.optional()
								.describe("Optional food ID from config/custom_foods.json."),
							barcode: z
								.string()
								.optional()
								.describe("Optional barcode; auto-looks up & caches if macros omitted."),
							grams: z.number().positive().optional().describe("Weight consumed in grams."),
							servings: z
								.number()
								.positive()
								.optional()
								.describe("Servings consumed (uses food serving_size_g if available)."),
							kcal: z.number().min(0).optional(),
							protein_g: z.number().min(0).optional(),
							carbs_g: z.number().min(0).optional(),
							fat_g: z.number().min(0).optional(),
							confidence: z.enum(["exact", "estimated"]).optional(),
							meal: z
								.string()
								.optional()
								.describe("Optional meal tag: breakfast, lunch, dinner, snack, post_workout."),
							notes: z.string().optional(),
							save_as_custom: z
								.boolean()
								.optional()
								.describe(
									"Save this food into config/custom_foods.json for one-word future logging.",
								),
						}),
					)
					.min(1),
			},
			annotations: {
				readOnlyHint: false,
				idempotentHint: false,
				openWorldHint: true,
			},
		},
		async (args) => {
			try {
				return jsonToolResult(await logNutrition(deps, args));
			} catch (error) {
				return handleToolError("log_nutrition", error);
			}
		},
	);

	// 6. log_body_metric
	server.registerTool(
		"log_body_metric",
		{
			title: "Log Body Metric",
			description:
				"Log morning bodyweight (kg) and/or flexible metadata (sleep hours, energy, waist_cm, steps, soreness, notes) into logs/body/YYYY.jsonl. Returns updated 7-day rolling weight average and weekly trend.",
			inputSchema: {
				weight_kg: z.number().positive().max(400).optional().describe("Bodyweight in kg."),
				date: z
					.string()
					.regex(DATE_RE, "Date must be YYYY-MM-DD")
					.optional()
					.describe("Date (YYYY-MM-DD). Defaults to today."),
				meta: z
					.record(z.string(), z.unknown())
					.optional()
					.describe("Flexible JSON fields, e.g. { sleep_hours: 7.5, waist_cm: 82, energy: 8 }."),
				notes: z.string().optional(),
			},
			annotations: {
				readOnlyHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async (args) => {
			try {
				return jsonToolResult(await logBodyMetric(deps, args));
			} catch (error) {
				return handleToolError("log_body_metric", error);
			}
		},
	);

	// 7. query_fitness_data
	server.registerTool(
		"query_fitness_data",
		{
			title: "Query Fitness Data & Forecasts",
			description:
				"Query structured training, nutrition, bodyweight, and forecast analytics over a time window. Supports single-exercise e1RM curves, cross-exercise muscle_group / pattern weekly volume, 7-day rolling bodyweight, calorie adherence, TDEE calibration, and goal ETA forecasting for on-the-fly AI charting.",
			inputSchema: {
				domain: z
					.enum(["overview", "workouts", "nutrition", "body", "forecast"])
					.default("overview")
					.describe("Which dataset/analysis to return."),
				days: z
					.number()
					.int()
					.min(1)
					.max(365)
					.default(30)
					.describe("Lookback window in days (default 30, max 365)."),
				exercise: z
					.string()
					.optional()
					.describe("Filter workouts/forecast to a specific exercise ID, name, or alias."),
				muscle_group: z
					.enum(MUSCLE_GROUPS)
					.optional()
					.describe("Filter workouts by muscle group (aggregates across swapped exercises)."),
				pattern: z
					.string()
					.optional()
					.describe("Filter workouts by movement pattern (e.g. 'incline_press', 'vertical_pull')."),
				split: z.string().optional().describe("Filter workouts by split name (e.g. 'PUSH A')."),
				target_weight_kg: z
					.number()
					.positive()
					.optional()
					.describe("Optional bodyweight goal override for forecasting."),
				target_e1rm_kg: z
					.number()
					.positive()
					.optional()
					.describe("Optional strength e1RM goal override (used with `exercise`)."),
				include_raw: z
					.boolean()
					.optional()
					.describe("Include raw log entries in addition to aggregated series."),
			},
			annotations: {
				readOnlyHint: true,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async (args) => {
			try {
				return jsonToolResult(await queryFitnessData(deps, args));
			} catch (error) {
				return handleToolError("query_fitness_data", error);
			}
		},
	);

	// 8. update_targets
	server.registerTool(
		"update_targets",
		{
			title: "Update Fitness Targets",
			description:
				"Update daily nutrition macro targets, bodyweight goal (bulk/cut/maintain, target kg, weekly rate), or strength goals in config/targets.json so forecasting tracks your active goals.",
			inputSchema: {
				nutrition: z
					.object({
						kcal: z.number().positive().optional(),
						kj: z.number().positive().optional(),
						protein_g: z.number().min(0).optional(),
						carbs_g: z.number().min(0).optional(),
						fat_g: z.number().min(0).optional(),
					})
					.optional(),
				bodyweight: z
					.object({
						goal_type: z.enum(["bulk", "cut", "maintain", "recomp"]).nullable().optional(),
						target_weight_kg: z.number().positive().nullable().optional(),
						target_rate_kg_per_week: z.number().nullable().optional(),
						target_date: z.string().regex(DATE_RE).nullable().optional(),
					})
					.optional(),
				upsert_strength_goal: z
					.object({
						exercise: z.string().min(1).describe("Exercise ID, name, or alias."),
						target_e1rm_kg: z.number().positive().optional(),
						target_weight_kg: z.number().positive().optional(),
						target_reps: z.number().int().min(1).optional(),
						target_date: z.string().regex(DATE_RE).optional(),
						notes: z.string().optional(),
					})
					.optional(),
				remove_strength_goal_exercise: z
					.string()
					.optional()
					.describe("Remove strength goal by exercise ID/name."),
			},
			annotations: {
				readOnlyHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async (args) => {
			try {
				return jsonToolResult(await updateTargets(deps, args));
			} catch (error) {
				return handleToolError("update_targets", error);
			}
		},
	);

	return server;
}
