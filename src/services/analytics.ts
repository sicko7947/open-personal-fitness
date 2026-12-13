import {
	addDays,
	diffDays,
	parseDateToUtcMs,
	roundTo,
	type BodyMetricLogEntry,
	type ExerciseDefinition,
	type MuscleGroup,
	type NutritionLogEntry,
	type NutritionTarget,
	type TargetsConfig,
	type WorkoutLogEntry,
	type WorkoutSet,
} from "../types.ts";

export interface LinearRegressionResult {
	slope: number;
	intercept: number;
	r2: number;
	n: number;
}

export function calculateE1rm(weightKg: number, reps: number): number {
	if (weightKg <= 0 || reps <= 0) return 0;
	if (reps === 1) return roundTo(weightKg, 2);
	return roundTo(weightKg * (1 + reps / 30), 2);
}

export function summarizeSets(sets: WorkoutSet[]): {
	top_weight_kg: number;
	top_reps: number;
	e1rm_kg: number;
	total_volume_kg: number;
	completed_all: boolean;
} {
	let topWeight = 0;
	let topReps = 0;
	let bestE1rm = 0;
	let totalVolume = 0;
	let completedAll = sets.length > 0;

	for (const set of sets) {
		const weight = Math.max(0, set.weight_kg);
		const reps = Math.max(0, set.reps);
		totalVolume += weight * reps;
		const e1rm = calculateE1rm(weight, reps);
		if (
			e1rm > bestE1rm ||
			(e1rm === bestE1rm && (weight > topWeight || (weight === topWeight && reps > topReps)))
		) {
			bestE1rm = e1rm;
			topWeight = weight;
			topReps = reps;
		}
		if (set.completed === "N") {
			completedAll = false;
		}
	}

	return {
		top_weight_kg: roundTo(topWeight, 2),
		top_reps: topReps,
		e1rm_kg: roundTo(bestE1rm, 2),
		total_volume_kg: roundTo(totalVolume, 1),
		completed_all: completedAll,
	};
}

function linearRegression(points: Array<{ x: number; y: number }>): LinearRegressionResult | null {
	const n = points.length;
	if (n < 2) return null;

	let sumX = 0;
	let sumY = 0;
	for (const p of points) {
		sumX += p.x;
		sumY += p.y;
	}
	const meanX = sumX / n;
	const meanY = sumY / n;

	let sxx = 0;
	let sxy = 0;
	let syy = 0;
	for (const p of points) {
		const dx = p.x - meanX;
		const dy = p.y - meanY;
		sxx += dx * dx;
		sxy += dx * dy;
		syy += dy * dy;
	}

	if (sxx === 0) return null;
	const slope = sxy / sxx;
	const intercept = meanY - slope * meanX;
	const r2 = syy === 0 ? 1 : Math.min(1, Math.max(0, (sxy * sxy) / (sxx * syy)));

	return {
		slope,
		intercept,
		r2: roundTo(r2, 3),
		n,
	};
}

