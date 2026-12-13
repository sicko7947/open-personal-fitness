import { loadCustomFoods, loadTargets, makeEntryId } from "./config-store.ts";
import { ToolError, loadJsonlInRange, type ServiceDeps } from "./shared.ts";
import { lookupBarcodeOnOpenFoodFacts, searchFoodsOnOpenFoodFacts } from "./open-food-facts.ts";
import {
	getLocalDateString,
	normalizeKey,
	roundTo,
	slugifyId,
	type CustomFood,
	type CustomFoodsConfig,
	type NutritionConfidence,
	type NutritionLogEntry,
} from "../types.ts";

export interface LookupFoodArgs {
	barcode?: string;
	query?: string;
	refresh?: boolean;
	limit?: number;
}

export interface NutritionItemInput {
	food_name: string;
	food_id?: string;
	barcode?: string;
	grams?: number;
	servings?: number;
	kcal?: number;
	protein_g?: number;
	carbs_g?: number;
	fat_g?: number;
	confidence?: NutritionConfidence;
	meal?: string;
	notes?: string;
	save_as_custom?: boolean;
}

export interface LogNutritionArgs {
	date?: string;
	items: NutritionItemInput[];
}

export async function loadNutritionInRange(
	storage: ServiceDeps["storage"],
	startDate: string,
	endDate: string,
): Promise<NutritionLogEntry[]> {
	return loadJsonlInRange<NutritionLogEntry>(
		storage,
		"logs/nutrition",
		startDate,
		endDate,
		"month",
	);
}

function findCustomFood(
	foods: CustomFood[],
	opts: { foodId?: string; barcode?: string; query?: string },
): CustomFood[] {
	const cleanBarcode = opts.barcode?.replace(/\D+/g, "");
	if (cleanBarcode) {
		const hit = foods.find((f) => f.barcode === cleanBarcode);
		if (hit) return [hit];
	}
	if (opts.foodId) {
		const idLower = opts.foodId.trim().toLowerCase();
		const hit = foods.find((f) => f.id.toLowerCase() === idLower);
		if (hit) return [hit];
	}
	if (opts.query) {
		const norm = normalizeKey(opts.query);
		const exact = foods.filter(
			(f) =>
				normalizeKey(f.name) === norm ||
				normalizeKey(f.id) === norm ||
				f.aliases.some((a) => normalizeKey(a) === norm),
		);
		if (exact.length > 0) return exact;
		return foods.filter(
			(f) =>
				normalizeKey(f.name).includes(norm) ||
				(f.brand ? normalizeKey(f.brand).includes(norm) : false) ||
				f.aliases.some((a) => normalizeKey(a).includes(norm)),
		);
	}
	return [];
}

async function upsertCustomFood(
	storage: ServiceDeps["storage"],
	food: CustomFood,
	commitMessage: string,
): Promise<void> {
	await storage.mutateJson<CustomFoodsConfig>("config/custom_foods.json", commitMessage, (cur) => {
		const config: CustomFoodsConfig = cur ?? { schema_version: 1, foods: [] };
		const idx = config.foods.findIndex(
			(f) => f.id === food.id || (food.barcode && f.barcode === food.barcode),
		);
		if (idx >= 0) {
			const mergedAliases = Array.from(new Set([...config.foods[idx].aliases, ...food.aliases]));
			config.foods[idx] = { ...config.foods[idx], ...food, aliases: mergedAliases };
		} else {
			config.foods.push(food);
		}
		return config;
	});
}

