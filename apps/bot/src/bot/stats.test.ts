import { describe, expect, it } from "vitest";
import type { AiSpend, PlatformStats } from "@madat/core";
import { statsText } from "./render.js";

const platform: PlatformStats = {
  users: 21,
  newUsers: 2,
  chats: 22,
  newChats: 1,
  groups: 4,
  privateChats: 18,
  active7d: 3,
  active30d: 4,
  records: 291,
  newRecords: 14,
};

const none: AiSpend = { calls: 0, costUsd: 0, unpricedCalls: 0, byPurpose: [], cacheHitShare: null, households: [] };

describe("/stats", () => {
  it("shows model spend by purpose, per active chat and the costliest families", () => {
    const month: AiSpend = {
      calls: 12,
      costUsd: 0.0642,
      unpricedCalls: 0,
      byPurpose: [
        { purpose: "insights", calls: 1, costUsd: 0.05 },
        { purpose: "extract", calls: 11, costUsd: 0.0142 },
      ],
      cacheHitShare: 0.5,
      households: [],
    };
    const last30: AiSpend = {
      ...month,
      calls: 40,
      costUsd: 1.2,
      unpricedCalls: 2,
      cacheHitShare: 0.55,
      households: [
        { householdId: 7, title: "Семья <A>", calls: 30, costUsd: 0.9 },
        { householdId: 9, title: null, calls: 10, costUsd: 0.3 },
      ],
    };
    const text = statsText(platform, { monthStart: "2026-12-01", month, last30 });
    expect(text).toContain("С 1 декабря: <b>$0.064</b> · запросов 12");
    expect(text).toContain("· советы к сводке: $0.050 · 1");
    expect(text).toContain("· разбор сообщений: $0.014 · 11");
    expect(text).toContain("За 30 дней: <b>$1.20</b> · запросов 40 · на активный чат ≈ $0.300");
    expect(text).toContain("Кэш промпта: 55% из кэша");
    expect(text).toContain("Без цены (модели нет в таблице цен): запросов 2");
    expect(text).toContain("#7 «Семья &lt;A&gt;» $0.900, #9 личка $0.300");
  });

  it("says so when the model was not called", () => {
    expect(statsText(platform, { monthStart: "2026-12-01", month: none, last30: none })).toContain("за 30 дней запросов нет");
  });
});