function getIsoWeekKey(dateStr: string): string {
	const date = new Date(parseDateToUtcMs(dateStr));
	const dayNum = date.getUTCDay() || 7;
	date.setUTCDate(date.getUTCDate() + 4 - dayNum);
	const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1);
	const weekNo = Math.ceil(((date.getTime() - yearStart) / 86_400_000 + 1) / 7);
	return `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export interface ExerciseSessionPoint {
	date: string;
	split: string;
	top_weight_kg: number;
	top_reps: number;
	e1rm_kg: number;
	total_volume_kg: number;
	working_sets: number;
	completed_all: boolean;
}

export interface ExerciseProgressionSummary {
	exercise_id: string;
	exercise_name: string;
	muscle_group: MuscleGroup;
	pattern: string;
	sessions_count: number;
	first_date: string;
	latest_date: string;
	latest: ExerciseSessionPoint;
	best_e1rm_kg: number;
	best_weight_kg: number;
	e1rm_change_kg: number;
	e1rm_slope_kg_per_week: number | null;
	plateau_detected: boolean;
	series: ExerciseSessionPoint[];
}

export interface WeeklyVolumeRow {
	week: string;
	working_sets: number;
	total_volume_kg: number;
	exercises_used: string[];
}

export interface WorkoutAnalytics {
	total_entries: number;
	unique_training_days: number;
	avg_sessions_per_week: number;
	split_counts: Record<string, number>;
	exercises: ExerciseProgressionSummary[];
	weekly_volume_by_muscle_group: Record<string, WeeklyVolumeRow[]>;
	weekly_volume_by_pattern: Record<string, WeeklyVolumeRow[]>;
}

export function analyzeWorkouts(
	logs: WorkoutLogEntry[],
	exercisesCatalog: ExerciseDefinition[],
	windowDays: number,
): WorkoutAnalytics {
	const catalogMap = new Map(exercisesCatalog.map((e) => [e.id, e]));
	const sorted = logs.toSorted((a, b) =>
		a.date === b.date ? a.logged_at.localeCompare(b.logged_at) : a.date.localeCompare(b.date),
	);

	const uniqueDays = new Set<string>();
	const splitDays = new Map<string, Set<string>>();
	const byExercise = new Map<string, WorkoutLogEntry[]>();
	const muscleWeekly = new Map<
		string,
		Map<string, { sets: number; volume: number; ex: Set<string> }>
	>();
	const patternWeekly = new Map<
		string,
		Map<string, { sets: number; volume: number; ex: Set<string> }>
	>();

	for (const log of sorted) {
		uniqueDays.add(log.date);
		const dayKey = `${log.date}::${log.split}`;
		const splitSet = splitDays.get(log.split) ?? new Set<string>();
		splitSet.add(dayKey);
		splitDays.set(log.split, splitSet);

		const list = byExercise.get(log.exercise_id) ?? [];
		list.push(log);
		byExercise.set(log.exercise_id, list);

		const week = getIsoWeekKey(log.date);
		const def = catalogMap.get(log.exercise_id);
		const muscle = def?.muscle_group ?? log.muscle_group;
		const pattern = def?.pattern ?? log.pattern;
		const setsCount = log.sets.length;
		const vol = log.total_volume_kg;

		const mMap = muscleWeekly.get(muscle) ?? new Map();
		const mBucket = mMap.get(week) ?? { sets: 0, volume: 0, ex: new Set<string>() };
		mBucket.sets += setsCount;
		mBucket.volume += vol;
		mBucket.ex.add(log.exercise_id);
		mMap.set(week, mBucket);
		muscleWeekly.set(muscle, mMap);

		const pMap = patternWeekly.get(pattern) ?? new Map();
		const pBucket = pMap.get(week) ?? { sets: 0, volume: 0, ex: new Set<string>() };
		pBucket.sets += setsCount;
		pBucket.volume += vol;
		pBucket.ex.add(log.exercise_id);
		pMap.set(week, pBucket);
		patternWeekly.set(pattern, pMap);
	}

	const exercises: ExerciseProgressionSummary[] = [];
	for (const [exerciseId, entries] of byExercise.entries()) {
		// Merge multiple entries on the same date for the same exercise into one daily point
		const byDate = new Map<string, ExerciseSessionPoint>();
		for (const entry of entries) {
			const existing = byDate.get(entry.date);
			if (!existing) {
				byDate.set(entry.date, {
					date: entry.date,
					split: entry.split,
					top_weight_kg: entry.top_weight_kg,
					top_reps: entry.top_reps,
					e1rm_kg: entry.e1rm_kg,
					total_volume_kg: entry.total_volume_kg,
					working_sets: entry.sets.length,
					completed_all: entry.completed_all,
				});
			} else {
				const bestE1rm = Math.max(existing.e1rm_kg, entry.e1rm_kg);
				const useNewTop = entry.e1rm_kg >= existing.e1rm_kg;
				byDate.set(entry.date, {
					date: entry.date,
					split: entry.split,
					top_weight_kg: useNewTop ? entry.top_weight_kg : existing.top_weight_kg,
					top_reps: useNewTop ? entry.top_reps : existing.top_reps,
					e1rm_kg: bestE1rm,
					total_volume_kg: roundTo(existing.total_volume_kg + entry.total_volume_kg, 1),
					working_sets: existing.working_sets + entry.sets.length,
					completed_all: existing.completed_all && entry.completed_all,
				});
			}
		}

		const series = Array.from(byDate.values()).toSorted((a, b) => a.date.localeCompare(b.date));
		const first = series[0];
		const latest = series[series.length - 1];
		const spanDays = diffDays(first.date, latest.date);

		let slopePerWeek: number | null = null;
		if (series.length >= 2 && spanDays >= 1) {
			const reg = linearRegression(
				series.map((pt) => ({
					x: diffDays(first.date, pt.date) / 7,
					y: pt.e1rm_kg,
				})),
			);
			if (reg) {
				slopePerWeek = roundTo(reg.slope, 2);
			}
		}

		const recentWindow = series.slice(-4);
		const recentSpan =
			recentWindow.length >= 3
				? diffDays(recentWindow[0].date, recentWindow[recentWindow.length - 1].date)
				: 0;
		let plateau = false;
		if (recentWindow.length >= 3 && recentSpan >= 14) {
			const recentReg = linearRegression(
				recentWindow.map((pt) => ({
					x: diffDays(recentWindow[0].date, pt.date) / 7,
					y: pt.e1rm_kg,
				})),
			);
			if (recentReg && recentReg.slope <= 0.05) {
				plateau = true;
			}
		}

		const def = catalogMap.get(exerciseId);
		const lastEntry = entries[entries.length - 1];
		exercises.push({
			exercise_id: exerciseId,
			exercise_name: def?.name ?? lastEntry.exercise_name,
			muscle_group: def?.muscle_group ?? lastEntry.muscle_group,
			pattern: def?.pattern ?? lastEntry.pattern,
			sessions_count: series.length,
			first_date: first.date,
			latest_date: latest.date,
			latest,
			best_e1rm_kg: roundTo(Math.max(...series.map((s) => s.e1rm_kg)), 2),
			best_weight_kg: roundTo(Math.max(...series.map((s) => s.top_weight_kg)), 2),
			e1rm_change_kg: roundTo(latest.e1rm_kg - first.e1rm_kg, 2),
			e1rm_slope_kg_per_week: slopePerWeek,
			plateau_detected: plateau,
			series,
		});
	}

	const toWeeklyObj = (
		source: Map<string, Map<string, { sets: number; volume: number; ex: Set<string> }>>,
	): Record<string, WeeklyVolumeRow[]> => {
		const out: Record<string, WeeklyVolumeRow[]> = {};
		for (const [key, weeksMap] of source.entries()) {
			out[key] = Array.from(weeksMap.entries())
				.toSorted(([a], [b]) => a.localeCompare(b))
				.map(([week, bucket]) => ({
					week,
					working_sets: bucket.sets,
					total_volume_kg: roundTo(bucket.volume, 1),
					exercises_used: Array.from(bucket.ex).toSorted(),
				}));
		}
		return out;
	};

	const splitCounts: Record<string, number> = {};
	for (const [split, set] of splitDays.entries()) {
		splitCounts[split] = set.size;
	}

	const weeksInWindow = Math.max(1, windowDays / 7);
	return {
		total_entries: sorted.length,
		unique_training_days: uniqueDays.size,
		avg_sessions_per_week: roundTo(uniqueDays.size / weeksInWindow, 2),
		split_counts: splitCounts,
		exercises: exercises.toSorted((a, b) => b.sessions_count - a.sessions_count),
		weekly_volume_by_muscle_group: toWeeklyObj(muscleWeekly),
		weekly_volume_by_pattern: toWeeklyObj(patternWeekly),
	};
}

export interface DailyNutritionSummary {
	date: string;
	kcal: number;
	protein_g: number;
	carbs_g: number;
	fat_g: number;
	item_count: number;
	exact_count: number;
	estimated_count: number;
	kcal_delta_vs_target: number;
	protein_delta_vs_target: number;
}

export interface NutritionAnalytics {
	days_logged: number;
	total_items: number;
	exact_items: number;
	estimated_items: number;
	exact_ratio_pct: number;
	target: NutritionTarget;
	averages: {
		kcal: number;
		protein_g: number;
		carbs_g: number;
		fat_g: number;
	};
	adherence: {
		days_within_10pct_kcal: number;
		kcal_adherence_pct: number;
		days_hitting_90pct_protein: number;
		protein_adherence_pct: number;
	};
	daily: DailyNutritionSummary[];
}

export function analyzeNutrition(
	logs: NutritionLogEntry[],
	target: NutritionTarget,
): NutritionAnalytics {
	const byDate = new Map<
		string,
		{
			kcal: number;
			protein: number;
			carbs: number;
			fat: number;
			items: number;
			exact: number;
			estimated: number;
		}
	>();

	let totalExact = 0;
	let totalEstimated = 0;

	for (const entry of logs) {
		const bucket = byDate.get(entry.date) ?? {
			kcal: 0,
			protein: 0,
			carbs: 0,
			fat: 0,
			items: 0,
			exact: 0,
			estimated: 0,
		};
		bucket.kcal += entry.kcal;
		bucket.protein += entry.protein_g;
		bucket.carbs += entry.carbs_g;
		bucket.fat += entry.fat_g;
		bucket.items += 1;
		if (entry.confidence === "exact") {
			bucket.exact += 1;
			totalExact += 1;
		} else {
			bucket.estimated += 1;
			totalEstimated += 1;
		}
		byDate.set(entry.date, bucket);
	}

	const daily: DailyNutritionSummary[] = Array.from(byDate.entries())
		.toSorted(([a], [b]) => a.localeCompare(b))
		.map(([date, b]) => ({
			date,
			kcal: roundTo(b.kcal, 1),
			protein_g: roundTo(b.protein, 1),
			carbs_g: roundTo(b.carbs, 1),
			fat_g: roundTo(b.fat, 1),
			item_count: b.items,
			exact_count: b.exact,
			estimated_count: b.estimated,
			kcal_delta_vs_target: roundTo(b.kcal - target.kcal, 1),
			protein_delta_vs_target: roundTo(b.protein - target.protein_g, 1),
		}));

	const daysLogged = daily.length;
	const sum = daily.reduce(
		(acc, d) => ({
			kcal: acc.kcal + d.kcal,
			protein: acc.protein + d.protein_g,
			carbs: acc.carbs + d.carbs_g,
			fat: acc.fat + d.fat_g,
		}),
		{ kcal: 0, protein: 0, carbs: 0, fat: 0 },
	);

	const withinKcal = daily.filter(
		(d) => target.kcal > 0 && Math.abs(d.kcal - target.kcal) / target.kcal <= 0.1,
	).length;
	const hitProtein = daily.filter(
		(d) => target.protein_g > 0 && d.protein_g >= target.protein_g * 0.9,
	).length;
	const totalItems = totalExact + totalEstimated;

	return {
		days_logged: daysLogged,
		total_items: totalItems,
		exact_items: totalExact,
		estimated_items: totalEstimated,
		exact_ratio_pct: totalItems > 0 ? roundTo((totalExact / totalItems) * 100, 1) : 0,
		target,
		averages: {
			kcal: daysLogged > 0 ? roundTo(sum.kcal / daysLogged, 1) : 0,
			protein_g: daysLogged > 0 ? roundTo(sum.protein / daysLogged, 1) : 0,
			carbs_g: daysLogged > 0 ? roundTo(sum.carbs / daysLogged, 1) : 0,
			fat_g: daysLogged > 0 ? roundTo(sum.fat / daysLogged, 1) : 0,
		},
		adherence: {
			days_within_10pct_kcal: withinKcal,
			kcal_adherence_pct: daysLogged > 0 ? roundTo((withinKcal / daysLogged) * 100, 1) : 0,
			days_hitting_90pct_protein: hitProtein,
			protein_adherence_pct: daysLogged > 0 ? roundTo((hitProtein / daysLogged) * 100, 1) : 0,
		},
		daily,
	};
}

export interface BodyweightPoint {
	date: string;
	weight_kg: number;
	rolling_7d_kg: number;
}

export interface BodyMetricsAnalytics {
	weigh_ins_count: number;
	latest_date: string | null;
	latest_weight_kg: number | null;
	latest_rolling_7d_kg: number | null;
	weight_change_kg: number | null;
	rate_kg_per_week: number | null;
	trend_r2: number | null;
	series: BodyweightPoint[];
	latest_meta: Record<string, unknown> | null;
}

export function analyzeBodyMetrics(logs: BodyMetricLogEntry[]): BodyMetricsAnalytics {
	const sorted = logs.toSorted((a, b) =>
		a.date === b.date ? a.logged_at.localeCompare(b.logged_at) : a.date.localeCompare(b.date),
	);

	// Average multiple weigh-ins on the same day if present
	const weightByDate = new Map<string, number[]>();
	let latestMeta: Record<string, unknown> | null = null;

	for (const entry of sorted) {
		if (typeof entry.weight_kg === "number" && Number.isFinite(entry.weight_kg)) {
			const arr = weightByDate.get(entry.date) ?? [];
			arr.push(entry.weight_kg);
			weightByDate.set(entry.date, arr);
		}
		if (entry.meta && Object.keys(entry.meta).length > 0) {
			latestMeta = { date: entry.date, ...entry.meta };
		}
	}

	const dailyWeights = Array.from(weightByDate.entries())
		.toSorted(([a], [b]) => a.localeCompare(b))
		.map(([date, values]) => ({
			date,
			weight_kg: roundTo(values.reduce((s, v) => s + v, 0) / values.length, 2),
		}));

	const series: BodyweightPoint[] = dailyWeights.map((pt, idx) => {
		const windowPts: number[] = [];
		for (let j = idx; j >= 0; j -= 1) {
			const gap = diffDays(dailyWeights[j].date, pt.date);
			if (gap > 6) break;
			windowPts.push(dailyWeights[j].weight_kg);
		}
		const rolling = windowPts.reduce((s, v) => s + v, 0) / windowPts.length;
		return {
			date: pt.date,
			weight_kg: pt.weight_kg,
			rolling_7d_kg: roundTo(rolling, 2),
		};
	});

	if (series.length === 0) {
		return {
			weigh_ins_count: 0,
			latest_date: null,
			latest_weight_kg: null,
			latest_rolling_7d_kg: null,
			weight_change_kg: null,
			rate_kg_per_week: null,
			trend_r2: null,
			series: [],
			latest_meta: latestMeta,
		};
	}

	const first = series[0];
	const latest = series[series.length - 1];
	const spanDays = diffDays(first.date, latest.date);
	let rateKgPerWeek: number | null = null;
	let trendR2: number | null = null;

	if (series.length >= 2 && spanDays >= 1) {
		const useRolling = series.length >= 7;
		const reg = linearRegression(
			series.map((pt) => ({
				x: diffDays(first.date, pt.date) / 7,
				y: useRolling ? pt.rolling_7d_kg : pt.weight_kg,
			})),
		);
		if (reg) {
			rateKgPerWeek = roundTo(reg.slope, 3);
			trendR2 = reg.r2;
		}
	}

	return {
		weigh_ins_count: series.length,
		latest_date: latest.date,
		latest_weight_kg: latest.weight_kg,
		latest_rolling_7d_kg: latest.rolling_7d_kg,
		weight_change_kg: roundTo(latest.rolling_7d_kg - first.rolling_7d_kg, 2),
		rate_kg_per_week: rateKgPerWeek,
		trend_r2: trendR2,
		series,
		latest_meta: latestMeta,
	};
}

export type ForecastStatus =
	| "on_track"
	| "goal_reached"
	| "moving_away_from_goal"
	| "stalled"
	| "insufficient_data";

export interface BodyweightForecast {
	current_rolling_kg: number | null;
	target_weight_kg: number | null;
	delta_kg: number | null;
	rate_kg_per_week: number | null;
	estimated_weeks: number | null;
	projected_date: string | null;
	status: ForecastStatus;
	tdee_calibration: {
		estimated_tdee_kcal: number | null;
		avg_logged_kcal: number | null;
		target_kcal: number;
		recommended_daily_kcal_delta: number | null;
		note: string;
	};
}

export interface StrengthForecast {
	exercise_id: string;
	exercise_name: string;
	current_e1rm_kg: number | null;
	target_e1rm_kg: number;
	delta_kg: number | null;
	rate_kg_per_week: number | null;
	estimated_weeks: number | null;
	projected_date: string | null;
	plateau_detected: boolean;
	status: ForecastStatus;
}

export interface FitnessForecast {
	as_of: string;
	bodyweight: BodyweightForecast;
	strength: StrengthForecast[];
}

export function buildForecast(params: {
	asOf: string;
	workouts: WorkoutAnalytics;
	nutrition: NutritionAnalytics;
	body: BodyMetricsAnalytics;
	targets: TargetsConfig;
	targetWeightOverride?: number;
	targetE1rmOverride?: number;
	exerciseFilter?: string;
}): FitnessForecast {
	const { asOf, workouts, nutrition, body, targets } = params;

	const targetWeight = params.targetWeightOverride ?? targets.bodyweight.target_weight_kg;
	const currentWeight = body.latest_rolling_7d_kg;
	const rate = body.rate_kg_per_week;

	let bwStatus: ForecastStatus = "insufficient_data";
	let deltaKg: number | null = null;
	let estWeeks: number | null = null;
	let projectedDate: string | null = null;

	if (currentWeight !== null && targetWeight !== null) {
		deltaKg = roundTo(targetWeight - currentWeight, 2);
		if (Math.abs(deltaKg) <= 0.2) {
			bwStatus = "goal_reached";
			estWeeks = 0;
			projectedDate = asOf;
		} else if (rate === null || body.weigh_ins_count < 3) {
			bwStatus = "insufficient_data";
		} else if (Math.abs(rate) < 0.03) {
			bwStatus = "stalled";
		} else if (Math.sign(rate) !== Math.sign(deltaKg)) {
			bwStatus = "moving_away_from_goal";
		} else {
			bwStatus = "on_track";
			estWeeks = roundTo(deltaKg / rate, 1);
			projectedDate = addDays(asOf, Math.round(estWeeks * 7));
		}
	}

	// TDEE calibration using 7,700 kcal per kg tissue change
	let estimatedTdee: number | null = null;
	let recommendedDelta: number | null = null;
	let tdeeNote =
		"Need at least 3 weigh-ins over 7+ days and 5+ logged nutrition days to calibrate TDEE.";

	const bodySpanDays =
		body.series.length >= 2
			? diffDays(body.series[0].date, body.series[body.series.length - 1].date)
			: 0;

	if (
		rate !== null &&
		body.weigh_ins_count >= 3 &&
		bodySpanDays >= 7 &&
		nutrition.days_logged >= 5
	) {
		const dailySurplus = (rate * 7700) / 7;
		estimatedTdee = Math.round(nutrition.averages.kcal - dailySurplus);
		const desiredRate =
			targets.bodyweight.target_rate_kg_per_week ??
			(deltaKg !== null && deltaKg !== 0 ? Math.sign(deltaKg) * 0.25 : 0);
		const desiredKcal = Math.round(estimatedTdee + (desiredRate * 7700) / 7);
		recommendedDelta = desiredKcal - targets.nutrition.kcal;
		tdeeNote = `Estimated maintenance is ~${estimatedTdee} kcal/day based on ${nutrition.averages.kcal} kcal avg intake and ${rate >= 0 ? "+" : ""}${rate} kg/wk weight trend.`;
	}

	// Strength forecasts
	const strength: StrengthForecast[] = [];
	const exerciseMap = new Map(workouts.exercises.map((e) => [e.exercise_id, e]));

	const goalsToEvaluate: Array<{ exercise_id: string; target_e1rm_kg: number }> = [];
	if (params.exerciseFilter && params.targetE1rmOverride) {
		goalsToEvaluate.push({
			exercise_id: params.exerciseFilter,
			target_e1rm_kg: params.targetE1rmOverride,
		});
	}
	for (const g of targets.strength_goals) {
		const goalE1rm =
			g.target_e1rm_kg ??
			(g.target_weight_kg && g.target_reps
				? calculateE1rm(g.target_weight_kg, g.target_reps)
				: undefined);
		if (goalE1rm && !goalsToEvaluate.some((x) => x.exercise_id === g.exercise_id)) {
			goalsToEvaluate.push({ exercise_id: g.exercise_id, target_e1rm_kg: goalE1rm });
		}
	}

	for (const goal of goalsToEvaluate) {
		const summary = exerciseMap.get(goal.exercise_id);
		if (!summary) {
			strength.push({
				exercise_id: goal.exercise_id,
				exercise_name: goal.exercise_id,
				current_e1rm_kg: null,
				target_e1rm_kg: goal.target_e1rm_kg,
				delta_kg: null,
				rate_kg_per_week: null,
				estimated_weeks: null,
				projected_date: null,
				plateau_detected: false,
				status: "insufficient_data",
			});
			continue;
		}

		const cur = summary.latest.e1rm_kg;
		const delta = roundTo(goal.target_e1rm_kg - cur, 2);
		const slope = summary.e1rm_slope_kg_per_week;
		let status: ForecastStatus = "insufficient_data";
		let weeks: number | null = null;
		let eta: string | null = null;

		if (delta <= 0) {
			status = "goal_reached";
			weeks = 0;
			eta = asOf;
		} else if (slope === null || summary.sessions_count < 3) {
			status = "insufficient_data";
		} else if (slope <= 0.05) {
			status = slope < -0.05 ? "moving_away_from_goal" : "stalled";
		} else {
			status = "on_track";
			weeks = roundTo(delta / slope, 1);
			eta = addDays(asOf, Math.round(weeks * 7));
		}

		strength.push({
			exercise_id: summary.exercise_id,
			exercise_name: summary.exercise_name,
			current_e1rm_kg: cur,
			target_e1rm_kg: goal.target_e1rm_kg,
			delta_kg: delta,
			rate_kg_per_week: slope,
			estimated_weeks: weeks,
			projected_date: eta,
			plateau_detected: summary.plateau_detected,
			status,
		});
	}

	return {
		as_of: asOf,
		bodyweight: {
			current_rolling_kg: currentWeight,
			target_weight_kg: targetWeight,
			delta_kg: deltaKg,
			rate_kg_per_week: rate,
			estimated_weeks: estWeeks,
			projected_date: projectedDate,
			status: bwStatus,
			tdee_calibration: {
				estimated_tdee_kcal: estimatedTdee,
				avg_logged_kcal: nutrition.days_logged > 0 ? nutrition.averages.kcal : null,
				target_kcal: targets.nutrition.kcal,
				recommended_daily_kcal_delta: recommendedDelta,
				note: tdeeNote,
			},
		},
		strength,
	};
}
