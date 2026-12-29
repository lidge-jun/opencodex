export interface OcxTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
  /** Anthropic `tools[*].allowed_callers`: which callers may invoke this tool. */
  allowedCallers?: string[];
  /** MCP namespace (e.g. "mcp__context7") for tools flattened out of a Responses "namespace" tool. */
  namespace?: string;
  /** Freeform/custom tool (e.g. apply_patch): the model's call must be relayed as a custom_tool_call. */
  freeform?: boolean;
  /** Client-executed tool discovery (tool_search): the model's call must be relayed as a tool_search_call. */
  toolSearch?: boolean;
  /** Tool definition restored from a prior tool_search output; transports may prioritize it when catalogs are bounded. */
  loadedFromToolSearch?: boolean;
  /** Cursor-only synthetic exact-match edit tool; never inferred from the wire name. */
  cursorStructuredEdit?: true;
  /** Synthetic web_search tool: the model's call is executed by the gpt-5.6-luna sidecar, not relayed to Codex. */
  webSearch?: boolean;
  /** Synthetic image_gen tool: the model's call is executed by the xAI image bridge sidecar, not relayed to Codex. */
  imageGeneration?: boolean;
  /** Synthetic video_gen tool: executed by the xAI video bridge sidecar. */
  videoGeneration?: boolean;
  /** Synthetic advisor tool: the model's call is intercepted by the advisor sidecar (see src/advisor), never relayed to the client. */
  advisor?: boolean;
}

/** Wire name a chat model sees for a tool. */
export function namespacedToolName(namespace: string | undefined, name: string): string {
  return namespace ? `${namespace}__${name}` : name;
}

/** Whether a declaration actually narrows who may call the tool. */
export function toolRestrictsCallers(tool: Pick<OcxTool, "allowedCallers">): boolean {
  const callers = tool.allowedCallers;
  if (callers === undefined) return false;
  return !(callers.length === 1 && callers[0] === "direct");
}

/** Dotted alias of a namespaced tool's wire name. */
export function dottedToolName(namespace: string | undefined, name: string): string {
  return namespace ? `${namespace}.${name}` : name;
}

/** Codex unified-exec name normalization. */
const LEGACY_SHELL_BRIDGE_TOOL_NAMES = ["exec_command", "shell_command"] as const;
const CODE_MODE_HELPER_TOOL_NAMES = [
  ...LEGACY_SHELL_BRIDGE_TOOL_NAMES,
  "write_stdin",
  "apply_patch",
  "view_image",
  "create_goal",
  "get_goal",
  "update_goal",
] as const;

const GOAL_HELPER_NAMES = ["create_goal", "get_goal", "update_goal"] as const;

/** Bare goal helper, or the same helper under Codex's goals namespace. */
export function codeModeGoalHelperBase(name: string): (typeof GOAL_HELPER_NAMES)[number] | undefined {
  const bare = name.startsWith("default.") ? name.slice("default.".length) : name;
  if ((GOAL_HELPER_NAMES as readonly string[]).includes(bare)) {
    return bare as (typeof GOAL_HELPER_NAMES)[number];
  }
  const namespaced = bare.startsWith("goals.")
    ? bare.slice("goals.".length)
    : bare.startsWith("goals__")
      ? bare.slice("goals__".length)
      : undefined;
  if (namespaced !== undefined && (GOAL_HELPER_NAMES as readonly string[]).includes(namespaced)) {
    return namespaced as (typeof GOAL_HELPER_NAMES)[number];
  }
  return undefined;
}

/** The one declared name that turns nested-helper normalization on. */
export const CODE_MODE_EXEC_TOOL_NAME = "exec";

/** The nested-helper spellings, as a membership view of the same list. */
export const CODE_MODE_HELPER_WIRE_NAMES: ReadonlySet<string> = new Set<string>(
  CODE_MODE_HELPER_TOOL_NAMES,
);

/** A flattened MCP wire name (`mcp__<server>__<tool>`) emitted as a direct tool call. */
export function isCodeModeMcpDirectName(name: string): boolean {
  if (!name.startsWith("mcp__")) return false;
  const rest = name.slice("mcp__".length);
  const separator = rest.indexOf("__");
  return separator > 0 && separator + "__".length < rest.length;
}

