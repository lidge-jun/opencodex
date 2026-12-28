import { DESKTOP_FAMILIES, DESKTOP_ASSIGNMENT_KEYS, DESKTOP_PROFILE_KEYS } from "../../claude/desktop-profile";
import { JEV_QUOTA_TIER_KEYS } from "../../combos/jev-quota-config";
import { JEV_SESSION_PIN_KEYS } from "../../combos/jev-session-pin-config";
import { COMBO_COOLDOWN_REPROBE_KEYS } from "../../combos/types";
import { POOL_ACCOUNT_EGRESS_KEYS } from "../../lib/provider-egress";
import { OPENROUTER_ROUTING_KEYS } from "../../providers/openrouter-routing";
import { VERCEL_GATEWAY_ROUTING_KEYS } from "../../providers/vercel-gateway-routing";
import { COST4_RATE_KEYS, PROMPT_LENGTH_PRICING_KEYS } from "../../usage/user-cost-validation";
import { clientModelVisibilitySchema } from "../client-model-visibility";
import { DASHBOARD_TRUSTED_PROXY_KEYS } from "../dashboard-trusted-proxy";
import { MODEL_CAPABILITY_AXES, MODEL_CAPABILITY_PROBE_KEYS, MODEL_CAPABILITY_VIDEO_KEYS } from "../provider-validation";
import { closedShape, shapeOfSchema, unreadableUnder, withContained, withServerState, type FieldShape, type ObjectShape } from "../unknown-fields";
import { configSchema } from "./config-schema";
import { apiKeyEntrySchema, MODEL_PRICE_REFERENCE_KEYS } from "./leaf-validators";

const record = (value: FieldShape): FieldShape => ({ kind: "record", value });
const list = (element: FieldShape): FieldShape => ({ kind: "array", element });
const open = (fields: Readonly<Record<string, FieldShape>>): ObjectShape =>
  ({ kind: "object", open: true, fields: new Map(Object.entries(fields)) });
const extend = (shape: ObjectShape, fields: Readonly<Record<string, FieldShape>>): ObjectShape =>
  ({ ...shape, fields: new Map([...shape.fields, ...Object.entries(fields)]) });
const contained = (shape: FieldShape): FieldShape => withContained(shape, true);

/**
 * The maps whose row names messages may print, because a row is named by provider, model or combo. The
 * names in any other map are hidden: they can be account or device ids, which must not reach a log.
 */
const PRINTABLE_ROW_NAMES: ReadonlySet<string> = new Set([
  "providers",
  ...["modelCapabilities", "modelCapabilityProbes", "modelCosts", "modelOpenRouterRouting", "modelPriceReferences",
    "modelVercelGatewayRouting", "requestPacing.models"].map(field => `providers.*.${field}`),
  "fallback.providers", "fallback.routes", "combos", "claudeCode.desktopProfile.assignments",
]);

function withPrintableRowNames(shape: FieldShape, path = ""): FieldShape {
  if (shape.kind === "leaf") return shape;
  if (shape.kind === "array") return { ...shape, element: withPrintableRowNames(shape.element, `${path}[]`) };
  if (shape.kind === "record") return { ...shape, printsRowNames: PRINTABLE_ROW_NAMES.has(path), value: withPrintableRowNames(shape.value, `${path}.*`) };
  return { ...shape, fields: new Map([...shape.fields].map(([key, field]) => [key, withPrintableRowNames(field, path ? `${path}.${key}` : key)])) };
}

function objectShape(shape: FieldShape | undefined): ObjectShape {
  if (shape?.kind !== "object") throw new Error("config schema shape changed");
  return shape;
}

/**
 * The closed objects of `config.json`. Most come straight from the zod schema. The rest are checked
 * by hand-written validators behind `z.unknown()`, or not by the schema at all, and are named here
 * from the key lists those validators use.
 *
 * A block is contained when an unknown key in it costs at most that block, or its row. Most settings
 * blocks are: they read as unset, which keeps an opt-in off when a later build added a condition this
 * one cannot honour. The others would take a combo, a provider or the whole document with them.
 */
