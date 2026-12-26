export function accountCacheKey(provider: string, accountId: string): string {
  return `${provider}\u0000${accountId}`;
}
