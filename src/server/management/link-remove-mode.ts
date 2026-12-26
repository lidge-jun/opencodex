import type { LinkRetirementMode } from "../../link/retirement";

/** The retirement mode a removal claims. Shared so execute and reserved do not import each other. */
export const removalMode = (force: boolean, purge: boolean): LinkRetirementMode =>
  force ? "force" : purge ? "purge" : "disconnect";
