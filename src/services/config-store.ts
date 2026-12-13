import { z } from "zod";
import {
	CustomFoodsConfigSchema,
	ExercisesConfigSchema,
	RoutinesConfigSchema,
	TargetsConfigSchema,
	parseConfigText,
} from "../config-validation.ts";
import type { StorageBackend } from "../storage/interface.ts";
import {
	getLocalDateString,
	type CustomFoodsConfig,
	type ExercisesConfig,
	type RoutinesConfig,
	type TargetsConfig,
} from "../types.ts";

export function makeDefaultTargets(timezone: string): TargetsConfig {
	return {
		schema_version: 1,
		updated_at: getLocalDateString(timezone),
		timezone,
		units: { weight: "kg", energy: "kcal" },
		nutrition: {
			kcal: 2500,
			kj: 10460,
			protein_g: 180,
			carbs_g: 280,
			fat_g: 70,
		},
		bodyweight: {
			goal_type: null,
			target_weight_kg: null,
			target_rate_kg_per_week: null,
			target_date: null,
		},
		strength_goals: [],
	};
}

export function makeEntryId(prefix: string): string {
	const rand = crypto.randomUUID().slice(0, 8);
	return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function toolErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function loadConfig<T>(
	storage: StorageBackend,
	path: string,
	schema: z.ZodType<T>,
	fallback: () => T,
): Promise<T> {
	const file = await storage.readText(path);
	if (!file) return fallback();
	return parseConfigText(path, schema, file.content);
}

export async function loadExercises(storage: StorageBackend): Promise<ExercisesConfig> {
	return loadConfig<ExercisesConfig>(
		storage,
		"config/exercises.json",
		ExercisesConfigSchema,
		() => ({
			schema_version: 1,
			exercises: [],
		}),
	);
}

export async function loadRoutines(storage: StorageBackend): Promise<RoutinesConfig> {
	return loadConfig<RoutinesConfig>(storage, "config/routines.json", RoutinesConfigSchema, () => ({
		schema_version: 1,
		rotation: [],
		splits: {},
	}));
}

export async function loadTargets(
	storage: StorageBackend,
	fallbackTz: string,
): Promise<TargetsConfig> {
	return loadConfig<TargetsConfig>(storage, "config/targets.json", TargetsConfigSchema, () =>
		makeDefaultTargets(fallbackTz),
	);
}

export async function loadCustomFoods(storage: StorageBackend): Promise<CustomFoodsConfig> {
	return loadConfig<CustomFoodsConfig>(
		storage,
		"config/custom_foods.json",
		CustomFoodsConfigSchema,
		() => ({ schema_version: 1, foods: [] }),
	);
}
