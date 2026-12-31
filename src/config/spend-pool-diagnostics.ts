import { readExistingSpendSalt, spendPoolAliasesError, validatePoolAliasOwners } from "../lib/spend-pool-alias-validation";
import { rawConfigRecord } from "./load-degrade";
import { getConfigDir } from "./paths";

export function rawPoolAliasesError(value: unknown): string | undefined {
  const record = rawConfigRecord(value);
  if (!record) return undefined;
  const aliases = record.spendPoolAliases;
  const shapeError = spendPoolAliasesError(aliases);
  if (shapeError) return shapeError;
  const mapping = rawConfigRecord(aliases);
  if (!mapping || Object.keys(mapping).length === 0) return undefined;
  const providers = rawConfigRecord(record.providers ?? {});
  if (!providers) return "providers must be an object to validate spendPoolAliases";
  const targetError = spendPoolAliasesError(aliases, Object.keys(providers));
  if (targetError) return targetError;
  const salt = readExistingSpendSalt(getConfigDir());
  if (!salt) return "spendPoolAliases requires a safely readable existing spend salt";
  return validatePoolAliasOwners(aliases, salt, Object.keys(providers));
}
