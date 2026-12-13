import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import customFoodsSeed from "./fixtures/custom_foods.json";
import exercisesSeed from "./fixtures/exercises.json";
import routinesSeed from "./fixtures/routines.json";
import targetsSeed from "./fixtures/targets.json";
import { createWorkerHandler } from "../src/index.ts";
import { MemoryStorageBackend } from "../src/storage/memory.ts";

function makeSeededStorage() {
	return new MemoryStorageBackend({
		"config/exercises.json": JSON.stringify(exercisesSeed),
		"config/routines.json": JSON.stringify(routinesSeed),
		"config/targets.json": JSON.stringify(targetsSeed),
		"config/custom_foods.json": JSON.stringify(customFoodsSeed),
	});
}

async function callMcp(
	handler: ReturnType<typeof createWorkerHandler>,
	body: Record<string, unknown>,
	token = "secret-test-token",
) {
	const response = await handler.fetch(
		new Request("https://fitness.example.com/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
			body: JSON.stringify(body),
		}),
	);
	return response;
}

describe("Fitness OS Worker & MCP tools", () => {
	it("serves minimal /health without leaking repository metadata and hides /", async () => {
		const healthRes = await SELF.fetch("https://example.com/health");
		expect(healthRes.status).toBe(200);
		const body = await healthRes.text();
		expect(JSON.parse(body)).toEqual({ status: "ok" });
		expect(body).not.toContain("example-user");
		expect(body).not.toContain("github");

		const rootRes = await SELF.fetch("https://example.com/");
		expect(rootRes.status).toBe(404);
	});

	it("enforces Bearer auth on /mcp", async () => {
		const storage = makeSeededStorage();
		const handler = createWorkerHandler({
			storage,
			envOverride: {
				GITHUB_REPO: "example-user/open-personal-fitness",
				GITHUB_BRANCH: "main",
				TIMEZONE: "UTC",
				MCP_AUTH_TOKEN: "secret-test-token",
			},
		});

		const noAuth = await callMcp(handler, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "");
		expect(noAuth.status).toBe(401);

		const wrongAuth = await callMcp(
			handler,
			{ jsonrpc: "2.0", id: 1, method: "tools/list" },
			"wrong-token",
		);
		expect(wrongAuth.status).toBe(401);
	});

	it("lists all 8 MCP tools and executes end-to-end workout, food, body, routine, target, and query workflows", async () => {
		const storage = makeSeededStorage();
		const mockFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("9300675024235")) {
				return Response.json({
					status: 1,
					code: "9300675024235",
					product: {
						code: "9300675024235",
						product_name: "High Protein Yoghurt",
						brands: "YoPRO",
						serving_size: "160g",
						nutriments: {
							"energy-kcal_100g": 65,
							proteins_100g: 9.5,
							carbohydrates_100g: 5.0,
							fat_g: 0.4,
							fat_100g: 0.4,
						},
					},
				});
			}
			return new Response("Not Found", { status: 404 });
		};

		const handler = createWorkerHandler({
			storage,
			fetchImpl: mockFetch,
			now: () => new Date("2026-12-12T04:00:00Z"), // 2026-12-12 04:00 UTC
			envOverride: {
				GITHUB_REPO: "example-user/open-personal-fitness",
				GITHUB_BRANCH: "main",
				TIMEZONE: "UTC",
				MCP_AUTH_TOKEN: "secret-test-token",
			},
		});

		const callTool = async (name: string, args: Record<string, unknown>) => {
			const res = await callMcp(handler, {
				jsonrpc: "2.0",
				id: Math.floor(Math.random() * 10000),
				method: "tools/call",
				params: { name, arguments: args },
			});
			expect(res.status).toBe(200);
			const rpc = (await res.json()) as {
				result: { isError?: boolean; content: Array<{ type: string; text: string }> };
			};
			expect(rpc.result.isError).not.toBe(true);
			return JSON.parse(rpc.result.content[0].text) as Record<string, unknown>;
		};

		// 1. tools/list
		const listRes = await callMcp(handler, { jsonrpc: "2.0", id: 1, method: "tools/list" });
		expect(listRes.status).toBe(200);
		const listRpc = (await listRes.json()) as {
			result: { tools: Array<{ name: string }> };
		};
		const toolNames = listRpc.result.tools.map((t) => t.name).toSorted();
		expect(toolNames).toEqual([
			"get_workout_plan",
			"log_body_metric",
			"log_nutrition",
			"log_workout",
			"lookup_food",
			"query_fitness_data",
			"update_routine",
			"update_targets",
		]);

		// 2. get_workout_plan for PUSH A (uses real Drive seed data)
		const plan = await callTool("get_workout_plan", { split: "push a" });
		expect(plan.split).toBe("PUSH A");
		const planExercises = plan.exercises as Array<{
			slot: string;
			exercise_id: string;
			baseline_reference?: string;
		}>;
		expect(planExercises).toHaveLength(7);
		expect(planExercises[0].exercise_id).toBe("low_incline_smith_bench_press");
		expect(planExercises[0].baseline_reference).toBeUndefined();

		// 3. log_workout using Chinese alias + English name
		const wk = await callTool("log_workout", {
			split: "PUSH A",
			entries: [
				{
					exercise: "史密斯上斜卧推",
					sets: [
						{ weight_kg: 70, reps: 9, rpe: 8 },
						{ weight_kg: 70, reps: 9, rpe: 8.5 },
						{ weight_kg: 70, reps: 8, rpe: 9 },
					],
				},
				{
					exercise: "Weighted Dips",
					sets: [
						{ weight_kg: 15, reps: 10 },
						{ weight_kg: 15, reps: 10 },
						{ weight_kg: 15, reps: 10 },
					],
				},
			],
		});
		expect(wk.logged).toBe(true);
		expect(wk.date).toBe("2026-12-12");
		expect(wk.total_sets).toBe(6);

		// 4. update_routine swap exercise A to BB Bench Press without losing history
		const swapped = await callTool("update_routine", {
			split: "PUSH A",
			action: "replace",
			replace_exercise: "A",
			exercise: "BB Bench Press",
		});
		expect(swapped.updated).toBe(true);
		const updatedPlan = await callTool("get_workout_plan", { split: "PUSH A" });
		const updatedExercises = updatedPlan.exercises as Array<{ exercise_id: string }>;
		expect(updatedExercises[0].exercise_id).toBe("bb_bench_press");

		// 5. lookup_food barcode -> hits mock Open Food Facts & caches to custom_foods.json
		const lookedUp = await callTool("lookup_food", { barcode: "9300675024235" });
		expect(lookedUp.source).toBe("open_food_facts");
		expect(lookedUp.cached).toBe(true);

		// Second lookup hits cache
		const cachedLookup = await callTool("lookup_food", { barcode: "9300675024235" });
		expect(cachedLookup.source).toBe("custom_foods_cache");

		// 6. log_nutrition mixing exact cached barcode food + estimated dining out
		const nut = await callTool("log_nutrition", {
			items: [
				{ food_name: "YoPRO", barcode: "9300675024235", grams: 320, meal: "breakfast" },
				{
					food_name: "一碗牛肉面",
					kcal: 680,
					protein_g: 35,
					carbs_g: 78,
					fat_g: 22,
					confidence: "estimated",
					meal: "lunch",
				},
			],
		});
		expect(nut.logged).toBe(true);
		const dayTotals = nut.day_totals as {
			kcal: number;
			protein_g: number;
			exact_entries: number;
			estimated_entries: number;
		};
		expect(dayTotals.kcal).toBe(888); // 208 + 680
		expect(dayTotals.protein_g).toBe(65.4); // 30.4 + 35
		expect(dayTotals.exact_entries).toBe(1);
		expect(dayTotals.estimated_entries).toBe(1);
		const remaining = nut.remaining as { kcal: number; protein_g: number };
		expect(remaining.kcal).toBe(1612); // 2500 - 888
		expect(remaining.protein_g).toBe(114.6); // 180 - 65.4

		// 7. log_body_metric & update_targets
		const bm = await callTool("log_body_metric", {
			weight_kg: 80.0,
			meta: { sleep_hours: 7.5, energy: 8 },
		});
		expect(bm.logged).toBe(true);
		expect(bm.rolling_7d_kg).toBe(80.0);

		const tgt = await callTool("update_targets", {
			bodyweight: { goal_type: "bulk", target_weight_kg: 85, target_rate_kg_per_week: 0.25 },
			upsert_strength_goal: { exercise: "BB Bench Press", target_weight_kg: 100, target_reps: 5 },
		});
		expect(tgt.updated).toBe(true);

		// 8. query_fitness_data overview
		const query = await callTool("query_fitness_data", { domain: "overview", days: 30 });
		expect(query.domain).toBe("overview");
		const workoutsOut = query.workouts as { total_entries: number };
		expect(workoutsOut.total_entries).toBe(2);
		const bodyOut = query.body as { latest_weight_kg: number };
		expect(bodyOut.latest_weight_kg).toBe(80.0);
	});

	it("does not register an exercise when a routine mutation is invalid", async () => {
		const storage = makeSeededStorage();
		const handler = createWorkerHandler({
			storage,
			envOverride: {
				GITHUB_REPO: "example-user/open-personal-fitness",
				GITHUB_BRANCH: "main",
				TIMEZONE: "UTC",
				MCP_AUTH_TOKEN: "secret-test-token",
			},
		});

		const res = await callMcp(handler, {
			jsonrpc: "2.0",
			id: 77,
			method: "tools/call",
			params: {
				name: "update_routine",
				arguments: {
					split: "DOES NOT EXIST",
					action: "replace",
					replace_exercise: "A",
					exercise: "Orphan Test Lift",
				},
			},
		});
		const rpc = (await res.json()) as { result?: { isError?: boolean } };
		expect(rpc.result?.isError).toBe(true);

		const exercisesFile = await storage.readText("config/exercises.json");
		const exercises = JSON.parse(exercisesFile!.content) as {
			exercises: Array<{ id: string }>;
		};
		expect(exercises.exercises.some((e) => e.id === "orphan_test_lift")).toBe(false);
	});
});
