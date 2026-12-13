export const MUSCLE_GROUPS = [
	"chest",
	"shoulders",
	"back",
	"legs",
	"arms",
	"core",
	"full_body",
	"cardio",
] as const;

export type MuscleGroup = (typeof MUSCLE_GROUPS)[number];

export interface ExerciseDefinition {
	id: string;
	name: string;
	aliases: string[];
	muscle_group: MuscleGroup;
	secondary_muscles: MuscleGroup[];
	pattern: string;
	unilateral: boolean;
	equipment?: string;
}

export interface ExercisesConfig {
	schema_version: number;
	exercises: ExerciseDefinition[];
}

export interface RoutineExercise {
	slot: string;
	exercise_id: string;
	target_sets: number;
	target_reps: string;
	active: boolean;
	baseline_reference?: string;
	notes?: string;
}

export interface SplitPlan {
	focus: string;
	exercises: RoutineExercise[];
}

export interface RoutinesConfig {
	schema_version: number;
	rotation: string[];
	splits: Record<string, SplitPlan>;
}

export interface NutritionTarget {
	kcal: number;
	kj: number;
	protein_g: number;
	carbs_g: number;
	fat_g: number;
}

export type BodyweightGoalType = "bulk" | "cut" | "maintain" | "recomp";

export interface BodyweightGoal {
	goal_type: BodyweightGoalType | null;
	target_weight_kg: number | null;
	target_rate_kg_per_week: number | null;
	target_date: string | null;
}

export interface StrengthGoal {
	exercise_id: string;
	target_e1rm_kg?: number;
	target_weight_kg?: number;
	target_reps?: number;
	target_date?: string;
	notes?: string;
}

export interface TargetsConfig {
	schema_version: number;
	updated_at: string;
	timezone: string;
	units: {
		weight: "kg";
		energy: "kcal";
	};
	nutrition: NutritionTarget;
	bodyweight: BodyweightGoal;
	strength_goals: StrengthGoal[];
}

export interface MacrosPer100g {
	kcal: number;
	kj?: number;
	protein_g: number;
	carbs_g: number;
	fat_g: number;
}

export interface CustomFood {
	id: string;
	name: string;
	brand?: string;
	barcode?: string;
	aliases: string[];
	per_100g: MacrosPer100g;
	serving_size_g?: number;
	serving_label?: string;
	source: "custom" | "open_food_facts";
	updated_at: string;
}

export interface CustomFoodsConfig {
	schema_version: number;
	foods: CustomFood[];
}

export type SetCompletionStatus = "Y" | "N" | "W";

export interface WorkoutSet {
	set_num: number;
	weight_kg: number;
	reps: number;
	completed: SetCompletionStatus;
	rpe?: number;
	notes?: string;
}

export interface WorkoutLogEntry {
	id: string;
	date: string;
	logged_at: string;
	split: string;
	exercise_id: string;
	exercise_name: string;
	muscle_group: MuscleGroup;
	pattern: string;
	unilateral: boolean;
	sets: WorkoutSet[];
	top_weight_kg: number;
	top_reps: number;
	e1rm_kg: number;
	total_volume_kg: number;
	completed_all: boolean;
	notes?: string;
	session_notes?: string;
}

export type NutritionConfidence = "exact" | "estimated";

export interface NutritionLogEntry {
	id: string;
	date: string;
	logged_at: string;
	food_name: string;
	food_id?: string;
	barcode?: string;
	grams?: number;
	servings?: number;
	kcal: number;
	protein_g: number;
	carbs_g: number;
	fat_g: number;
	confidence: NutritionConfidence;
	meal?: string;
	notes?: string;
}

export interface BodyMetricLogEntry {
	id: string;
	date: string;
	logged_at: string;
	weight_kg?: number;
	meta?: Record<string, unknown>;
	notes?: string;
}

export function roundTo(value: number, decimals = 1): number {
	const factor = 10 ** decimals;
	return Math.round(value * factor) / factor;
}

export function getLocalDateString(timezone = "UTC", now = new Date()): string {
	const formatter = new Intl.DateTimeFormat("en-CA", {
		timeZone: timezone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	});
	return formatter.format(now);
}

export function parseDateToUtcMs(dateStr: string): number {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
	if (!match) {
		throw new Error(`Invalid date format "${dateStr}". Expected YYYY-MM-DD.`);
	}
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	return Date.UTC(year, month - 1, day);
}

export function addDays(dateStr: string, deltaDays: number): string {
	const ms = parseDateToUtcMs(dateStr) + deltaDays * 86_400_000;
	return new Date(ms).toISOString().slice(0, 10);
}

export function diffDays(fromDate: string, toDate: string): number {
	return Math.round((parseDateToUtcMs(toDate) - parseDateToUtcMs(fromDate)) / 86_400_000);
}

export function getMonthsBetween(startDate: string, endDate: string): string[] {
	const startMatch = /^(\d{4})-(\d{2})/.exec(startDate);
	const endMatch = /^(\d{4})-(\d{2})/.exec(endDate);
	if (!startMatch || !endMatch) return [];
	let year = Number(startMatch[1]);
	let month = Number(startMatch[2]);
	const endYear = Number(endMatch[1]);
	const endMonth = Number(endMatch[2]);

	const months: string[] = [];
	while (year < endYear || (year === endYear && month <= endMonth)) {
		months.push(`${year}-${String(month).padStart(2, "0")}`);
		month += 1;
		if (month > 12) {
			month = 1;
			year += 1;
		}
	}
	return months;
}

export function getYearsBetween(startDate: string, endDate: string): string[] {
	const startYear = Number(startDate.slice(0, 4));
	const endYear = Number(endDate.slice(0, 4));
	const years: string[] = [];
	for (let y = startYear; y <= endYear; y += 1) {
		years.push(String(y));
	}
	return years;
}

