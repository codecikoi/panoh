import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDb, type DbHandle } from "../db/client.js";
import { getOrCreateHousehold } from "./households.js";
import { loadAiSpend, recordAiUsage } from "./aiUsage.js";
import { priceOf, usageCostUsd, type AiUsage } from "../ai/pricing.js";
import { createTransaction } from "./transactions.js";
import { loadMonthlySummary } from "./summary.js";
import { getInsights } from "./insights.js";

vi.mock("../ai/insights.js", () => ({
  generateInsights: vi.fn(async (_summary: unknown, _locale: string, onUsage?: (u: AiUsage) => void) => {
    onUsage?.({ model: "claude-opus-5-5", input: 2000, output: 1000, cacheRead: 0, cacheWrite: 0 });
    return { highlights: ["ok"], tips: [], mood: "neutral" };
  }),
}));

let handle: DbHandle;

beforeAll(async () => {
  handle = await createTestDb();
});

afterAll(async () => {
  await handle.close();
});

const defaults = { locale: "ru", currency: "UZS", timezone: "Asia/Tashkent" };
const haiku = (cacheRead: number, cacheWrite: number) => ({ model: "claude-haiku-5-5", input: 300, output: 200, cacheRead, cacheWrite });

describe("pricing", () => {
  it("prices every token kind at its own rate", () => {
    // 1M of each: 0.10 input + 0.50 output + 0.01 cache read + 0.125 cache write.
    expect(usageCostUsd({ input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 }, "claude-haiku-5-5")).toBeCloseTo(0.735, 6);
    expect(usageCostUsd({ input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 }, "claude-opus-5-5")).toBeCloseTo(4, 6);
  });

  it("knows dated ids of a priced model and nothing else", () => {
    expect(priceOf("claude-haiku-5-5-20261001")).toBe(priceOf("claude-haiku-5-5"));
    expect(usageCostUsd({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, "some-other-model")).toBeNull();
  });
});

describe("ai usage (pglite)", () => {
  it("adds calls into one row per family, day, model and purpose", async () => {
    const { household: group } = await getOrCreateHousehold(handle.db, { chatId: -2001, chatType: "group", title: "Семья <A>" }, defaults);
    const { household: solo } = await getOrCreateHousehold(handle.db, { chatId: 2002, chatType: "private" }, defaults);
    const day = new Date("2026-12-03T10:00:00Z");

    await recordAiUsage(handle.db, group.id, "extract", haiku(0, 6500), day);
    await recordAiUsage(handle.db, group.id, "extract", haiku(6500, 0), day);
    await recordAiUsage(handle.db, group.id, "insights", { model: "claude-opus-5-5", input: 3000, output: 1500, cacheRead: 0, cacheWrite: 0 }, day);
    await recordAiUsage(handle.db, solo.id, "extract", haiku(6500, 0), day);
    await recordAiUsage(handle.db, solo.id, "extract", { model: "mystery-model", input: 10, output: 10, cacheRead: 0, cacheWrite: 0 }, day);
    // Older than the window: not counted.
    await recordAiUsage(handle.db, solo.id, "extract", haiku(0, 0), new Date("2026-11-01T10:00:00Z"));

    const spend = await loadAiSpend(handle.db, "2026-12-01");
    expect(spend.calls).toBe(5);
    expect(spend.unpricedCalls).toBe(1);

    const extract = (cacheRead: number, cacheWrite: number) => usageCostUsd(haiku(cacheRead, cacheWrite), "claude-haiku-5-5")!;
    const insights = (3000 * 4 + 1500 * 20) / 1e6;
    expect(spend.costUsd).toBeCloseTo(extract(0, 6500) + 2 * extract(6500, 0) + insights, 9);
    expect(spend.byPurpose.map((p) => [p.purpose, p.calls])).toEqual([
      ["insights", 1],
      ["extract", 4],
    ]);
    // Two reads of 6500 against one write of 6500.
    expect(spend.cacheHitShare).toBeCloseTo(2 / 3, 6);
    expect(spend.households.map((h) => [h.householdId, h.title, h.calls])).toEqual([
      [group.id, "Семья <A>", 3],
      [solo.id, null, 2],
    ]);
  });

  it("counts the tokens of generated insights, not of cached ones", async () => {
    const { household } = await getOrCreateHousehold(handle.db, { chatId: -2003, chatType: "group", title: "Insights" }, defaults);
    const today = new Date().toISOString().slice(0, 10);
    await createTransaction(handle.db, { householdId: household.id, kind: "expense", amount: 1000, currency: "UZS", baseCurrency: "UZS", category: "groceries", occurredOn: today });
    const summary = await loadMonthlySummary(handle.db, household, today.slice(0, 7));

    await getInsights(handle.db, household, summary);
    await getInsights(handle.db, household, summary);

    const mine = (await loadAiSpend(handle.db, today)).households.find((h) => h.householdId === household.id);
    expect(mine?.calls).toBe(1);
    expect(mine?.costUsd).toBeCloseTo((2000 * 4 + 1000 * 20) / 1e6, 9);
  });

  it("does not throw when the tally cannot be written", async () => {
    await expect(recordAiUsage(handle.db, 999_999, "extract", haiku(0, 0))).resolves.toBeUndefined();
  });
});
