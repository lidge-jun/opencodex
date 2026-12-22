# Model Feed

`src/model-feed/` is a pure parser for the `ocx.model-feed/1` payload. It accepts at most 1 MiB of
strict UTF-8 and requires compact JSON identical to `JSON.stringify` of the parsed value. A BOM,
duplicate keys, whitespace differences and literal negative zero are refused as noncanonical. It
refuses malformed roots, schema metadata, or known list containers before validating rows. It performs
no network, filesystem, signature, settings, timer, or caller work, and its runtime import graph must
not reach `src/providers/registry.ts` or `src/generated/`.

The parser validates `models` and `prices` independently. Unknown top-level fields and lists are
counted and ignored, even if an unknown list exceeds 2,000 entries; unknown row fields, request
rules, invalid values, and conflicts drop only the affected rows. `offers` therefore follows the
unknown-list path until its later implementation. A price requires all four rates and cannot have
both input and output zero. A known default reasoning effort may appear without a list; when a list
is present it must contain the default.

Successful output owns frozen copies of every accepted value. `findModel(vendor, id)` resolves model
IDs and aliases; `pricesFor(vendor, id)` returns a frozen list ordered by effective date. Comparisons
fold case and treat dots and hyphens as equal, without removing prefixes or suffixes. An alias matching
its own row is redundant, while claims shared by different rows conflict. Index maps stay private.
Ignored counters are a frozen null-prototype object containing only fixed reason codes and counts.

The original-vendor list lives in `src/model-feed/vendors.ts` and is shared by
`src/providers/model-capability-inference.ts`. This list is independent of the broader price-source
vendor list in `src/usage/price-catalog.ts`.
