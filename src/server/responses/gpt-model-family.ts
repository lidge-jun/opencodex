const GPT_FAMILY_PATTERN = /^(?:gpt-|o1(?:$|[-.])|o3(?:$|[-.])|o4(?:$|[-.])|chatgpt-)/i;
const SYNTHETIC_ROW_SUFFIX = /--(?:fast|minimal|low|medium|high|xhigh|max|none)$/i;

/** True when a model selector (with optional provider prefix or synthetic row suffix) belongs to the GPT family. */
export function isGptFamilyModelId(modelId: string): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  const base = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  const stripped = base.replace(SYNTHETIC_ROW_SUFFIX, "");
  return GPT_FAMILY_PATTERN.test(stripped);
}
