import { providerPersistentMessages, type ProviderPersistentPolicy } from "../../config/provider-persistent";
import { modeBody, statedLimits } from "../../config/provider-persistent-prompt";

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** An open Codex keeps the limits it started with. The wording must match them exactly, and it can never raise a limit. */
export function shownPolicy(input: unknown, current: ProviderPersistentPolicy): ProviderPersistentPolicy {
  if (!Array.isArray(input)) return current;
  const texts = input.flatMap(item => record(item) && item.role === "developer" && Array.isArray(item.content) ? item.content : [])
    .flatMap(part => record(part) && typeof part.text === "string" ? [part.text] : []);
  const mode = texts.findLast(text => text.startsWith("<persistent_mode>"));
  const seconds = /^<developer_instructions>Stay within this turn's fixed (\d{1,6})-second budget\./.exec(texts.findLast(text => text.startsWith("<developer_instructions>Stay within")) ?? "");
  const stated = mode && seconds && statedLimits(mode);
  if (!stated) return current;
  const shown = { ...current, ...stated, budgetSeconds: Number(seconds[1]) };
  return modeBody(mode) === providerPersistentMessages(shown).persistent_instructions + "\n</persistent_mode>" ? shown : current;
}

export function budgetIndex(input: unknown[], policy: ProviderPersistentPolicy, started: number, fresh: boolean): number {
  const messages = providerPersistentMessages(policy);
  const budget = messages.persistent_turn_budget;
  const label = budget.deadline_template.split("{{ deadline }}")[0]!;
  const prefix = "<developer_instructions>" + budget.instructions + "</developer_instructions>\n\n" + label;
  let clock = -1;
  let found = false;
  let deadline = NaN;
  for (const [index, item] of input.entries()) {
    if (!record(item)) continue;
    if (fresh && (item.role === "assistant" || item.type === "reasoning" || item.type === "function_call"
      || item.type === "function_call_output" || item.type === "custom_tool_call" || item.type === "custom_tool_call_output")) {
      deadline = NaN;
    }
    if (item.role !== "developer" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (!record(part) || part.type !== "input_text" || typeof part.text !== "string") continue;
      if (part.text.startsWith("<persistent_mode>")) found = modeBody(part.text) === messages.persistent_instructions + "\n</persistent_mode>";
      if (part.text === "The previous reasoning budget and deadline no longer apply."
        || (part.text.startsWith("<developer_instructions>") && part.text.includes(label))) deadline = NaN;
      if (part.text.startsWith(prefix)) {
        clock = index;
        const text = part.text.slice(prefix.length);
        deadline = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC$/.test(text)
          ? Date.parse(text.replace(" ", "T").replace(" UTC", "Z")) : NaN;
      }
    }
  }
  // The client clock is evidence, never a source of extra time.
  return found && Math.abs(deadline - started - policy.budgetSeconds * 1000) <= 5000 ? clock : -1;
}
