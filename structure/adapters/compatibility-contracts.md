# Compatibility Contracts

## Purpose

`src/compatibility/manifest.ts` defines the versioned compatibility-disposition vocabulary
(`passthrough`, `translated`, `degraded`, `unsupported`) and manifest schema shared by protocol
feature dispositions (`src/protocols/features.ts`). Compatibility claims stay narrow to one exact
provider, normalized upstream base URL, adapter, authentication mode, inbound protocol, upstream
protocol, and model set rather than assuming every model on an adapter behaves identically.

## Files

| Path | Responsibility |
| --- | --- |
| `src/compatibility/manifest.ts` | Versioned schema, wire classifications, and fail-closed validation. |

## Dispositions

| Disposition | Meaning |
| --- | --- |
| `passthrough` | The relevant semantic value reaches the upstream representation unchanged. |
| `translated` | OpenCodex deliberately represents the feature differently while preserving its purpose. |
| `degraded` | OpenCodex keeps useful information but cannot preserve the complete original semantics. |
| `unsupported` | The feature is removed or rejected for the exact declared subject. |

`translated`, `degraded`, and `unsupported` claims require a concrete limitation.

## Runtime boundary

`src/compatibility/manifest.ts` is passive vocabulary and validation logic. The Responses request
path, router, and server startup do not activate Compatibility Lab or alter dispatch behavior from
compatibility manifest definitions.

## Canonical forward continuation extensions

The canonical ChatGPT Codex forward boundary removes client-only
`prompt_cache_breakpoint` properties from `input` recursively. The traversal is bounded by depth
and node count; exceeding either bound leaves the marker-bearing input unchanged instead of
publishing a partially transformed continuation. When the request explicitly sets `store: false`,
top-level `item_reference` input rows are omitted because the destination cannot resolve state that
it did not persist. Function and tool-result `call_id` pairs and `reasoning.effort` remain intact.

This is destination-scoped compatibility behavior. Key-auth public Responses providers and custom
forward gateways keep both extensions unchanged because their contracts may accept or interpret
them independently.

> Decision record: [ADR-0094](../decisions/ADR-0094-canonical-forward-continuation-extensions.md)

> Decision record: [ADR-0095](../decisions/ADR-0095-canonical-forward-continuation-extensions.md)

## Routed code-mode patch completion

Native Responses custom exec and function helper aliases apply the same complete-envelope
resolver at input.done, output_item.done and terminal snapshots. Potential raw/wrapped patch
previews are withheld before compilation; ordinary native custom payloads retain their raw
grammar. A string merely containing patch markers remains executable caller input and is
never rewritten. Completion and disposal release retained preview buffers.

## Native ordinary function completion

The native Responses lane captures ordinary function schemas from the current caller-owned
catalog before provider lowering; historical replay catalogs cannot add repair authority.
Completion events, JSON responses and stored continuation output share schema-aware argument
repair. Preview deltas retain the existing bridge contract; authoritative completed arguments
carry representation fixes. Custom tool wrappers and native forward traffic are excluded.

Namespace restoration and the undeclared-name guard share one dotted-alias collision inventory,
including bare declarations inside the reserved functions group. Canonical authorization happens
before dotted aliases are added. A conflicting explicit namespace is never overwritten. Namespace
restoration retains the existing lowered-kind handling because custom tools are lowered to
functions before the adapter constructs its alias map; ordinary argument repair independently
checks the original declaration kind.

## Undeclared-tool refusal is an inbound-protocol claim

Whether a routed provider's call to an undeclared tool is refused depends on the inbound protocol,
not on the adapter or the upstream protocol. The `responses` inbound protocol refuses it and ends
the turn, which is the #1700 contract. The `chat` and `anthropic` inbound protocols relay it,
because those specs place validation and execution with the client's own tool runner.

A manifest claiming a disposition for tool-call delivery therefore names its inbound protocol. The
same provider, base URL, adapter, and authentication mode produce `passthrough` on `chat` and
`anthropic` and `unsupported` on `responses` for the identical undeclared call, which is exactly
the inference the narrow-subject rule above exists to prevent.

Tool-name normalization is not scoped this way and runs on every inbound protocol, so a
provider-invented `default.` namespace resolves back to the declared tool regardless of subject.
The contract is stated in full in [Responses Transport](../transports/responses.md).
