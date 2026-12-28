import type { OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import {
  DecompressedBodyTooLargeError,
  readBoundedJsonRequestBody,
} from "../request-decompress";

export const MANAGEMENT_JSON_BODY_MAX_BYTES = 4 * 1024 * 1024;

export function readManagementJsonBody<T = unknown>(req: Request): Promise<T> {
  return readBoundedJsonRequestBody(req, MANAGEMENT_JSON_BODY_MAX_BYTES) as Promise<T>;
}

export function readOptionalManagementJsonBody<T = unknown>(req: Request): Promise<T> {
  return readBoundedJsonRequestBody(req, MANAGEMENT_JSON_BODY_MAX_BYTES, undefined, {
    emptyBodyFallback: {},
  }) as Promise<T>;
}

export function managementBodyTooLargeResponse(
  error: unknown,
  req: Request,
  config: OcxConfig,
): Response | null {
  return error instanceof DecompressedBodyTooLargeError
    ? jsonResponse({ error: "request body too large" }, 413, req, config)
    : null;
}

export function rethrowManagementBodyTooLarge(error: unknown): void {
  if (error instanceof DecompressedBodyTooLargeError) throw error;
}

export async function readManagementJsonBodyOr<T>(req: Request, fallback: T): Promise<unknown | T> {
  try {
    return await readManagementJsonBody(req);
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    return fallback;
  }
}

/** For a route that only looks at the fields: a body that cannot be read, or is null, has none. */
export async function readManagementJsonFields(req: Request): Promise<unknown> {
  return await readManagementJsonBodyOr(req, {}) ?? {};
}

/** For a route that needs an object. Any other JSON value fails like a body that is not JSON. */
export async function readManagementJsonObject<T extends object>(req: Request): Promise<T> {
  const body = await readManagementJsonBody(req);
  if (!isJsonObject(body)) throw new SyntaxError("body must be a JSON object");
  return body as T;
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
