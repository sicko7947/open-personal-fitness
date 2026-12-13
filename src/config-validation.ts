import { z } from "zod";
import {
	MUSCLE_GROUPS,
	type CustomFoodsConfig,
	type ExercisesConfig,
	type RoutinesConfig,
	type TargetsConfig,
} from "./types.ts";

const SchemaVersionSchema = z.literal(1);

const MuscleGroupSchema = z.enum(MUSCLE_GROUPS);

const ExerciseDefinitionSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
	aliases: z.array(z.string()),
	muscle_group: MuscleGroupSchema,
	secondary_muscles: z.array(MuscleGroupSchema),
	pattern: z.string().min(1),
	unilateral: z.boolean(),
	equipment: z.string().optional(),
});

export const ExercisesConfigSchema: z.ZodType<ExercisesConfig> = z.object({
	schema_version: SchemaVersionSchema,
	exercises: z.array(ExerciseDefinitionSchema),
});

const RoutineExerciseSchema = z.object({
	slot: z.string().min(1),
	exercise_id: z.string().min(1),
	target_sets: z.number(),
	target_reps: z.string(),
	active: z.boolean(),
	baseline_reference: z.string().optional(),
	notes: z.string().optional(),
});

const SplitPlanSchema = z.object({
	focus: z.string(),
	exercises: z.array(RoutineExerciseSchema),
});

export const RoutinesConfigSchema: z.ZodType<RoutinesConfig> = z.object({
	schema_version: SchemaVersionSchema,
	rotation: z.array(z.string()),
	splits: z.record(z.string(), SplitPlanSchema),
});

const NutritionTargetSchema = z.object({
	kcal: z.number(),
	kj: z.number(),
	protein_g: z.number(),
	carbs_g: z.number(),
	fat_g: z.number(),
});

const BodyweightGoalSchema = z.object({
	goal_type: z.enum(["bulk", "cut", "maintain", "recomp"]).nullable(),
	target_weight_kg: z.number().nullable(),
	target_rate_kg_per_week: z.number().nullable(),
	target_date: z.string().nullable(),
});

const StrengthGoalSchema = z.object({
	exercise_id: z.string().min(1),
	target_e1rm_kg: z.number().optional(),
	target_weight_kg: z.number().optional(),
	target_reps: z.number().optional(),
	target_date: z.string().optional(),
	notes: z.string().optional(),
});

export const TargetsConfigSchema: z.ZodType<TargetsConfig> = z.object({
	schema_version: SchemaVersionSchema,
	updated_at: z.string(),
	timezone: z.string().min(1),
	units: z.object({
		weight: z.literal("kg"),
		energy: z.literal("kcal"),
	}),
	nutrition: NutritionTargetSchema,
	bodyweight: BodyweightGoalSchema,
	strength_goals: z.array(StrengthGoalSchema),
});

const MacrosPer100gSchema = z.object({
	kcal: z.number(),
	kj: z.number().optional(),
	protein_g: z.number(),
	carbs_g: z.number(),
	fat_g: z.number(),
});

const CustomFoodSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
	brand: z.string().optional(),
	barcode: z.string().optional(),
	aliases: z.array(z.string()),
	per_100g: MacrosPer100gSchema,
	serving_size_g: z.number().optional(),
	serving_label: z.string().optional(),
	source: z.enum(["custom", "open_food_facts"]),
	updated_at: z.string(),
});

export const CustomFoodsConfigSchema: z.ZodType<CustomFoodsConfig> = z.object({
	schema_version: SchemaVersionSchema,
	foods: z.array(CustomFoodSchema),
});

interface ConfigIssue {
	path: PropertyKey[];
	message: string;
}

function describeConfigIssues(issues: readonly ConfigIssue[]): string {
	return issues
		.map((issue) => {
			const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
			return `${path}: ${issue.message}`;
		})
		.join("; ");
}

export function parseConfigData<T>(path: string, schema: z.ZodType<T>, data: unknown): T {
	const result = schema.safeParse(data);
	if (!result.success) {
		throw new Error(`Invalid config "${path}": ${describeConfigIssues(result.error.issues)}`);
	}
	return result.data;
}

export function parseConfigText<T>(path: string, schema: z.ZodType<T>, text: string): T {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Invalid JSON in "${path}": ${detail}`);
	}
	return parseConfigData(path, schema, data);
}
