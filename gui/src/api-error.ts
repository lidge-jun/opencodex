export async function apiErrorMessage(
  response: Response,
  fallback: string,
  targetChangedMessage?: string,
): Promise<string> {
  try {
    const data = await response.json() as { error?: unknown };
    return errorMessageFrom(data, fallback, targetChangedMessage);
  } catch {
    // The fallback is the stable UI contract for empty/non-JSON failures.
  }
  return fallback;
}

/** A parsed local-management error body that means "the dashboard target moved". */
export function isTargetChangedError(data: unknown): boolean {
  return typeof data === "object" && data !== null && (data as { error?: unknown }).error === "target_changed";
}

export function errorMessageFrom(data: unknown, fallback: string, targetChangedMessage?: string): string {
  if (isTargetChangedError(data)) return targetChangedMessage ?? fallback;
  const error = typeof data === "object" && data !== null ? (data as { error?: unknown }).error : undefined;
  return typeof error === "string" && error.trim() ? error.trim() : fallback;
}
