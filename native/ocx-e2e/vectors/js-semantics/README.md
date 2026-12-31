# Real-Bun JavaScript semantics corpus

`generate.ts` is the sole answer generator. Run it with the repository-pinned test-runner Bun.

```bash
bun native/ocx-e2e/vectors/js-semantics/generate.ts --write
bun native/ocx-e2e/vectors/js-semantics/generate.ts --check
```

The committed `corpus.json` records outputs from actual Bun execution for S01–S11 and S19. The
policy is pinned to `package.json:testRunnerBun`, uses `TZ=UTC` for process-sensitive operations,
and uses `en-US-u-ca-gregory-nu-latn` with numeric fields for locale-sensitive date cases. The
runner restores any process environment it changes. Generated answers use tagged values so
`undefined`, `null`, `NaN`, infinities, negative zero, lone UTF-16 code units, ordered bytes,
and raw JSON text survive JSON storage.

Each case has a Rust disposition. `supported` cases are checked by an explicit Rust answer and
`unsupported` cases must name an owner, phase, and reason. Unsupported is visible coverage debt,
not a passing parity result. The PH-14 `ocx-wire` owner covers S05/S06 key-order, duplicate-key,
and lone-surrogate policy. Other gaps identify the core or protocol owner and the missing boundary.

The corpus is an oracle. Its generator and readers are independent of `src/` and native engine
implementation modules. Rust checks the SHA-256 of every encoded Bun answer, including unsupported
cases, so changing any one answer causes the Rust reader to fail. Bun reruns every operation and
performs the same expected-leaf mutation proof.
