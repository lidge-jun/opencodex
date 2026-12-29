/** Cheap request-side evidence extraction for policy routing (RI-05). */

import type { PolicyRequestEvidence } from "./evaluator";

/** Walk a body fragment for image parts. */
function containsImagePart(value: unknown): boolean {
  if (typeof value === "string") return false;
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(containsImagePart);
  const record = value as Record<string, unknown>;
  if (record.type === "image" || record.type === "input_image") return true;
  if (record.image_url !== undefined || record.image !== undefined) return true;
  if (record.content !== undefined && containsImagePart(record.content)) return true;
  return false;
}

function inputContainsImage(input: unknown): boolean {
  if (typeof input === "string") return false;
  if (!Array.isArray(input)) return false;
  return input.some(containsImagePart);
}

export function evidenceFromBody(body: unknown): PolicyRequestEvidence {
  if (!body || typeof body !== "object" || Array.isArray(body)) return {};
  const record = body as Record<string, unknown>;
  const tools = Array.isArray(record.tools) && record.tools.length > 0;
  const image = inputContainsImage(record.input) || inputContainsImage(record.messages);
  return {
    ...(tools ? { toolsRequired: true } : {}),
    ...(image ? { imageInputRequired: true } : {}),
  };
}