export async function lookupFood(deps: ServiceDeps, args: LookupFoodArgs) {
	const { storage } = deps;
	const { barcode, query } = args;
	const refresh = args.refresh ?? false;
	const limit = args.limit ?? 5;

	if (!barcode && !query) {
		throw new ToolError("Provide at least one of `barcode` or `query`.");
	}
	const targets = await loadTargets(storage, deps.timezone);
	const today = getLocalDateString(targets.timezone || deps.timezone, deps.now());
	const customFoods = await loadCustomFoods(storage);

	if (!refresh) {
		const cached = findCustomFood(customFoods.foods, { barcode, query });
		if (cached.length > 0) {
			return {
				source: "custom_foods_cache",
				count: cached.length,
				foods: cached.slice(0, limit),
			};
		}
	}

	if (barcode) {
		const fetched = await lookupBarcodeOnOpenFoodFacts(barcode, today, deps.fetchImpl);
		if (!fetched) {
			return {
				source: "open_food_facts",
				found: false,
				barcode,
				message:
					"Barcode not found on Open Food Facts. You can still log it directly via log_nutrition (with save_as_custom=true to remember it next time).",
			};
		}
		await upsertCustomFood(
			storage,
			fetched,
			`config(foods): cache barcode ${fetched.barcode ?? barcode} (${fetched.name})`,
		);
		return {
			source: "open_food_facts",
			cached: true,
			count: 1,
			foods: [fetched],
		};
	}

	const results = await searchFoodsOnOpenFoodFacts(query!, today, limit, deps.fetchImpl);
	return {
		source: "open_food_facts_au",
		cached: false,
		count: results.length,
		foods: results,
	};
}

