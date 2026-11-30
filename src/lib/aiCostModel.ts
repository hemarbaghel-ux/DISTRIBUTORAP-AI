/**
 * Milestone 3 & 6 — Cost & Performance Analytics Model
 *
 * Uses explicit, configurable USD-per-1M-token schedules so benchmark reports and
 * per-organization analytics compute reproducible document-processing unit economics
 * without fabricating billing rates.
 */

export interface ModelTokenPricingRate {
  inputUsdPer1M: number;
  cachedInputUsdPer1M: number;
  outputAndThoughtsUsdPer1M: number;
  pricingBasis: 'published_or_configured_estimate';
}

export const DEFAULT_MODEL_PRICING_SCHEDULE: Record<string, ModelTokenPricingRate> = {
  'gemini-4-hydrogen': {
    // Published Gemini 4 Hydrogen API tariff: $1.50/1M input, $0.075/1M cached read, $7.50/1M output+thinking
    inputUsdPer1M: Number(process.env.GEMINI_4_HYDROGEN_INPUT_USD_1M || 1.5),
    cachedInputUsdPer1M: Number(process.env.GEMINI_4_HYDROGEN_CACHED_USD_1M || 0.075),
    outputAndThoughtsUsdPer1M: Number(process.env.GEMINI_4_HYDROGEN_OUTPUT_USD_1M || 7.5),
    pricingBasis: 'published_or_configured_estimate',
  },
  'gemini-3.1-flash-lite': {
    // Published Gemini 3.1 Flash-Lite API tariff: $0.25/1M input, $0.025/1M cached read, $1.50/1M output
    inputUsdPer1M: Number(process.env.GEMINI_31_FLASH_LITE_INPUT_USD_1M || 0.25),
    cachedInputUsdPer1M: Number(process.env.GEMINI_31_FLASH_LITE_CACHED_USD_1M || 0.025),
    outputAndThoughtsUsdPer1M: Number(process.env.GEMINI_31_FLASH_LITE_OUTPUT_USD_1M || 1.5),
    pricingBasis: 'published_or_configured_estimate',
  },
};

export function getModelPricingRate(model: string): ModelTokenPricingRate {
  return (
    DEFAULT_MODEL_PRICING_SCHEDULE[model] ?? {
      inputUsdPer1M: 1.5,
      cachedInputUsdPer1M: 0.075,
      outputAndThoughtsUsdPer1M: 7.5,
      pricingBasis: 'published_or_configured_estimate',
    }
  );
}

export function estimateAiUsageCostUsd(params: {
  model: string;
  promptTokens: number;
  outputTokens: number;
  thoughtsTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
}): number {
  const rate = getModelPricingRate(params.model);
  const cached = Math.max(0, Math.min(params.promptTokens, params.cachedTokens ?? 0));
  const uncachedPrompt = Math.max(0, params.promptTokens - cached);

  // If thoughtsTokens wasn't logged separately (e.g. legacy DB row), infer reasoning tokens from totalTokens
  const explicitThoughts = params.thoughtsTokens ?? 0;
  const inferredOther =
    params.thoughtsTokens === undefined && typeof params.totalTokens === 'number'
      ? Math.max(0, params.totalTokens - params.promptTokens - params.outputTokens)
      : explicitThoughts;

  const billableOutput = Math.max(0, params.outputTokens + inferredOther);

  const usd =
    (uncachedPrompt / 1_000_000) * rate.inputUsdPer1M +
    (cached / 1_000_000) * rate.cachedInputUsdPer1M +
    (billableOutput / 1_000_000) * rate.outputAndThoughtsUsdPer1M;

  return Math.round(usd * 1_000_000) / 1_000_000;
}

export function computePercentileMs(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
