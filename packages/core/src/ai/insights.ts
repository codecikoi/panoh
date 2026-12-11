import { z } from "zod";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { anthropic } from "./client.js";
import type { AiUsage } from "./pricing.js";
import { env } from "../config.js";
import { log } from "../logger.js";
import type { MonthlySummary } from "../services/summary.js";

const InsightsSchema = z.object({
  highlights: z.array(z.string()),
  tips: z.array(z.string()),
  mood: z.enum(["good", "neutral", "warning"]),
});

export type Insights = z.infer<typeof InsightsSchema>;

const INSIGHTS_SYSTEM_PROMPT = `You write the short "insights" section of a monthly family budget summary for a Telegram bot.
You receive the computed numbers (already correct, already in the household's base currency). You never compute or invent numbers: quote only values present in the input, rounded sensibly.
Write in the language given by "locale". Tone: warm, concise, friendly, like a smart friend, no lecturing, no generic advice.
- highlights: 2–4 one-line observations that matter (what grew, what dominates, unusual single purchases, pace vs last month, upcoming bills vs balance). Each ≤ 120 characters, may start with an emoji.
- tips: 1–3 concrete, specific suggestions grounded in the data (e.g. which category to cap and by how much). ≤ 120 characters each. If the data is thin, give one gentle tip about tracking consistently.
- The JSON may contain "outlook": forecast (money still to pay this month and the free money left; only income already received is counted), budgets (monthly limits per category with usage), goals (savings goals with progress and the monthly pace needed), plans (planned expenses this month). Use them when relevant: a limit that is close or exceeded, a shortfall, a goal falling behind.
- The JSON may contain "afterRequired" (current month, once the family told the bot how much money they have): onHand is the money on hand by the records, required is what must still be paid this month (bills not marked paid, open plans, savings still missing), after = onHand − required, perDay = after spread over the days left. When it is present, talk about money in these terms and do not quote outlook.forecast.free: that counts only this month's income and contradicts the money on hand.
- The JSON may contain "loans": the family's loans as they stand now (monthly payment, money left to pay, payments left, the last month; "estimated" means worked out from the money left). Amounts there are in each loan's own currency, totals in the base currency. Mention them only when it matters: a loan ending soon, loan payments taking a large share of income.
- mood: "good" if spending is under control, "warning" if expenses exceed income, the forecast shows a shortfall (or afterRequired.after is below zero), a limit is exceeded or a category jumped a lot, otherwise "neutral".
Plain text only, no markdown, no HTML.`;

/** `onUsage` hears the tokens of every answered call, refusals included: they are billed too. */
export async function generateInsights(summary: MonthlySummary, locale: string, onUsage?: (usage: AiUsage) => void): Promise<Insights | null> {
  // Who spent what stays between the family: the model gets the numbers without the per-person split.
  const { byPerson: _byPerson, ...shared } = summary;
  const payload = JSON.stringify(shared);
  try {
    const response = await anthropic().beta.messages.parse({
      model: env().AI_INSIGHTS_MODEL,
      max_tokens: 2048,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: [{ type: "text", text: INSIGHTS_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: `locale: ${locale}\n\nSummary JSON:\n${payload}` }],
      output_config: { effort: "medium", format: betaZodOutputFormat(InsightsSchema) },
    });
    onUsage?.({
      model: response.model,
      input: response.usage.input_tokens,
      output: response.usage.output_tokens,
      cacheRead: response.usage.cache_read_input_tokens ?? 0,
      cacheWrite: response.usage.cache_creation_input_tokens ?? 0,
    });
    if (response.stop_reason === "refusal") {
      log.warn("insights: refusal", { category: response.stop_details?.category ?? null });
      return null;
    }
    const parsed = response.parsed_output;
    if (!parsed) return null;
    return {
      highlights: parsed.highlights.slice(0, 4),
      tips: parsed.tips.slice(0, 3),
      mood: parsed.mood,
    };
  } catch (err) {
    log.error("insights: failed", { err });
    return null;
  }
}
