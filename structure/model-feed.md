# Model Feed

`src/model-feed/` is a pure parser for the `ocx.model-feed/1` payload. It accepts at most 1 MiB of
strict UTF-8 and refuses malformed roots, schema metadata, or known list containers before it
validates rows. It performs no network, filesystem, signature, settings, timer, or caller work.

The parser validates `models` and `prices` independently. Unknown top-level fields and lists are
counted and ignored; unknown row fields, request rules, invalid values, and conflicts drop only the
affected rows. `offers` therefore follows the unknown-list path until its later implementation.
Successful output owns frozen copies of every accepted value. Model indexes include IDs and aliases
under `vendor:id`; price indexes use `vendor:id:effectiveFrom`. Ignored counters expose only reason
codes and counts through a read-only `Map`.

Model-feed vendors reuse the original-vendor list exported by
`src/providers/model-capability-inference.ts`. This list is independent of the broader price-source
vendor list in `src/usage/price-catalog.ts`.
