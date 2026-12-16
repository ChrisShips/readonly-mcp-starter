import type { Usage } from '../agent/types';

export interface Price {
  /** US dollars per million tokens. */
  input: number;
  output: number;
  /** Five-minute cache writes. */
  cacheWrite: number;
  cacheRead: number;
}

/** When the prices below were last checked. */
export const PRICES_AS_OF = '2026-11-03';

/**
 * List prices in US dollars per million tokens. Check https://claude.com/pricing
 * before you quote a cost. Cache writes are 1.25 times input. Cache reads are
 * the listed rate, or 0.1 times input where no rate is listed.
 */
export const PRICES: Record<string, Price> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-7': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
};

/** The price for a model id, matching dated ids such as `claude-opus-5-20260101` too. */
export function priceOf(model: string): Price | undefined {
  const key = Object.keys(PRICES)
    .filter((name) => model === name || model.startsWith(`${name}-`))
    .sort((a, b) => b.length - a.length)[0];
  return key === undefined ? undefined : PRICES[key];
}

export interface Cost {
  usd: number;
  /** Models with no price in the table. Their tokens aren't in `usd`. */
  unpriced: string[];
}

export function costOf(usage: readonly Usage[]): Cost {
  let usd = 0;
  const unpriced = new Set<string>();
  for (const entry of usage) {
    const price = priceOf(entry.model);
    if (!price) {
      unpriced.add(entry.model);
      continue;
    }
    usd +=
      (entry.inputTokens * price.input +
        entry.outputTokens * price.output +
        entry.cacheWriteTokens * price.cacheWrite +
        entry.cacheReadTokens * price.cacheRead) /
      1_000_000;
  }
  return { usd, unpriced: [...unpriced] };
}

export function totalTokens(usage: readonly Usage[]) {
  return usage.reduce(
    (sum, entry) => ({
      input: sum.input + entry.inputTokens,
      output: sum.output + entry.outputTokens,
      cacheWrite: sum.cacheWrite + entry.cacheWriteTokens,
      cacheRead: sum.cacheRead + entry.cacheReadTokens,
    }),
    { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
  );
}
