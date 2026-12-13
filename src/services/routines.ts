import { loadExercises, loadRoutines, toolErrorMessage } from "./config-store.ts";
import { ToolError, type ServiceDeps } from "./shared.ts";
import {
	findExercise,
	findSplitKey,
	inferMuscleAndPattern,
	normalizeKey,
	slugifyId,
	type ExerciseDefinition,
	type ExercisesConfig,
	type MuscleGroup,
	type RoutineExercise,
	type RoutinesConfig,
} from "../types.ts";

export interface RoutineMutationArgs {
	split: string;
	action: "add" | "remove" | "replace" | "update";
	exercise: string;
	replace_exercise?: string;
	slot?: string;
	target_sets?: number;
	target_reps?: string;
	notes?: string;
	focus?: string;
}

export interface UpdateRoutineArgs extends RoutineMutationArgs {
	muscle_group?: MuscleGroup;
	pattern?: string;
	unilateral?: boolean;
}

interface RoutineMutationOutcome {
	splitKey: string;
	detail: string;
}

function nextSlotLetter(exercises: RoutineExercise[]): string {
	const used = new Set(exercises.map((e) => e.slot.toUpperCase()));
	for (let code = 65; code <= 90; code += 1) {
		const ch = String.fromCharCode(code);
		if (!used.has(ch)) return ch;
	}
	throw new Error("All 26 routine slots are in use.");
}

function applyRoutineMutation(
	cfg: RoutinesConfig,
	args: RoutineMutationArgs,
	exercisesCatalog: ExerciseDefinition[],
): RoutineMutationOutcome {
	const existingSplitKey = findSplitKey(cfg, args.split);
	const splitKey = existingSplitKey ?? args.split.trim().toUpperCase();

	if (!cfg.splits[splitKey]) {
		if (args.action !== "add") {
			throw new Error(`Split "${args.split}" does not exist.`);
		}
		cfg.splits[splitKey] = {
			focus: args.focus ?? splitKey,
			exercises: [],
		};
		if (!cfg.rotation.includes(splitKey)) {
			cfg.rotation.push(splitKey);
		}
	}

	const plan = cfg.splits[splitKey];
	const findSlotIndex = (query: string): number => {
		const qUpper = query.trim().toUpperCase();
		const bySlot = plan.exercises.findIndex((e) => e.slot.toUpperCase() === qUpper);
		if (bySlot >= 0) return bySlot;
		const matchedDef = findExercise(exercisesCatalog, query);
		return plan.exercises.findIndex(
			(e) =>
				e.exercise_id === (matchedDef?.id ?? query) ||
				normalizeKey(e.exercise_id) === normalizeKey(query),
		);
	};
	const resolveTargetDef = (): ExerciseDefinition => {
		const def = findExercise(exercisesCatalog, args.exercise);
		if (!def) {
			throw new Error(`Exercise "${args.exercise}" was not found in the exercise catalog.`);
		}
		return def;
	};

	if (args.action === "add") {
		const targetDef = resolveTargetDef();
		const slot = args.slot?.toUpperCase() ?? nextSlotLetter(plan.exercises);
		plan.exercises.push({
			slot,
			exercise_id: targetDef.id,
			target_sets: args.target_sets ?? 3,
			target_reps: args.target_reps ?? "8-12",
			active: true,
			...(args.notes ? { notes: args.notes } : {}),
		});
		return { splitKey, detail: `Added ${targetDef.name} at slot ${slot}` };
	}

	if (args.action === "remove") {
		const idx = findSlotIndex(args.slot ?? args.exercise);
		if (idx < 0) {
			throw new Error(`Exercise "${args.exercise}" not found in ${splitKey}.`);
		}
		const removed = plan.exercises.splice(idx, 1)[0];
		return {
			splitKey,
			detail: `Removed ${removed.exercise_id} from slot ${removed.slot}`,
		};
	}

	if (args.action === "replace") {
		const lookup = args.replace_exercise ?? args.slot;
		if (!lookup) {
			throw new Error("Action 'replace' requires either `replace_exercise` or `slot`.");
		}
		const idx = findSlotIndex(lookup);
		if (idx < 0) {
			throw new Error(`Could not find "${lookup}" in ${splitKey} to replace.`);
		}
		const prev = plan.exercises[idx];
		const targetDef = resolveTargetDef();
		const nextSlot = args.slot?.toUpperCase() ?? prev.slot;
		plan.exercises[idx] = {
			slot: nextSlot,
			exercise_id: targetDef.id,
			target_sets: args.target_sets ?? prev.target_sets,
			target_reps: args.target_reps ?? prev.target_reps,
			active: true,
			...(args.notes !== undefined ? { notes: args.notes } : {}),
		};
		return {
			splitKey,
			detail: `Replaced ${prev.exercise_id} with ${targetDef.name} at slot ${nextSlot}`,
		};
	}

	const idx = findSlotIndex(args.slot ?? args.exercise);
	if (idx < 0) {
		throw new Error(`Exercise "${args.exercise}" not found in ${splitKey}.`);
	}
	const prev = plan.exercises[idx];
	plan.exercises[idx] = {
		...prev,
		...(args.target_sets !== undefined ? { target_sets: args.target_sets } : {}),
		...(args.target_reps !== undefined ? { target_reps: args.target_reps } : {}),
		...(args.notes !== undefined ? { notes: args.notes } : {}),
	};
	return { splitKey, detail: `Updated ${prev.exercise_id} at slot ${prev.slot}` };
}

