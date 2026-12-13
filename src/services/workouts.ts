import { summarizeSets } from "./analytics.ts";
import { loadExercises, loadRoutines, loadTargets, makeEntryId } from "./config-store.ts";
import { ToolError, compareLogEntries, loadJsonlInRange, type ServiceDeps } from "./shared.ts";
import {
	findExercise,
	findSplitKey,
	getLocalDateString,
	inferMuscleAndPattern,
	normalizeKey,
	roundTo,
	slugifyId,
	type ExerciseDefinition,
	type ExercisesConfig,
	type MuscleGroup,
	type SetCompletionStatus,
	type WorkoutLogEntry,
	type WorkoutSet,
} from "../types.ts";

export interface LogWorkoutEntryInput {
	exercise: string;
	sets: Array<{
		weight_kg: number;
		reps: number;
		completed?: SetCompletionStatus;
		rpe?: number;
		notes?: string;
	}>;
	notes?: string;
	muscle_group?: MuscleGroup;
	pattern?: string;
}

export interface LogWorkoutArgs {
	split: string;
	date?: string;
	session_notes?: string;
	entries: LogWorkoutEntryInput[];
}

export async function loadWorkoutsInRange(
	storage: ServiceDeps["storage"],
	startDate: string,
	endDate: string,
): Promise<WorkoutLogEntry[]> {
	return loadJsonlInRange<WorkoutLogEntry>(storage, "logs/workouts", startDate, endDate, "month");
}

async function loadRecentWorkouts(
	storage: ServiceDeps["storage"],
	limitMonths = 6,
): Promise<WorkoutLogEntry[]> {
	const files = (await storage.listFiles("logs/workouts"))
		.filter((path) => path.endsWith(".jsonl"))
		.slice(-limitMonths);
	if (files.length === 0) return [];
	const chunks = await Promise.all(files.map((path) => storage.readJsonl<WorkoutLogEntry>(path)));
	return chunks.flat().toSorted(compareLogEntries);
}

export async function getWorkoutPlan(deps: ServiceDeps, args: { split?: string }) {
	const { storage } = deps;
	const [routines, exercisesCfg, recentLogs] = await Promise.all([
		loadRoutines(storage),
		loadExercises(storage),
		loadRecentWorkouts(storage, 6),
	]);

	const exerciseById = new Map(exercisesCfg.exercises.map((e) => [e.id, e]));
	const latestByExercise = new Map<string, WorkoutLogEntry>();
	for (const log of recentLogs) {
		latestByExercise.set(log.exercise_id, log);
	}

	const lastLog = recentLogs.length > 0 ? recentLogs[recentLogs.length - 1] : null;
	let suggestedNextSplit = routines.rotation[0] ?? Object.keys(routines.splits)[0] ?? null;
	if (lastLog && routines.rotation.length > 0) {
		const idx = routines.rotation.findIndex((s) => normalizeKey(s) === normalizeKey(lastLog.split));
		if (idx >= 0) {
			suggestedNextSplit = routines.rotation[(idx + 1) % routines.rotation.length];
		}
	}

	if (!args.split) {
		const splitsSummary = Object.entries(routines.splits).map(([name, plan]) => ({
			split: name,
			focus: plan.focus,
			active_exercises: plan.exercises.filter((e) => e.active).length,
			exercises: plan.exercises
				.filter((e) => e.active)
				.map((e) => ({
					slot: e.slot,
					exercise_id: e.exercise_id,
					name: exerciseById.get(e.exercise_id)?.name ?? e.exercise_id,
					target: `${e.target_sets} x ${e.target_reps}`,
				})),
		}));

		return {
			rotation: routines.rotation,
			last_session: lastLog ? { date: lastLog.date, split: lastLog.split } : null,
			suggested_next_split: suggestedNextSplit,
			splits: splitsSummary,
		};
	}

	const splitKey = findSplitKey(routines, args.split);
	if (!splitKey) {
		throw new ToolError(
			`Unknown split "${args.split}". Available splits: ${Object.keys(routines.splits).join(", ")}.`,
		);
	}

	const plan = routines.splits[splitKey];
	const items = plan.exercises
		.filter((item) => item.active)
		.map((item) => {
			const def = exerciseById.get(item.exercise_id);
			const last = latestByExercise.get(item.exercise_id);
			return {
				slot: item.slot,
				exercise_id: item.exercise_id,
				name: def?.name ?? item.exercise_id,
				muscle_group: def?.muscle_group ?? "full_body",
				pattern: def?.pattern ?? "general",
				unilateral: def?.unilateral ?? false,
				target_sets: item.target_sets,
				target_reps: item.target_reps,
				notes: item.notes,
				last_logged: last
					? {
							date: last.date,
							split: last.split,
							sets: last.sets,
							top_weight_kg: last.top_weight_kg,
							top_reps: last.top_reps,
							e1rm_kg: last.e1rm_kg,
							completed_all: last.completed_all,
							notes: last.notes,
						}
					: null,
				baseline_reference: !last && item.baseline_reference ? item.baseline_reference : undefined,
			};
		});

	return {
		split: splitKey,
		focus: plan.focus,
		exercises: items,
	};
}