function buildConfigFieldShape(): ObjectShape {
  const root = objectShape(shapeOfSchema(configSchema));
  const providers = root.fields.get("providers");
  const provider = objectShape(providers?.kind === "record" ? providers.value : undefined);
  const visibility = withContained(shapeOfSchema(clientModelVisibilitySchema), false);
  const openRouterRouting = closedShape(OPENROUTER_ROUTING_KEYS);
  const vercelRouting = closedShape(VERCEL_GATEWAY_ROUTING_KEYS);
  return extend(root, {
    // A lost decline would ask for consent again, and an unreadable link refuses every later save.
    telemetry: withContained(objectShape(root.fields.get("telemetry")), false),
    client: withContained(objectShape(root.fields.get("client")), false),
    // `placeholderIds` and `huggingFace` are retired fields, not unknown ones: the schema handles them.
    codexRoleCapability: extend(objectShape(root.fields.get("codexRoleCapability")), { huggingFace: { kind: "leaf" } }),
    // A key row with a limit this build cannot read stops that key instead of lifting the limit.
    apiKeys: contained(list(shapeOfSchema(apiKeyEntrySchema))),
    codexAccountPauseState: withServerState(contained(root.fields.get("codexAccountPauseState")!)),
    codexQuotaActivationHolds: withServerState(contained(record(closedShape(["fiveHour", "weekly"])))),
    dashboardTrustedProxy: contained(closedShape(DASHBOARD_TRUSTED_PROXY_KEYS)),
    // A model list, read the same way in every client: an edit of it must take effect.
    codexModelVisibility: visibility,
    // An unknown key can restrict the route, so the account sends nothing instead of using the rest of it.
    codexAccounts: list(open({ egress: unreadableUnder(closedShape(POOL_ACCOUNT_EGRESS_KEYS), "unreadable") })),
    combos: record(open({
      cooldownReprobe: closedShape(COMBO_COOLDOWN_REPROBE_KEYS),
      decisionQuotaTiers: closedShape(JEV_QUOTA_TIER_KEYS),
      sessionPin: closedShape(JEV_SESSION_PIN_KEYS),
    })),
    claudeCode: open({
      desktopProfile: closedShape(DESKTOP_PROFILE_KEYS, {
        assignments: record(closedShape(DESKTOP_ASSIGNMENT_KEYS)),
        defaults: closedShape(DESKTOP_FAMILIES),
      }),
      desktopModelVisibility: visibility,
      cliModelVisibility: visibility,
    }),
    // The one row a load removes is the retired OpenCode Free provider.
    providers: { kind: "record", retiresRows: true, value: extend(provider, {
      responsesItemIdRepair: extend(objectShape(provider.fields.get("responsesItemIdRepair")), { placeholderIds: { kind: "leaf" } }),
      initialModelSelection: withServerState(provider.fields.get("initialModelSelection")!),
      openRouterRouting,
      modelOpenRouterRouting: record(openRouterRouting),
      vercelGatewayRouting: vercelRouting,
      modelVercelGatewayRouting: record(vercelRouting),
      // The load sanitizers drop what they cannot read in these, row by row, and say so.
      retryOn429: contained(provider.fields.get("retryOn429")!),
      modelCosts: contained(record(closedShape([...COST4_RATE_KEYS, "promptLengthPricing"], {
        promptLengthPricing: closedShape(PROMPT_LENGTH_PRICING_KEYS, { rates: closedShape(COST4_RATE_KEYS) }),
      }))),
      modelPriceReferences: contained(record(closedShape(MODEL_PRICE_REFERENCE_KEYS))),
      modelCapabilities: contained(record(closedShape(MODEL_CAPABILITY_AXES, { video: closedShape(MODEL_CAPABILITY_VIDEO_KEYS) }))),
      modelCapabilityProbes: contained(record(closedShape(MODEL_CAPABILITY_PROBE_KEYS))),
    }) },
  });
}

let shape: ObjectShape | undefined;
/** Built on first use: the schema modules import one another. */
export function configFieldShape(): ObjectShape {
  return shape ??= objectShape(withPrintableRowNames(buildConfigFieldShape()));
}