/** Spellings that may never be MANUFACTURED as a bare alias for a namespaced tool. */
export const NAMESPACED_BARE_ALIAS_EXCLUDED_NAMES: ReadonlySet<string> = new Set<string>([
  CODE_MODE_EXEC_TOOL_NAME,
  ...CODE_MODE_HELPER_TOOL_NAMES,
]);

/** Normalizes provider-emitted tool names against declared tool catalogs. */
export function normalizeDeclaredToolName(
  name: string,
  declared: ReadonlySet<string> | undefined,
  declaredBare?: ReadonlySet<string>,
  declaredCustom?: ReadonlySet<string>,
): string {
  if (!declared) return name;
  if (declared.has(name)) return name;
  let candidate = name;
  if (name.startsWith("default.")) {
    const bare = name.slice("default.".length);
    const bareDeclared = declaredBare ?? declared;
    if (
      bare.length > 0
      && (
        bareDeclared.has(bare)
        // Muse can wrap the complete `namespace__tool` identity in `default.`. Requiring the
        // exact flattened identity to be declared preserves the #4176 provenance boundary:
        // `default.tool` still cannot borrow a namespaced tool's manufactured bare alias.
        || (bare.includes("__") && declared.has(bare))
      )
      && !declared.has("default." + bare)
      && !declared.has("default__" + bare)
    ) {
      candidate = bare;
    } else if (
      // Code mode never declares bare helper names; a provider that invents `default.`
      // for one still means the nested helper. The same wrapper can surround a direct MCP
      // name, but only a custom exec declaration authorizes that recovery.
      bare.length > 0
      && declared.has(CODE_MODE_EXEC_TOOL_NAME)
      && ((CODE_MODE_HELPER_TOOL_NAMES as readonly string[]).includes(bare)
        || (!bare.startsWith("default.") && codeModeGoalHelperBase(bare) !== undefined)
        || (declaredCustom?.has(CODE_MODE_EXEC_TOOL_NAME) && isCodeModeMcpDirectName(bare)))
      && !declared.has("default." + bare)
      && !declared.has("default__" + bare)
    ) {
      candidate = bare;
    }
  }
  if (!declared.has(CODE_MODE_EXEC_TOOL_NAME)) return candidate;
  if (declared.has(candidate)) return candidate;
  if (candidate === "apply_patch") return CODE_MODE_EXEC_TOOL_NAME;
  // When the catalog explicitly declares any legacy shell bridge name, the environment
  // genuinely exposes that tool — turn normalization off so a call is never mis-routed
  // to `exec`.
  if ((LEGACY_SHELL_BRIDGE_TOOL_NAMES as readonly string[]).some(legacy => declared.has(legacy))) {
    return candidate;
  }
  if ((CODE_MODE_HELPER_TOOL_NAMES as readonly string[]).includes(candidate)
    // The default wrapper may be removed only by the guarded normalization above.
    || (!candidate.startsWith("default.") && codeModeGoalHelperBase(candidate) !== undefined
      && !declared.has("goals__" + codeModeGoalHelperBase(candidate))
      && !declared.has("goals." + codeModeGoalHelperBase(candidate)))) {
    return CODE_MODE_EXEC_TOOL_NAME;
  }
  // A direct `mcp__<server>__<tool>` call names a nested host tool the code-mode catalog
  // never declares; `compileCodeModeHelperInput` turns it into the `tools.<name>(...)`
  // exec body the model could have written itself.
  return declaredCustom?.has(CODE_MODE_EXEC_TOOL_NAME) && isCodeModeMcpDirectName(candidate)
    ? CODE_MODE_EXEC_TOOL_NAME
    : candidate;
}

/** True when a declared catalog is the genuine Codex code-mode shape. */
export function declaresCodeModeExec(declared: ReadonlySet<string> | undefined): boolean {
  if (!declared || !declared.has(CODE_MODE_EXEC_TOOL_NAME)) return false;
  return !(LEGACY_SHELL_BRIDGE_TOOL_NAMES as readonly string[]).some(legacy => declared.has(legacy));
}

