import { describe, expect, it } from "vite-plus/test";
import customFoodsConfig from "../config/custom_foods.json";
import exercisesConfig from "../config/exercises.json";
import routinesConfig from "../config/routines.json";
import targetsConfig from "../config/targets.json";
import {
	CustomFoodsConfigSchema,
	ExercisesConfigSchema,
	RoutinesConfigSchema,
	TargetsConfigSchema,
	parseConfigData,
} from "../src/config-validation.ts";

describe("repository config files", () => {
	it("match the schemas the worker validates at runtime", () => {
		expect(() =>
			parseConfigData("config/exercises.json", ExercisesConfigSchema, exercisesConfig),
		).not.toThrow();
		expect(() =>
			parseConfigData("config/routines.json", RoutinesConfigSchema, routinesConfig),
		).not.toThrow();
		expect(() =>
			parseConfigData("config/targets.json", TargetsConfigSchema, targetsConfig),
		).not.toThrow();
		expect(() =>
			parseConfigData("config/custom_foods.json", CustomFoodsConfigSchema, customFoodsConfig),
		).not.toThrow();
	});
});
