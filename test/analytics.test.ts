import { describe, expect, it } from "vite-plus/test";
import exercisesSeed from "../config/exercises.json";
import targetsSeed from "../config/targets.json";
import {
	analyzeBodyMetrics,
	analyzeNutrition,
	analyzeWorkouts,
	buildForecast,
	calculateE1rm,
} from "../src/services/analytics.ts";
import type {
	BodyMetricLogEntry,
	ExercisesConfig,
	NutritionLogEntry,
	TargetsConfig,
	WorkoutLogEntry,
} from "../src/types.ts";

const exercises = (exercisesSeed as ExercisesConfig).exercises;
const baseTargets = targetsSeed as TargetsConfig;

describe("analytics & forecasting", () => {
	it("computes Epley e1RM accurately", () => {
		expect(calculateE1rm(100, 1)).toBe(100);
		expect(calculateE1rm(70, 8)).toBe(88.67);
		expect(calculateE1rm(0, 10)).toBe(0);
	});

	it("tracks swapped exercises separately while aggregating muscle_group weekly volume", () => {
		const logs: WorkoutLogEntry[] = [
			{
				id: "wk_1",
				date: "2026-12-01",
				logged_at: "2026-12-01T08:00:00Z",
				split: "PUSH A",
				exercise_id: "low_incline_smith_bench_press",
				exercise_name: "Low Incline Smith Machine Bench Press (15°)",
				muscle_group: "chest",
				pattern: "incline_press",
				unilateral: false,
				sets: [
					{ set_num: 1, weight_kg: 70, reps: 8, completed: "Y" },
					{ set_num: 2, weight_kg: 70, reps: 8, completed: "Y" },
					{ set_num: 3, weight_kg: 70, reps: 8, completed: "Y" },
				],
				top_weight_kg: 70,
				top_reps: 8,
				e1rm_kg: calculateE1rm(70, 8),
				total_volume_kg: 1680,
				completed_all: true,
			},
			{
				id: "wk_2",
				date: "2026-12-08",
				logged_at: "2026-12-08T08:00:00Z",
				split: "PUSH A",
				exercise_id: "bb_bench_press",
				exercise_name: "Barbell Bench Press",
				muscle_group: "chest",
				pattern: "flat_press",
				unilateral: false,
				sets: [
					{ set_num: 1, weight_kg: 80, reps: 8, completed: "Y" },
					{ set_num: 2, weight_kg: 80, reps: 8, completed: "Y" },
					{ set_num: 3, weight_kg: 80, reps: 8, completed: "Y" },
				],
				top_weight_kg: 80,
				top_reps: 8,
				e1rm_kg: calculateE1rm(80, 8),
				total_volume_kg: 1920,
				completed_all: true,
			},
		];

		const res = analyzeWorkouts(logs, exercises, 30);
		// Separate per-exercise histories
		expect(res.exercises).toHaveLength(2);
		// Combined weekly chest volume across both exercises
		expect(res.weekly_volume_by_muscle_group.chest).toHaveLength(2);
		expect(res.weekly_volume_by_muscle_group.chest[0].exercises_used).toEqual([
			"low_incline_smith_bench_press",
		]);
		expect(res.weekly_volume_by_muscle_group.chest[1].exercises_used).toEqual(["bb_bench_press"]);
		expect(res.weekly_volume_by_muscle_group.chest[1].total_volume_kg).toBe(1920);
	});

	it("calculates 7-day rolling bodyweight, TDEE calibration, and goal ETA forecasts", () => {
		// 15 days of steady ~0.35 kg/week lean bulk (~0.05 kg/day)
		const bodyLogs: BodyMetricLogEntry[] = Array.from({ length: 15 }, (_, idx) => {
			const day = String(idx + 1).padStart(2, "0");
			return {
				id: `bm_${idx}`,
				date: `2026-12-${day}`,
				logged_at: `2026-12-${day}T07:00:00Z`,
				weight_kg: Number((80 + idx * 0.05).toFixed(2)),
			};
		});

		// 15 days eating ~2500 kcal/day (exact + estimated mix)
		const nutritionLogs: NutritionLogEntry[] = Array.from({ length: 15 }, (_, idx) => {
			const day = String(idx + 1).padStart(2, "0");
			return {
				id: `nut_${idx}`,
				date: `2026-12-${day}`,
				logged_at: `2026-12-${day}T18:00:00Z`,
				food_name: "Daily Meals",
				kcal: 2500,
				protein_g: 180,
				carbs_g: 280,
				fat_g: 70,
				confidence: idx % 3 === 0 ? "estimated" : "exact",
			};
		});

		// 4 weekly bench sessions gaining +2.5 kg e1RM per week
		const workoutLogs: WorkoutLogEntry[] = [
			{ date: "2026-11-24", w: 70, r: 8 },
			{ date: "2026-12-01", w: 72.5, r: 8 },
			{ date: "2026-12-08", w: 75, r: 8 },
			{ date: "2026-12-15", w: 77.5, r: 8 },
		].map((s, i) => ({
			id: `wk_${i}`,
			date: s.date,
			logged_at: `${s.date}T09:00:00Z`,
			split: "PUSH A",
			exercise_id: "bb_bench_press",
			exercise_name: "Barbell Bench Press",
			muscle_group: "chest",
			pattern: "flat_press",
			unilateral: false,
			sets: [{ set_num: 1, weight_kg: s.w, reps: s.r, completed: "Y" }],
			top_weight_kg: s.w,
			top_reps: s.r,
			e1rm_kg: calculateE1rm(s.w, s.r),
			total_volume_kg: s.w * s.r,
			completed_all: true,
		}));

		const body = analyzeBodyMetrics(bodyLogs);
		const nutrition = analyzeNutrition(nutritionLogs, baseTargets.nutrition);
		const workouts = analyzeWorkouts(workoutLogs, exercises, 30);

		expect(body.weigh_ins_count).toBe(15);
		expect(body.latest_weight_kg).toBe(80.7);
		expect(body.latest_rolling_7d_kg).toBe(80.55);
		expect(body.rate_kg_per_week).toBeGreaterThan(0.25);
		expect(body.rate_kg_per_week).toBeLessThan(0.4);

		expect(nutrition.adherence.kcal_adherence_pct).toBe(100);
		expect(nutrition.adherence.protein_adherence_pct).toBe(100);
		expect(nutrition.estimated_items).toBe(5);
		expect(nutrition.exact_items).toBe(10);

		const targetsWithGoals: TargetsConfig = {
			...baseTargets,
			bodyweight: {
				goal_type: "bulk",
				target_weight_kg: 84,
				target_rate_kg_per_week: 0.25,
				target_date: null,
			},
			strength_goals: [{ exercise_id: "bb_bench_press", target_e1rm_kg: 110 }],
		};

		const forecast = buildForecast({
			asOf: "2026-12-15",
			workouts,
			nutrition,
			body,
			targets: targetsWithGoals,
		});

		expect(forecast.bodyweight.status).toBe("on_track");
		expect(forecast.bodyweight.estimated_weeks).toBeGreaterThan(8);
		expect(forecast.bodyweight.projected_date).toBeTruthy();
		// Gaining ~0.35 kg/wk on 2500 kcal => daily surplus ~385 kcal => TDEE ~2115 kcal
		expect(forecast.bodyweight.tdee_calibration.estimated_tdee_kcal).toBeGreaterThan(2000);
		expect(forecast.bodyweight.tdee_calibration.estimated_tdee_kcal).toBeLessThan(2250);

		expect(forecast.strength).toHaveLength(1);
		expect(forecast.strength[0].status).toBe("on_track");
		expect(forecast.strength[0].plateau_detected).toBe(false);
		expect(forecast.strength[0].estimated_weeks).toBeGreaterThan(2);
	});
});
