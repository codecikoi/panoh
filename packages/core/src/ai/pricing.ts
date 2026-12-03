/** Tokens one model call used, as the API billed them. */
export interface AiUsage {
  /** The model that answered (response.model). */
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** USD per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache writes: 1.25 × input. */
  cacheWrite: number;
}

/**
 * Anthropic first-party API prices as of 2026-12; update by hand from the pricing page when they change.
 * Cache reads differ by model; 5-minute cache writes are 1.25 × input everywhere.
 * Besides the two models the bot uses, the models a refused insights request may fall back to.
 */
export const MODEL_PRICES: Record<string, ModelPrice> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
};

export function priceOf(model: string): ModelPrice | undefined {
  return MODEL_PRICES[model] ?? Object.entries(MODEL_PRICES).find(([id]) => model.startsWith(`${id}-`))?.[1];
}

/** What the tokens cost in USD, or null for a model missing from the price table. */
export function usageCostUsd(usage: Omit<AiUsage, "model">, model: string): number | null {
  const price = priceOf(model);
  if (!price) return null;
  return (
    (usage.input * price.input + usage.output * price.output + usage.cacheRead * price.cacheRead + usage.cacheWrite * price.cacheWrite) / 1_000_000
  );
}
