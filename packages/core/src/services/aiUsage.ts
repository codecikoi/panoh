import { eq, gte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { aiUsage, households } from "../db/schema.js";
import { usageCostUsd, type AiUsage } from "../ai/pricing.js";
import { log } from "../logger.js";

export type AiPurpose = "extract" | "insights";

/** Adds one model call to the family's daily tally. Never throws: losing a tally must not break a reply. */
export async function recordAiUsage(db: Db, householdId: number, purpose: AiPurpose, usage: AiUsage, now = new Date()): Promise<void> {
  try {
    await db
      .insert(aiUsage)
      .values({
        householdId,
        day: now.toISOString().slice(0, 10),
        model: usage.model,
        purpose,
        calls: 1,
        inputTokens: usage.input,
        outputTokens: usage.output,
        cacheReadTokens: usage.cacheRead,
        cacheWriteTokens: usage.cacheWrite,
      })
      .onConflictDoUpdate({
        target: [aiUsage.householdId, aiUsage.day, aiUsage.model, aiUsage.purpose],
        set: {
          calls: sql`${aiUsage.calls} + 1`,
          inputTokens: sql`${aiUsage.inputTokens} + excluded.input_tokens`,
          outputTokens: sql`${aiUsage.outputTokens} + excluded.output_tokens`,
          cacheReadTokens: sql`${aiUsage.cacheReadTokens} + excluded.cache_read_tokens`,
          cacheWriteTokens: sql`${aiUsage.cacheWriteTokens} + excluded.cache_write_tokens`,
        },
      });
  } catch (err) {
    log.warn("ai usage: not recorded", { err, householdId, purpose });
  }
}

export interface AiSpendHousehold {
  householdId: number;
  /** Group title; null for a private chat. */
  title: string | null;
  calls: number;
  costUsd: number;
}

export interface AiSpend {
  calls: number;
  costUsd: number;
  /** Calls to a model missing from the price table: counted, not priced. */
  unpricedCalls: number;
  byPurpose: { purpose: AiPurpose; calls: number; costUsd: number }[];
  /** Share of cached prompt tokens read rather than written, or null before any caching. */
  cacheHitShare: number | null;
  /** Most expensive families first. */
  households: AiSpendHousehold[];
}

/** Model spend from a UTC day (YYYY-MM-DD) to now, priced with the current price table. */
export async function loadAiSpend(db: Db, fromDay: string): Promise<AiSpend> {
  const rows = await db
    .select({
      householdId: aiUsage.householdId,
      title: households.title,
      model: aiUsage.model,
      purpose: aiUsage.purpose,
      calls: sql<number>`sum(${aiUsage.calls})`.mapWith(Number),
      input: sql<number>`sum(${aiUsage.inputTokens})`.mapWith(Number),
      output: sql<number>`sum(${aiUsage.outputTokens})`.mapWith(Number),
      cacheRead: sql<number>`sum(${aiUsage.cacheReadTokens})`.mapWith(Number),
      cacheWrite: sql<number>`sum(${aiUsage.cacheWriteTokens})`.mapWith(Number),
    })
    .from(aiUsage)
    .innerJoin(households, eq(households.id, aiUsage.householdId))
    .where(gte(aiUsage.day, fromDay))
    .groupBy(aiUsage.householdId, households.title, aiUsage.model, aiUsage.purpose);

  const spend: AiSpend = { calls: 0, costUsd: 0, unpricedCalls: 0, byPurpose: [], cacheHitShare: null, households: [] };
  const purposes = new Map<AiPurpose, { purpose: AiPurpose; calls: number; costUsd: number }>();
  const families = new Map<number, AiSpendHousehold>();
  let cacheRead = 0;
  let cacheWrite = 0;
  for (const row of rows) {
    const cost = usageCostUsd(row, row.model);
    const purpose = row.purpose as AiPurpose;
    spend.calls += row.calls;
    if (cost === null) spend.unpricedCalls += row.calls;
    else spend.costUsd += cost;
    cacheRead += row.cacheRead;
    cacheWrite += row.cacheWrite;

    const p = purposes.get(purpose) ?? { purpose, calls: 0, costUsd: 0 };
    p.calls += row.calls;
    p.costUsd += cost ?? 0;
    purposes.set(purpose, p);

    const f = families.get(row.householdId) ?? { householdId: row.householdId, title: row.title, calls: 0, costUsd: 0 };
    f.calls += row.calls;
    f.costUsd += cost ?? 0;
    families.set(row.householdId, f);
  }
  spend.byPurpose = [...purposes.values()].sort((a, b) => b.costUsd - a.costUsd);
  spend.households = [...families.values()].sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls);
  spend.cacheHitShare = cacheRead + cacheWrite > 0 ? cacheRead / (cacheRead + cacheWrite) : null;
  return spend;
}