export async function updateRoutine(deps: ServiceDeps, args: UpdateRoutineArgs) {
	const { storage } = deps;
	const [exercisesCfg, existingRoutines] = await Promise.all([
		loadExercises(storage),
		loadRoutines(storage),
	]);
	const workingCatalog = [...exercisesCfg.exercises];
	let exerciseDef = findExercise(workingCatalog, args.exercise);
	let registeredNewExercise: ExerciseDefinition | null = null;

	if (!exerciseDef && args.action !== "remove") {
		const inferred = inferMuscleAndPattern(args.exercise);
		exerciseDef = {
			id: slugifyId(args.exercise),
			name: args.exercise.trim(),
			aliases: [],
			muscle_group: args.muscle_group ?? inferred.muscle_group,
			secondary_muscles: [],
			pattern: args.pattern ?? inferred.pattern,
			unilateral: args.unilateral ?? inferred.unilateral,
		};
		registeredNewExercise = exerciseDef;
		workingCatalog.push(exerciseDef);
	}

	// Dry-run on a clone first so invalid split/slot mutations cannot write anything.
	try {
		applyRoutineMutation(structuredClone(existingRoutines), args, workingCatalog);
	} catch (error) {
		throw new ToolError(toolErrorMessage(error));
	}

	let splitKeyOut = "";
	let actionDetail = "";
	const result = await storage.mutateJson<RoutinesConfig>(
		"config/routines.json",
		`config(routine): ${args.action} ${args.exercise} in ${args.split.toUpperCase()}`,
		(cur) => {
			const cfg: RoutinesConfig = cur ?? {
				schema_version: 1,
				rotation: [],
				splits: {},
			};
			const outcome = applyRoutineMutation(cfg, args, workingCatalog);
			splitKeyOut = outcome.splitKey;
			actionDetail = outcome.detail;
			return cfg;
		},
	);

	// Write the routine before the exercise catalog, the reverse of the historical
	// order. A failed catalog write then leaves a routine that references an
	// unregistered exercise (log_workout auto-registers it on first use) instead of
	// an orphan exercise that no routine points at. Registration is idempotent.
	if (registeredNewExercise) {
		const newExercise = registeredNewExercise;
		await storage.mutateJson<ExercisesConfig>(
			"config/exercises.json",
			`config(exercises): add ${newExercise.id}`,
			(cur) => {
				const cfg: ExercisesConfig = cur ?? { schema_version: 1, exercises: [] };
				if (!cfg.exercises.some((e) => e.id === newExercise.id)) {
					cfg.exercises.push(newExercise);
				}
				return cfg;
			},
		);
	}

	return {
		updated: true,
		split: splitKeyOut,
		detail: actionDetail,
		registered_new_exercise: registeredNewExercise,
		commit_sha: result.commitSha,
		active_exercises: result.data.splits[splitKeyOut].exercises,
	};
}
