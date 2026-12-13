import {
	analyzeBodyMetrics,
	analyzeNutrition,
	analyzeWorkouts,
	buildForecast,
	calculateE1rm,
} from "./analytics.ts";
import { loadBodyMetricsInRange } from "./body.ts";
import { loadExercises, loadTargets, makeDefaultTargets } from "./config-store.ts";
import { loadNutritionInRange } from "./nutrition.ts";
import { type ServiceDeps } from "./shared.ts";
import { loadWorkoutsInRange } from "./workouts.ts";
import {
	addDays,
	findExercise,
	getLocalDateString,
	normalizeKey,
	slugifyId,
	type BodyweightGoalType,
	type MuscleGroup,
	type TargetsConfig,
} from "../types.ts";

export interface UpdateTargetsArgs {
	nutrition?: {
		kcal?: number;
		kj?: number;
		protein_g?: number;
		carbs_g?: number;
		fat_g?: number;
	};
	bodyweight?: {
		goal_type?: BodyweightGoalType | null;
		target_weight_kg?: number | null;
		target_rate_kg_per_week?: number | null;
		target_date?: string | null;
	};
	upsert_strength_goal?: {
		exercise: string;
		target_e1rm_kg?: number;
		target_weight_kg?: number;
		target_reps?: number;
		target_date?: string;
		notes?: string;
	};
	remove_strength_goal_exercise?: string;
}

export interface QueryFitnessDataArgs {
	domain: "overview" | "workouts" | "nutrition" | "body" | "forecast";
	days: number;
	exercise?: string;
	muscle_group?: MuscleGroup;
	pattern?: string;
	split?: string;
	target_weight_kg?: number;
	target_e1rm_kg?: number;
	include_raw?: boolean;
}

export async function updateTargets(deps: ServiceDeps, args: UpdateTargetsArgs) {
	const { storage } = deps;
	const exercisesCfg = await loadExercises(storage);
	const today = getLocalDateString(deps.timezone, deps.now());

	const result = await storage.mutateJson<TargetsConfig>(
		"config/targets.json",
		`config(targets): update fitness targets (${today})`,
		(cur) => {
			const cfg: TargetsConfig = cur ?? makeDefaultTargets(deps.timezone);
			cfg.updated_at = today;

			if (args.nutrition) {
				const nextProtein = args.nutrition.protein_g ?? cfg.nutrition.protein_g;
				const nextCarbs = args.nutrition.carbs_g ?? cfg.nutrition.carbs_g;
				const nextFat = args.nutrition.fat_g ?? cfg.nutrition.fat_g;
				const nextKcal =
					args.nutrition.kcal ??
					(args.nutrition.protein_g !== undefined ||
					args.nutrition.carbs_g !== undefined ||
					args.nutrition.fat_g !== undefined
						? Math.round(nextProtein * 4 + nextCarbs * 4 + nextFat * 9)
						: cfg.nutrition.kcal);
				const nextKj = args.nutrition.kj ?? Math.round(nextKcal * 4.184);
				cfg.nutrition = {
					kcal: nextKcal,
					kj: nextKj,
					protein_g: nextProtein,
					carbs_g: nextCarbs,
					fat_g: nextFat,
				};
			}

			if (args.bodyweight) {
				cfg.bodyweight = {
					...cfg.bodyweight,
					...args.bodyweight,
				};
			}

			if (args.upsert_strength_goal) {
				const g = args.upsert_strength_goal;
				const matched = findExercise(exercisesCfg.exercises, g.exercise);
				const exId = matched?.id ?? slugifyId(g.exercise);
				const computedE1rm =
					g.target_e1rm_kg ??
					(g.target_weight_kg && g.target_reps
						? calculateE1rm(g.target_weight_kg, g.target_reps)
						: undefined);
				const nextGoal = {
					exercise_id: exId,
					...(computedE1rm !== undefined ? { target_e1rm_kg: computedE1rm } : {}),
					...(g.target_weight_kg !== undefined ? { target_weight_kg: g.target_weight_kg } : {}),
					...(g.target_reps !== undefined ? { target_reps: g.target_reps } : {}),
					...(g.target_date ? { target_date: g.target_date } : {}),
					...(g.notes ? { notes: g.notes } : {}),
				};
				const idx = cfg.strength_goals.findIndex((x) => x.exercise_id === exId);
				if (idx >= 0) {
					cfg.strength_goals[idx] = nextGoal;
				} else {
					cfg.strength_goals.push(nextGoal);
				}
			}

			if (args.remove_strength_goal_exercise) {
				const matched = findExercise(exercisesCfg.exercises, args.remove_strength_goal_exercise);
				const targetId = matched?.id ?? slugifyId(args.remove_strength_goal_exercise);
				cfg.strength_goals = cfg.strength_goals.filter((g) => g.exercise_id !== targetId);
			}

			return cfg;
		},
	);

	return {
		updated: true,
		commit_sha: result.commitSha,
		targets: result.data,
	};
}