export async function logWorkout(deps: ServiceDeps, args: LogWorkoutArgs) {
	const { storage } = deps;
	const targets = await loadTargets(storage, deps.timezone);
	const tz = targets.timezone || deps.timezone;
	const now = deps.now();
	const workoutDate = args.date ?? getLocalDateString(tz, now);
	const loggedAt = now.toISOString();

	const [routines, exercisesCfg, recentLogs] = await Promise.all([
		loadRoutines(storage),
		loadExercises(storage),
		loadRecentWorkouts(storage, 6),
	]);

	const canonicalSplit = findSplitKey(routines, args.split) ?? args.split.trim().toUpperCase();
	const newExercises: ExerciseDefinition[] = [];
	const workingCatalog = [...exercisesCfg.exercises];

	const prevBestE1rm = new Map<string, number>();
	const prevLastByEx = new Map<string, WorkoutLogEntry>();
	for (const log of recentLogs) {
		const best = prevBestE1rm.get(log.exercise_id) ?? 0;
		if (log.e1rm_kg > best) prevBestE1rm.set(log.exercise_id, log.e1rm_kg);
		prevLastByEx.set(log.exercise_id, log);
	}

	const logEntries: WorkoutLogEntry[] = [];
	const comparisons: Array<Record<string, unknown>> = [];

	for (const item of args.entries) {
		let def = findExercise(workingCatalog, item.exercise);
		if (!def) {
			const inferred = inferMuscleAndPattern(item.exercise);
			def = {
				id: slugifyId(item.exercise),
				name: item.exercise.trim(),
				aliases: [],
				muscle_group: item.muscle_group ?? inferred.muscle_group,
				secondary_muscles: [],
				pattern: item.pattern ?? inferred.pattern,
				unilateral: inferred.unilateral,
			};
			workingCatalog.push(def);
			newExercises.push(def);
		}

		const normalizedSets: WorkoutSet[] = item.sets.map((s, idx) => ({
			set_num: idx + 1,
			weight_kg: roundTo(s.weight_kg, 2),
			reps: s.reps,
			completed: s.completed ?? "Y",
			...(s.rpe !== undefined ? { rpe: s.rpe } : {}),
			...(s.notes ? { notes: s.notes } : {}),
		}));

		const stats = summarizeSets(normalizedSets);
		const entry: WorkoutLogEntry = {
			id: makeEntryId("wk"),
			date: workoutDate,
			logged_at: loggedAt,
			split: canonicalSplit,
			exercise_id: def.id,
			exercise_name: def.name,
			muscle_group: def.muscle_group,
			pattern: def.pattern,
			unilateral: def.unilateral,
			sets: normalizedSets,
			...stats,
			...(item.notes ? { notes: item.notes } : {}),
			...(args.session_notes ? { session_notes: args.session_notes } : {}),
		};
		logEntries.push(entry);

		const prev = prevLastByEx.get(def.id);
		const bestBefore = prevBestE1rm.get(def.id) ?? 0;
		comparisons.push({
			exercise_id: def.id,
			exercise_name: def.name,
			sets_logged: normalizedSets.length,
			top_set: `${stats.top_weight_kg}kg x ${stats.top_reps}`,
			e1rm_kg: stats.e1rm_kg,
			total_volume_kg: stats.total_volume_kg,
			e1rm_delta_vs_last: prev ? roundTo(stats.e1rm_kg - prev.e1rm_kg, 2) : null,
			is_new_e1rm_pr: bestBefore > 0 && stats.e1rm_kg > bestBefore,
		});
	}

	if (newExercises.length > 0) {
		await storage.mutateJson<ExercisesConfig>(
			"config/exercises.json",
			`config(exercises): register ${newExercises.map((e) => e.id).join(", ")}`,
			(cur) => {
				const cfg: ExercisesConfig = cur ?? { schema_version: 1, exercises: [] };
				for (const ex of newExercises) {
					if (!cfg.exercises.some((existing) => existing.id === ex.id)) {
						cfg.exercises.push(ex);
					}
				}
				return cfg;
			},
		);
	}

	const ym = workoutDate.slice(0, 7);
	const totalSets = logEntries.reduce((sum, e) => sum + e.sets.length, 0);
	const totalVolume = roundTo(
		logEntries.reduce((sum, e) => sum + e.total_volume_kg, 0),
		1,
	);
	const writeResult = await storage.appendJsonl(
		`logs/workouts/${ym}.jsonl`,
		logEntries,
		`log(workout): ${canonicalSplit} ${workoutDate} (${logEntries.length} exercises, ${totalSets} sets)`,
	);

	return {
		logged: true,
		date: workoutDate,
		split: canonicalSplit,
		file: writeResult.path,
		commit_sha: writeResult.commitSha,
		total_exercises: logEntries.length,
		total_sets: totalSets,
		total_volume_kg: totalVolume,
		new_exercises_registered: newExercises.map((e) => e.id),
		summary: comparisons,
	};
}