export function normalizeKey(input: string): string {
	return input
		.trim()
		.toLowerCase()
		.replace(/[\s_-]+/g, " ");
}

export function slugifyId(input: string): string {
	const ascii = input
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fff]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return ascii || `item_${Date.now()}`;
}

export function findExercise(
	exercises: ExerciseDefinition[],
	query: string,
): ExerciseDefinition | undefined {
	const normalized = normalizeKey(query);
	const rawLower = query.trim().toLowerCase();

	// 1. Exact id or name match
	const exact = exercises.find(
		(e) =>
			e.id.toLowerCase() === rawLower ||
			normalizeKey(e.id) === normalized ||
			normalizeKey(e.name) === normalized,
	);
	if (exact) return exact;

	// 2. Exact alias match
	const aliasMatch = exercises.find((e) =>
		e.aliases.some((a) => normalizeKey(a) === normalized || a.trim().toLowerCase() === rawLower),
	);
	if (aliasMatch) return aliasMatch;

	// 3. Substring match on name or aliases (prefer shortest match to avoid overly broad hits)
	const partialMatches = exercises.filter(
		(e) =>
			normalizeKey(e.name).includes(normalized) ||
			normalized.includes(normalizeKey(e.name)) ||
			e.aliases.some(
				(a) => normalizeKey(a).includes(normalized) || normalized.includes(normalizeKey(a)),
			),
	);
	if (partialMatches.length === 1) return partialMatches[0];
	if (partialMatches.length > 1) {
		return partialMatches.toSorted((a, b) => a.name.length - b.name.length)[0];
	}
	return undefined;
}

export function findSplitKey(routines: RoutinesConfig, query: string): string | undefined {
	const normalized = normalizeKey(query);
	for (const key of Object.keys(routines.splits)) {
		if (normalizeKey(key) === normalized) return key;
	}
	return undefined;
}

export function inferMuscleAndPattern(name: string): {
	muscle_group: MuscleGroup;
	pattern: string;
	unilateral: boolean;
} {
	const n = name.toLowerCase();
	const unilateral =
		n.includes("single arm") ||
		n.includes("one arm") ||
		n.includes("single leg") ||
		n.includes("bulgarian") ||
		n.includes("lunge") ||
		n.includes("单臂") ||
		n.includes("单腿");

	if (
		n.includes("bench") ||
		n.includes("chest") ||
		n.includes("pec") ||
		n.includes("dip") ||
		n.includes("卧推") ||
		n.includes("夹胸") ||
		n.includes("推胸")
	) {
		const pattern =
			n.includes("incline") || n.includes("上斜")
				? "incline_press"
				: n.includes("fly") || n.includes("pec") || n.includes("夹胸")
					? "chest_fly"
					: n.includes("dip") || n.includes("臂屈伸")
						? "dip"
						: "flat_press";
		return { muscle_group: "chest", pattern, unilateral };
	}
	if (
		n.includes("shoulder") ||
		n.includes("overhead press") ||
		n.includes("ohp") ||
		n.includes("lateral raise") ||
		n.includes("rear delt") ||
		n.includes("推肩") ||
		n.includes("侧平举")
	) {
		const pattern =
			n.includes("lateral") || n.includes("侧平举")
				? "lateral_raise"
				: n.includes("rear") || n.includes("后束")
					? "rear_delt_fly"
					: "vertical_press";
		return { muscle_group: "shoulders", pattern, unilateral };
	}
	if (
		n.includes("pull") ||
		n.includes("row") ||
		n.includes("lat") ||
		n.includes("chin") ||
		n.includes("下拉") ||
		n.includes("划船") ||
		n.includes("引体")
	) {
		const pattern =
			n.includes("row") || n.includes("划船")
				? "horizontal_row"
				: n.includes("pullover")
					? "lat_pullover"
					: "vertical_pull";
		return { muscle_group: "back", pattern, unilateral };
	}
	if (
		n.includes("squat") ||
		n.includes("deadlift") ||
		n.includes("rdl") ||
		n.includes("lunge") ||
		n.includes("leg") ||
		n.includes("calf") ||
		n.includes("深蹲") ||
		n.includes("硬拉") ||
		n.includes("腿") ||
		n.includes("提踵")
	) {
		const pattern =
			n.includes("deadlift") || n.includes("rdl") || n.includes("硬拉")
				? "hip_hinge"
				: n.includes("lunge") || n.includes("split")
					? "lunge"
					: n.includes("curl") || n.includes("腿弯举")
						? "leg_curl"
						: n.includes("extension") || n.includes("腿屈伸")
							? "leg_extension"
							: n.includes("calf") || n.includes("提踵")
								? "calf_raise"
								: "squat";
		return { muscle_group: "legs", pattern, unilateral };
	}
	if (
		n.includes("curl") ||
		n.includes("bicep") ||
		n.includes("tricep") ||
		n.includes("pushdown") ||
		n.includes("skull") ||
		n.includes("jm press") ||
		n.includes("弯举") ||
		n.includes("三头") ||
		n.includes("二头")
	) {
		const pattern =
			n.includes("curl") || n.includes("bicep") || n.includes("弯举") || n.includes("二头")
				? "biceps_curl"
				: "triceps_extension";
		return { muscle_group: "arms", pattern, unilateral };
	}
	if (
		n.includes("ab") ||
		n.includes("plank") ||
		n.includes("crunch") ||
		n.includes("core") ||
		n.includes("腹")
	) {
		return { muscle_group: "core", pattern: "core", unilateral };
	}
	return { muscle_group: "full_body", pattern: "general", unilateral };
}
