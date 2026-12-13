import { describe, expect, it } from "vite-plus/test";
import {
	lookupBarcodeOnOpenFoodFacts,
	searchFoodsOnOpenFoodFacts,
} from "../src/services/open-food-facts.ts";

describe("Open Food Facts service", () => {
	it("normalizes an Australian barcode payload including kJ-to-kcal fallback", async () => {
		const mockFetch: typeof fetch = async () =>
			Response.json({
				status: 1,
				code: "9300675024235",
				product: {
					code: "9300675024235",
					product_name: "High Protein Greek Yoghurt",
					brands: "YoPRO",
					serving_size: "160g",
					nutriments: {
						"energy-kj_100g": 268,
						proteins_100g: 9.4,
						carbohydrates_100g: 5.1,
						fat_100g: 0.4,
					},
				},
			});

		const food = await lookupBarcodeOnOpenFoodFacts("9300675024235", "2026-12-12", mockFetch);
		expect(food).not.toBeNull();
		expect(food?.id).toBe("off_9300675024235");
		expect(food?.name).toBe("YoPRO High Protein Greek Yoghurt");
		expect(food?.serving_size_g).toBe(160);
		expect(food?.per_100g.kcal).toBe(64.1);
		expect(food?.per_100g.protein_g).toBe(9.4);
	});

	it("returns search results from AU Open Food Facts and filters incomplete rows", async () => {
		const mockFetch: typeof fetch = async () =>
			Response.json({
				count: 2,
				products: [
					{
						code: "9310012345678",
						product_name: "Woolworths Chicken Breast Fillets",
						brands: "Woolworths",
						nutriments: {
							"energy-kcal_100g": 115,
							proteins_100g: 23.5,
							carbohydrates_100g: 0,
							fat_100g: 2.1,
						},
					},
					{
						code: "000",
						product_name: "Broken Entry Without Macros",
						nutriments: {},
					},
				],
			});

		const results = await searchFoodsOnOpenFoodFacts("chicken breast", "2026-12-12", 5, mockFetch);
		expect(results).toHaveLength(1);
		expect(results[0].name).toBe("Woolworths Chicken Breast Fillets");
		expect(results[0].per_100g.protein_g).toBe(23.5);
	});
});
