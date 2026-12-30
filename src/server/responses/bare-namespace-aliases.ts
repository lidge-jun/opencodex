import type { RoutedNamespaceToolAliases } from "../../responses/namespace-tool-compat";

type ToolIdentity = { namespace: string; name: string; freeform?: boolean };

export function authorizedBareNamespaceToolAliases(toolNsMap: Iterable<[string, ToolIdentity]>): RoutedNamespaceToolAliases {
  return new Map(
    [...toolNsMap].flatMap(([alias, identity]) =>
      alias === identity.name
        ? [[alias, { namespace: identity.namespace, name: identity.name, kind: identity.freeform ? "custom" as const : "function" as const }] as const]
        : []
    ),
  );
}
