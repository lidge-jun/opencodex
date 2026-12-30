import { repairFreeformToolInput } from "../responses/apply-patch-envelope";
import { compileCodeModeHelperInput, resolveCodeModeHelperName } from "../responses/code-mode-helper-compat";

export interface ToolCatalog {
  toolNsMap?: Map<string, { namespace: string; name: string; freeform?: true }>;
  freeformToolNames?: Set<string>;
  toolSearchToolNames?: Set<string>;
}

export function toolKind(name: string, catalog: ToolCatalog) {
  const mapped = catalog.toolNsMap?.get(name);
  const realName = mapped?.name ?? name;
  const toolSearch = catalog.toolSearchToolNames?.has(realName) ?? false;
  const freeform = !toolSearch && (mapped ? mapped.freeform === true : (catalog.freeformToolNames?.has(realName) ?? false));
  return { realName, ns: mapped?.namespace, toolSearch, freeform };
}

export function isUndeclaredTool(name: string, options: {
  enforceDeclaredToolNames?: boolean;
  declaredToolNames?: ReadonlySet<string>;
}) {
  return (options.enforceDeclaredToolNames === true || options.declaredToolNames != null)
    && options.enforceDeclaredToolNames !== false
    && !options.declaredToolNames?.has(name);
}

export function freeformInput(
  declaredToolNames: ReadonlySet<string> | undefined,
  args: string,
  toolName: string,
  namespace?: string,
  codeModeHelperName?: string,
): string {
  const helper = resolveCodeModeHelperName(codeModeHelperName, toolName, args, namespace, declaredToolNames);
  return helper
    ? compileCodeModeHelperInput(args, helper, codeModeHelperName ?? toolName)
    : repairFreeformToolInput(args, toolName, namespace);
}

export function parseArgsObj(args: string): Record<string, unknown> {
  try {
    const value = JSON.parse(args);
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}