export async function logNutrition(deps: ServiceDeps, args: LogNutritionArgs) {
	const { storage } = deps;
	const targets = await loadTargets(storage, deps.timezone);
	const tz = targets.timezone || deps.timezone;
	const now = deps.now();
	const logDate = args.date ?? getLocalDateString(tz, now);
	const loggedAt = now.toISOString();
	const customCfg = await loadCustomFoods(storage);

	const entries: NutritionLogEntry[] = [];
	const newlyCached: string[] = [];

	for (const item of args.items) {
		let matchedFood: CustomFood | undefined;
		const hasExplicitMacros =
			item.kcal !== undefined ||
			item.protein_g !== undefined ||
			item.carbs_g !== undefined ||
			item.fat_g !== undefined;

		if (!hasExplicitMacros) {
			const hits = findCustomFood(customCfg.foods, {
				foodId: item.food_id,
				barcode: item.barcode,
				query: item.food_name,
			});
			matchedFood = hits[0];

			if (!matchedFood && item.barcode) {
				const fetched = await lookupBarcodeOnOpenFoodFacts(item.barcode, logDate, deps.fetchImpl);
				if (fetched) {
					matchedFood = fetched;
					customCfg.foods.push(fetched);
					await upsertCustomFood(
						storage,
						fetched,
						`config(foods): cache barcode ${fetched.barcode ?? item.barcode} (${fetched.name})`,
					);
					newlyCached.push(fetched.id);
				}
			}

			if (!matchedFood) {
				throw new ToolError(
					`No macros provided and "${item.food_name}" was not found in custom_foods.json. Either pass estimated kcal/protein_g/carbs_g/fat_g, or look up its barcode first.`,
				);
			}
		}

		let grams = item.grams;
		let kcal: number;
		let proteinG: number;
		let carbsG: number;
		let fatG: number;
		let confidence = item.confidence;

		if (matchedFood && !hasExplicitMacros) {
			if (grams === undefined && item.servings !== undefined) {
				grams = roundTo(item.servings * (matchedFood.serving_size_g ?? 100), 1);
			}
			if (grams === undefined) {
				grams = matchedFood.serving_size_g ?? 100;
			}
			const factor = grams / 100;
			kcal = roundTo(matchedFood.per_100g.kcal * factor, 1);
			proteinG = roundTo(matchedFood.per_100g.protein_g * factor, 1);
			carbsG = roundTo(matchedFood.per_100g.carbs_g * factor, 1);
			fatG = roundTo(matchedFood.per_100g.fat_g * factor, 1);
			confidence = confidence ?? "exact";
		} else {
			proteinG = roundTo(item.protein_g ?? 0, 1);
			carbsG = roundTo(item.carbs_g ?? 0, 1);
			fatG = roundTo(item.fat_g ?? 0, 1);
			kcal = roundTo(item.kcal ?? proteinG * 4 + carbsG * 4 + fatG * 9, 1);
			confidence = confidence ?? (item.grams !== undefined && item.barcode ? "exact" : "estimated");
		}

		if (item.save_as_custom && hasExplicitMacros) {
			const baseGrams = grams ?? 100;
			const scale = 100 / baseGrams;
			const customEntry: CustomFood = {
				id: item.food_id ?? slugifyId(item.food_name),
				name: item.food_name.trim(),
				barcode: item.barcode?.replace(/\D+/g, "") || undefined,
				aliases: [],
				per_100g: {
					kcal: roundTo(kcal * scale, 1),
					kj: roundTo(kcal * scale * 4.184, 1),
					protein_g: roundTo(proteinG * scale, 1),
					carbs_g: roundTo(carbsG * scale, 1),
					fat_g: roundTo(fatG * scale, 1),
				},
				serving_size_g: grams,
				source: "custom",
				updated_at: logDate,
			};
			await upsertCustomFood(
				storage,
				customEntry,
				`config(foods): save custom food ${customEntry.name}`,
			);
			newlyCached.push(customEntry.id);
		}

		entries.push({
			id: makeEntryId("nut"),
			date: logDate,
			logged_at: loggedAt,
			food_name: matchedFood?.name ?? item.food_name.trim(),
			...(matchedFood?.id || item.food_id ? { food_id: matchedFood?.id ?? item.food_id } : {}),
			...(matchedFood?.barcode || item.barcode
				? { barcode: matchedFood?.barcode ?? item.barcode }
				: {}),
			...(grams !== undefined ? { grams } : {}),
			...(item.servings !== undefined ? { servings: item.servings } : {}),
			kcal,
			protein_g: proteinG,
			carbs_g: carbsG,
			fat_g: fatG,
			confidence,
			...(item.meal ? { meal: item.meal } : {}),
			...(item.notes ? { notes: item.notes } : {}),
		});
	}

	const addedKcal = Math.round(entries.reduce((s, e) => s + e.kcal, 0));
	const ym = logDate.slice(0, 7);
	const writeResult = await storage.appendJsonl(
		`logs/nutrition/${ym}.jsonl`,
		entries,
		`log(nutrition): ${logDate} (${entries.length} items, +${addedKcal} kcal)`,
	);

	const todaysLogs = await loadNutritionInRange(storage, logDate, logDate);
	const totals = todaysLogs.reduce(
		(acc, e) => ({
			kcal: acc.kcal + e.kcal,
			protein_g: acc.protein_g + e.protein_g,
			carbs_g: acc.carbs_g + e.carbs_g,
			fat_g: acc.fat_g + e.fat_g,
			exact_count: acc.exact_count + (e.confidence === "exact" ? 1 : 0),
			estimated_count: acc.estimated_count + (e.confidence === "estimated" ? 1 : 0),
		}),
		{
			kcal: 0,
			protein_g: 0,
			carbs_g: 0,
			fat_g: 0,
			exact_count: 0,
			estimated_count: 0,
		},
	);

	const t = targets.nutrition;
	return {
		logged: true,
		date: logDate,
		file: writeResult.path,
		commit_sha: writeResult.commitSha,
		newly_cached_foods: newlyCached,
		added_items: entries,
		day_totals: {
			kcal: roundTo(totals.kcal, 1),
			protein_g: roundTo(totals.protein_g, 1),
			carbs_g: roundTo(totals.carbs_g, 1),
			fat_g: roundTo(totals.fat_g, 1),
			exact_entries: totals.exact_count,
			estimated_entries: totals.estimated_count,
		},
		targets: t,
		remaining: {
			kcal: roundTo(t.kcal - totals.kcal, 1),
			protein_g: roundTo(t.protein_g - totals.protein_g, 1),
			carbs_g: roundTo(t.carbs_g - totals.carbs_g, 1),
			fat_g: roundTo(t.fat_g - totals.fat_g, 1),
		},
		progress_pct: {
			kcal: t.kcal > 0 ? roundTo((totals.kcal / t.kcal) * 100, 1) : 0,
			protein_g: t.protein_g > 0 ? roundTo((totals.protein_g / t.protein_g) * 100, 1) : 0,
			carbs_g: t.carbs_g > 0 ? roundTo((totals.carbs_g / t.carbs_g) * 100, 1) : 0,
			fat_g: t.fat_g > 0 ? roundTo((totals.fat_g / t.fat_g) * 100, 1) : 0,
		},
	};
}
