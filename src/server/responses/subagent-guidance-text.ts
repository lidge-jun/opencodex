export function applyInjectionPlaceholders(prompt: string, model?: string, effort?: string, roster?: string, fallback?: string): string {
  return prompt
    .replaceAll("{{model}}", model ?? "")
    .replaceAll("{{effort}}", effort ?? "")
    .replaceAll("{{roster}}", roster ?? "")
    .replaceAll("{{fallback}}", fallback ?? "");
}



export function subagentRosterText(models: Array<{ model: string; efforts: string[] }>, omitted = 0): string {
  if (models.length === 0) return "";
  // A shortened list must not read as the complete one, or the agent rules out a usable model.
  const more = omitted > 0 ? `, and ${omitted} more that spawn_agent lists` : "";
  const ladders = new Set(models.map(model => model.efforts.join("/")));
  if (!ladders.has("") && ladders.size === 1) {
    return ` Available models (reasoning_effort ${[...ladders][0]}): ${models
      .map(model => `"${model.model}"`)
      .join(", ")}${more}.`;
  }
  const entries = models.map(model => model.efforts.length > 0
    ? `"${model.model}" (${model.efforts.join("/")})`
    : `"${model.model}"`);
  return ` Available models (valid reasoning_effort): ${entries.join(", ")}${more}.`;
}

/** Roster text for the longest leading run of models that fits in `budget` characters. */
export function subagentRosterTextWithin(models: Array<{ model: string; efforts: string[] }>, budget: number): string {
  for (let count = models.length; count > 0; count--) {
    const text = subagentRosterText(models.slice(0, count), models.length - count);
    if (text.length <= budget) return text;
  }
  return "";
}
