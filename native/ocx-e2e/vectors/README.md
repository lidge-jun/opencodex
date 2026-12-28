# Shared answer vectors

The `pool/` and `credential/` files are one question to a pure function of `native/ocx-core-wasm`
and the answer that TypeScript and Rust must both give. The `wasm/` golden array and
`js-semantics/corpus.json` are separate corpora with their own readers and mutation proofs.

The shared-answer tests read every file in `pool/` and `credential/`:

- `tests/lib/ocx-core-shared-vectors.test.ts` for TypeScript
- `native/ocx-core-wasm/tests/shared_vectors.rs` for Rust

| Field | Meaning |
|---|---|
| `v` | Format version, 1 |
| `id` | Dot-separated lowercase name. It starts with the folder name, and the file is `<id>.json` |
| `kernel` | The function that answers. Both tests list the ones they know |
| `origin` | `refs` names the TypeScript source of the answer as `path#function` |
| `now` | The only clock, in UTC. The tests add it to the request as `nowMs`, so the input must not contain that field |
| `random` | Random draws in order. None of these functions draws, so it is empty |
| `input` | The request |
| `expect` | `{ "ok": true, "data": ... }` or `{ "ok": false, "error": { "code": ... } }` |

TypeScript is authoritative: when the two languages disagree, fix the Rust side. Format a file the way
`JSON.stringify(value, null, 2)` does, with a newline at the end. Use made-up credentials only.

The real-Bun JavaScript semantics corpus is generated and checked by
`js-semantics/generate.ts`. It covers S01–S11 and S19. Its tagged answers preserve values ordinary JSON
would lose, and every Rust `unsupported` disposition names an owner, phase and reason.
