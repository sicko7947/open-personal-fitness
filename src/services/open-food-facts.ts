import { roundTo, slugifyId, type CustomFood, type MacrosPer100g } from "../types.ts";

const USER_AGENT = "FitnessOS-MCP/1.0";
const REQUEST_TIMEOUT_MS = 8000;

interface OffNutriments {
	"energy-kcal_100g"?: number | string;
	"energy-kcal"?: number | string;
	"energy-kj_100g"?: number | string;
	energy_100g?: number | string;
	proteins_100g?: number | string;
	carbohydrates_100g?: number | string;
	fat_100g?: number | string;
}

interface OffProduct {
	code?: string;
	product_name?: string;
	product_name_en?: string;
	brands?: string;
	serving_size?: string;
	serving_quantity?: number | string;
	nutriments?: OffNutriments;
}

interface OffBarcodeResponse {
	status?: number;
	status_verbose?: string;
	code?: string;
	product?: OffProduct;
}

interface OffSearchResponse {
	count?: number;
	products?: OffProduct[];
}

function toNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function parseServingGrams(product: OffProduct): number | undefined {
	const qty = toNumber(product.serving_quantity);
	if (qty !== undefined && qty > 0) return roundTo(qty, 1);
	if (product.serving_size) {
		const match = /(\d+(?:\.\d+)?)\s*(?:g|ml)\b/i.exec(product.serving_size);
		if (match) {
			const parsed = Number(match[1]);
			if (Number.isFinite(parsed) && parsed > 0) return roundTo(parsed, 1);
		}
	}
	return undefined;
}

function extractMacrosPer100g(nutriments?: OffNutriments): MacrosPer100g | null {
	if (!nutriments) return null;
	const protein = toNumber(nutriments.proteins_100g);
	const carbs = toNumber(nutriments.carbohydrates_100g);
	const fat = toNumber(nutriments.fat_100g);
	const rawKcal = toNumber(nutriments["energy-kcal_100g"]) ?? toNumber(nutriments["energy-kcal"]);
	const rawKj = toNumber(nutriments["energy-kj_100g"]) ?? toNumber(nutriments.energy_100g);

	if (
		rawKcal === undefined &&
		rawKj === undefined &&
		protein === undefined &&
		carbs === undefined &&
		fat === undefined
	) {
		return null;
	}

	const proteinG = roundTo(protein ?? 0, 1);
	const carbsG = roundTo(carbs ?? 0, 1);
	const fatG = roundTo(fat ?? 0, 1);

	let kcal: number;
	if (rawKcal !== undefined) {
		kcal = roundTo(rawKcal, 1);
	} else if (rawKj !== undefined) {
		kcal = roundTo(rawKj / 4.184, 1);
	} else {
		kcal = roundTo(proteinG * 4 + carbsG * 4 + fatG * 9, 1);
	}

	const kj = rawKj !== undefined ? roundTo(rawKj, 1) : roundTo(kcal * 4.184, 1);
	return {
		kcal,
		kj,
		protein_g: proteinG,
		carbs_g: carbsG,
		fat_g: fatG,
	};
}

function normalizeOffProduct(product: OffProduct, today: string): CustomFood | null {
	const name = (product.product_name_en || product.product_name || "").trim();
	const per100g = extractMacrosPer100g(product.nutriments);
	if (!name || !per100g) return null;

	const barcode = product.code?.replace(/\D+/g, "") || undefined;
	const brand = product.brands?.split(",")[0]?.trim() || undefined;
	const displayName =
		brand && !name.toLowerCase().includes(brand.toLowerCase()) ? `${brand} ${name}` : name;

	return {
		id: barcode ? `off_${barcode}` : slugifyId(displayName),
		name: displayName,
		brand,
		barcode,
		aliases: name !== displayName ? [name] : [],
		per_100g: per100g,
		serving_size_g: parseServingGrams(product),
		serving_label: product.serving_size?.trim() || undefined,
		source: "open_food_facts",
		updated_at: today,
	};
}

export async function lookupBarcodeOnOpenFoodFacts(
	barcode: string,
	today: string,
	fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): Promise<CustomFood | null> {
	const cleanBarcode = barcode.replace(/\D+/g, "");
	if (!cleanBarcode) {
		throw new Error(`Invalid barcode "${barcode}". Expected digits.`);
	}

	const fields = [
		"code",
		"product_name",
		"product_name_en",
		"brands",
		"serving_size",
		"serving_quantity",
		"nutriments",
	].join(",");
	const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(cleanBarcode)}.json?fields=${fields}`;

	const response = await fetchImpl(url, {
		method: "GET",
		headers: {
			Accept: "application/json",
			"User-Agent": USER_AGENT,
		},
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});

	if (response.status === 404) return null;
	if (!response.ok) {
		throw new Error(`Open Food Facts barcode lookup failed (${response.status})`);
	}

	const data = (await response.json()) as OffBarcodeResponse;
	if (data.status !== 1 || !data.product) return null;

	return normalizeOffProduct({ ...data.product, code: data.product.code ?? cleanBarcode }, today);
}

export async function searchFoodsOnOpenFoodFacts(
	query: string,
	today: string,
	limit = 5,
	fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): Promise<CustomFood[]> {
	const trimmed = query.trim();
	if (!trimmed) return [];

	const params = new URLSearchParams({
		search_terms: trimmed,
		search_simple: "1",
		action: "process",
		json: "1",
		page_size: String(Math.min(Math.max(limit, 1), 15)),
		fields: "code,product_name,product_name_en,brands,serving_size,serving_quantity,nutriments",
	});
	const url = `https://au.openfoodfacts.org/cgi/search.pl?${params.toString()}`;

	const response = await fetchImpl(url, {
		method: "GET",
		headers: {
			Accept: "application/json",
			"User-Agent": USER_AGENT,
		},
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});

	if (!response.ok) {
		throw new Error(`Open Food Facts search failed (${response.status})`);
	}

	const data = (await response.json()) as OffSearchResponse;
	const products = data.products ?? [];
	const normalized: CustomFood[] = [];
	const seen = new Set<string>();

	for (const product of products) {
		const food = normalizeOffProduct(product, today);
		if (!food || seen.has(food.id)) continue;
		seen.add(food.id);
		normalized.push(food);
		if (normalized.length >= limit) break;
	}

	return normalized;
}