export async function queryFitnessData(deps: ServiceDeps, args: QueryFitnessDataArgs) {
	const { storage } = deps;
	const targets = await loadTargets(storage, deps.timezone);
	const tz = targets.timezone || deps.timezone;
	const endDate = getLocalDateString(tz, deps.now());
	const startDate = addDays(endDate, -(args.days - 1));

	const needWorkouts =
		args.domain === "overview" || args.domain === "workouts" || args.domain === "forecast";
	const needNutrition =
		args.domain === "overview" || args.domain === "nutrition" || args.domain === "forecast";
	const needBody =
		args.domain === "overview" || args.domain === "body" || args.domain === "forecast";

	const [exercisesCfg, rawWorkouts, rawNutrition, rawBody] = await Promise.all([
		needWorkouts ? loadExercises(storage) : Promise.resolve({ schema_version: 1, exercises: [] }),
		needWorkouts ? loadWorkoutsInRange(storage, startDate, endDate) : Promise.resolve([]),
		needNutrition ? loadNutritionInRange(storage, startDate, endDate) : Promise.resolve([]),
		needBody ? loadBodyMetricsInRange(storage, startDate, endDate) : Promise.resolve([]),
	]);

	let resolvedExerciseId: string | undefined;
	let filteredWorkouts = rawWorkouts;
	if (args.exercise) {
		const matched = findExercise(exercisesCfg.exercises, args.exercise);
		resolvedExerciseId = matched?.id ?? slugifyId(args.exercise);
		filteredWorkouts = filteredWorkouts.filter(
			(w) =>
				w.exercise_id === resolvedExerciseId ||
				normalizeKey(w.exercise_name).includes(normalizeKey(args.exercise!)),
		);
	}
	if (args.muscle_group) {
		filteredWorkouts = filteredWorkouts.filter((w) => w.muscle_group === args.muscle_group);
	}
	if (args.pattern) {
		const patNorm = normalizeKey(args.pattern);
		filteredWorkouts = filteredWorkouts.filter((w) => normalizeKey(w.pattern) === patNorm);
	}
	if (args.split) {
		const splitNorm = normalizeKey(args.split);
		filteredWorkouts = filteredWorkouts.filter((w) => normalizeKey(w.split) === splitNorm);
	}

	const workoutAnalytics = needWorkouts
		? analyzeWorkouts(filteredWorkouts, exercisesCfg.exercises, args.days)
		: undefined;
	const nutritionAnalytics = needNutrition
		? analyzeNutrition(rawNutrition, targets.nutrition)
		: undefined;
	const bodyAnalytics = needBody ? analyzeBodyMetrics(rawBody) : undefined;

	const forecast =
		(args.domain === "overview" || args.domain === "forecast") &&
		workoutAnalytics &&
		nutritionAnalytics &&
		bodyAnalytics
			? buildForecast({
					asOf: endDate,
					workouts: workoutAnalytics,
					nutrition: nutritionAnalytics,
					body: bodyAnalytics,
					targets,
					targetWeightOverride: args.target_weight_kg,
					targetE1rmOverride: args.target_e1rm_kg,
					exerciseFilter: resolvedExerciseId,
				})
			: undefined;

	return {
		window: { start_date: startDate, end_date: endDate, days: args.days },
		domain: args.domain,
		...(workoutAnalytics ? { workouts: workoutAnalytics } : {}),
		...(nutritionAnalytics ? { nutrition: nutritionAnalytics } : {}),
		...(bodyAnalytics ? { body: bodyAnalytics } : {}),
		...(forecast ? { forecast } : {}),
		...(args.include_raw
			? {
					raw: {
						...(needWorkouts ? { workouts: filteredWorkouts } : {}),
						...(needNutrition ? { nutrition: rawNutrition } : {}),
						...(needBody ? { body: rawBody } : {}),
					},
				}
			: {}),
	};
}