export function toolChoiceAliases(tool: Pick<OcxTool, "namespace" | "name">): string[] {
  const wireName = namespacedToolName(tool.namespace, tool.name);
  return tool.namespace ? [wireName, dottedToolName(tool.namespace, tool.name)] : [wireName];
}

function sameToolIdentity(
  left: Pick<OcxTool, "namespace" | "name">,
  right: Pick<OcxTool, "namespace" | "name">,
): boolean {
  return left.namespace === right.namespace && left.name === right.name;
}

type ToolIdentity = Readonly<Pick<OcxTool, "namespace" | "name">>;

function snapshotToolIdentity(tool: Pick<OcxTool, "namespace" | "name">): ToolIdentity {
  return Object.freeze({
    name: tool.name,
    ...(tool.namespace === undefined ? {} : { namespace: tool.namespace }),
  });
}

function buildToolChoiceCatalog(
  tools: readonly ToolIdentity[],
): {
  candidatesByName: ReadonlyMap<string, readonly ToolIdentity[]>;
  sourceCandidatesByName: ReadonlyMap<string, readonly ToolIdentity[]>;
  identitiesByTool: WeakMap<object, ToolIdentity>;
} {
  const index = new Map<string, ToolIdentity[]>();
  const sourceIndex = new Map<string, ToolIdentity[]>();
  const identities = new Map<string, Set<string>>();
  const identitiesByTool = new WeakMap<object, ToolIdentity>();
  for (const tool of tools) {
    const snapshot = snapshotToolIdentity(tool);
    identitiesByTool.set(tool, snapshot);
    const identity = JSON.stringify([snapshot.namespace ?? null, snapshot.name]);
    for (const selector of [...toolChoiceAliases(snapshot), snapshot.name]) {
      const candidates = index.get(selector);
      if (!candidates) {
        index.set(selector, [snapshot]);
        sourceIndex.set(selector, [tool]);
        identities.set(selector, new Set([identity]));
      } else if (!identities.get(selector)!.has(identity)) {
        candidates.push(snapshot);
        sourceIndex.get(selector)!.push(tool);
        identities.get(selector)!.add(identity);
      }
    }
  }
  return { candidatesByName: index, sourceCandidatesByName: sourceIndex, identitiesByTool };
}

/** Compile one immutable view of a request's tool catalog for repeated policy checks. */
export function createToolChoiceResolver(tools: readonly ToolIdentity[] | undefined) {
  const compiled = tools ? buildToolChoiceCatalog(tools) : undefined;
  const candidatesByName = compiled?.candidatesByName;
  const snapshotFor = (tool: ToolIdentity): ToolIdentity | undefined => {
    const snapshot = compiled?.identitiesByTool.get(tool);
    return snapshot && sameToolIdentity(snapshot, tool) ? snapshot : undefined;
  };
  return {
    candidates(name: string): ToolIdentity[] {
      return (candidatesByName?.get(name) ?? []).map(candidate => ({ ...candidate }));
    },
    candidateCount(name: string): number {
      return candidatesByName?.get(name)?.length ?? 0;
    },
    allows(tool: ToolIdentity, allowedTools: ReadonlySet<string>): boolean {
      if (!candidatesByName) return toolChoiceAliases(tool).some(name => allowedTools.has(name));
      const snapshot = snapshotFor(tool);
      return snapshot ? toolAllowedByChoiceFromIndex(snapshot, allowedTools, candidatesByName) : false;
    },
    selects(tool: ToolIdentity, name: string): boolean {
      const snapshot = snapshotFor(tool);
      const candidates = candidatesByName?.get(name);
      return !!snapshot && candidates?.length === 1 && sameToolIdentity(candidates[0], snapshot);
    },
  };
}

/** All tools that could be selected by one client-facing name. */
export function toolChoiceCandidates(
  tools: readonly Pick<OcxTool, "namespace" | "name">[] | undefined,
  name: string,
): Pick<OcxTool, "namespace" | "name">[] {
  if (!tools) return [];
  return [...(buildToolChoiceCatalog(tools).sourceCandidatesByName.get(name) ?? [])];
}

/** Newer Codex clients can select a tool nested in a namespace by its bare name. */
export function toolAllowedByChoice(
  tool: Pick<OcxTool, "namespace" | "name">,
  allowedTools: ReadonlySet<string>,
  tools?: readonly Pick<OcxTool, "namespace" | "name">[],
): boolean {
  if (!tools) return toolChoiceAliases(tool).some(name => allowedTools.has(name));
  return toolAllowedByChoiceFromIndex(
    snapshotToolIdentity(tool),
    allowedTools,
    buildToolChoiceCatalog(tools).candidatesByName,
  );
}

function toolAllowedByChoiceFromIndex(
  tool: ToolIdentity,
  allowedTools: ReadonlySet<string>,
  candidatesByName: ReadonlyMap<string, readonly ToolIdentity[]>,
): boolean {
  for (const name of [...toolChoiceAliases(tool), tool.name]) {
    if (!allowedTools.has(name)) continue;
    const candidates = candidatesByName.get(name);
    if (candidates?.length === 1 && sameToolIdentity(candidates[0], tool)) return true;
  }
  return false;
}

export function resolveToolChoiceWireName(
  tools: readonly ToolIdentity[] | undefined, name: string, choice?: OcxToolChoice,
): string {
  if (isQualifiedToolChoiceName(choice, name)) return name;
  const candidates = toolChoiceCandidates(tools, name);
  if (candidates.length === 1) {
    const match = candidates[0];
    return namespacedToolName(match.namespace, match.name);
  }
  // Keep unknown/ambiguous names unchanged for callers that only serialize a selector. The
  // catalog-aware predicate rejects them, and parseRequest rejects ambiguous request selectors.
  return name;
}

/** Whether `modelId` is in a per-provider classification list (e.g. `noVisionModels`). */
export function modelInList(list: string[] | undefined, modelId: string): boolean {
  if (!list || list.length === 0) return false;
  if (list.includes(modelId)) return true;
  const colon = modelId.indexOf(":");
  return colon > 0 && list.includes(modelId.slice(0, colon));
}

interface QualifiedToolChoices {
  /** Canonical wire names already resolved from explicit namespace and name coordinates. */
  qualifiedToolNames?: readonly string[];
}

export type OcxToolChoice =
  | "auto"
  | "none"
  | "required"
  | ({ name: string } & QualifiedToolChoices)
  | ({ allowedTools: string[]; mode: "auto" | "required" } & QualifiedToolChoices);

export function isAllowedToolChoice(value: OcxToolChoice | undefined): value is Extract<OcxToolChoice, { allowedTools: string[] }> {
  return typeof value === "object" && value !== null && "allowedTools" in value;
}

export function isQualifiedToolChoiceName(choice: OcxToolChoice | undefined, name: string): boolean {
  return typeof choice === "object" && choice.qualifiedToolNames?.includes(name) === true;
}

export function requiresToolCall(choice: OcxToolChoice | undefined): boolean {
  return choice === "required"
    || (typeof choice === "object" && choice !== null && (
      "name" in choice || ("mode" in choice && choice.mode === "required")
    ));
}

/** Compile the request's tool-choice policy into a reusable advertisement/restoration predicate. */
export function toolChoiceToolPredicate(
  choice: OcxToolChoice | undefined,
  tools?: readonly Pick<OcxTool, "namespace" | "name">[],
): (tool: Pick<OcxTool, "namespace" | "name">) => boolean {
  if (!choice || choice === "auto" || choice === "required") return () => true;
  if (choice === "none") return () => false;
  if (isAllowedToolChoice(choice)) {
    const allowed = new Set(choice.allowedTools);
    const qualified = new Set<string>();
    for (const name of choice.qualifiedToolNames ?? []) {
      if (allowed.delete(name)) qualified.add(name);
    }
    const resolver = createToolChoiceResolver(tools);
    return tool => qualified.has(namespacedToolName(tool.namespace, tool.name)) || resolver.allows(tool, allowed);
  }
  if (isQualifiedToolChoiceName(choice, choice.name)) return tool => namespacedToolName(tool.namespace, tool.name) === choice.name;
  if (!tools) return tool => toolChoiceAliases(tool).includes(choice.name);
  const resolver = createToolChoiceResolver(tools);
  return tool => resolver.selects(tool, choice.name);
}
