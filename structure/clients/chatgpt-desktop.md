# ChatGPT Desktop app-server shim

The experimental macOS integration is owned by `src/chatgpt/` and exposed through
`src/cli/chatgpt-command.ts`. It is default off and requires
`chatgptDesktop.appServerShim === true` for an explicit launch. Its config leaf
accepts optional booleans `appServerShim` and `spendCredits`; malformed reads disable the leaf, while live
writes reject malformed values and unknown fields.

The launcher under the config directory re-enters the current CLI using
`process.execPath` and `selfLaunchArgv()`. Its hidden filter and executable-validation commands stay
out of the public command registry and generated skill surface. Source installs
include the CLI entry argument; compiled builds use only the executable and
internal command arguments.

The launcher uses macOS and a successful filter self-test to select stdout filtering.
Every invocation, including a Desktop respawn and the unfiltered branch, re-enters
`internal codex-exec-target --bundle-root <root> -- <path>` immediately before shell exec. The helper applies
the execution trust contract below to the recorded discovered root, regardless of its name,
and returns the exact target to execute; the shell
does not use `uname` as execution authority. Only stdout
passes through the filter. Stdin, stderr, process identity and the real server's
exit status retain the direct app/server relationship.

When filtering is unavailable or its self-test fails, the launcher runs the validated
target with untouched stdout. An unavailable validator, failed trust check or empty
target exits 126 without executing the recorded binary; a missing bundled binary
exits 127 instead (see below). A filter that passes the self-test and then exits
mid-session closes the server's stdout pipe; the filter's passthrough mode limits this
to an exit/crash case.

The pure gate rewrite changes known plain-quota fields only in eligible JSON-RPC
rate-limit notifications and top-level rate-limit results. Workspace,
unknown reached-type and spend-control restrictions preserve closed gate flags.
Credit-variant reached types stay closed unless `spendCredits` is true.
Both the rate-limit flags and `ordinaryUsageAllowed` open only where the subtree shows
plain-quota evidence: a cleared plain reached type, a cleared credit reached type when
`spendCredits` is true, or a usage window at 100% (`usedPercent` in the
RPC, `used_percent` in the web usage snapshot; every gate field is read in both spellings).
Usage percentages, resets and window durations remain accurate. Unrelated messages
and malformed lines remain byte-identical; changed lines are reserialized.
This is a stdout-projection boundary, not a guarantee that every Desktop composer
uses that transport. The post-closure reports in
[#6196](https://github.com/lidge-jun/opencodex/issues/6196) describe an attached shim
with no eligible rate-limit RPC messages and a still-locked composer on specific
macOS builds. A launcher override or synthetic rewrite test does not establish
original-app acceptance. The separate renderer usage transport is outside this
module's scope; the reported remaining lock stays open without reviving the
closed local-CA intercept design.
A per-line rewrite exception preserves that line. A failure in the framing/rewrite
machinery preserves buffered bytes and switches the rest of the stream to raw
passthrough. Output-write failures propagate; they are not rewrite failures.
A partial line is held as a list of chunks and joined once at its newline, so a long
line split across many pipe reads costs linear copying.
A line longer than `MAX_FILTERED_LINE_BYTES` (8 MiB) is never joined or parsed, whether
it arrives across many chunks or whole in one: its bytes stream through raw, and
filtering resumes after its newline.

The app is discovered and confirmed by bundle identifier through
`darwinDesktopAppAdapter.discover` (`src/codex/desktop-app/darwin.ts`). Launch derives
the bundled app-server binary from that root (`resolveChatgptCodexBinary`) and refuses
when none exists or when `untrustedChatgptBundleReason`
(`src/chatgpt/app-server-shim/bundle-trust.ts`; the signal-aware async twin in
`bundle-trust-async.ts` serves the exec boundary) reports the bundle or binary as owned
by another user, group/other-writable, unsigned, or signed by a team other than
OpenAI's. It writes the mode-0755 executable through an exclusive temp file and a
rename (never through a symbolic link), quits the bundle by id, waits for this user's
instance to exit, then opens the same bundle path with the launcher in CODEX_CLI_PATH.
The launcher itself exits 127 with a stderr hint when the recorded binary is gone.
The discovered root is a quoted literal in the launcher itself, with no metadata sidecar.
Before publication, the writer checks its parent/ancestor replacement permissions and the
new file's ownership, type and permissions using the shared POSIX filesystem policy.
An unsafe path refuses publication. The strict helper mode refuses a missing or empty root,
failed canonicalization or a target outside the recorded root's canonical `Contents/`.
It always verifies that root and binary, even if the bundle is renamed or its identifier changes.
Same-user processes, the installed CLI/runtime and the launcher code remain trusted; these
checks do not attest extended ACLs or make verification and exec an atomic operation.
Restore uses the same trust policy for the bundle and its main app executable before
quit or open. Both relaunch paths check ancestor ownership and POSIX replacement permissions
through the filesystem root. Ancestors must be owned by this user or root; group/other write
is accepted only for trusted sticky ancestors or root-owned, non-world-writable containers
whose group matches the local directory service's admin group. An unreadable admin-group lookup
does not grant that exception. These checks do not attest ACL or mount-policy restrictions.
Both drivers share filesystem/signature policy and dependency types from
`src/chatgpt/app-server-shim/bundle-trust-policy.ts`, which imports neither driver and starts no subprocess.
The selected executable must be strictly inside the bundle's `Contents/`; both the ChatGPT CLI
layout and Codex.app's `Contents/Resources/codex-aarch64-apple-darwin` layout use this policy.

Restore does not require the experimental flag or a bundled
app-server binary. It relaunches without that override and removes the launcher only after open succeeds; when no
`com.openai.codex` bundle is found it removes the launcher, relaunches nothing and
exits 1. Status reports
the experimental flag, launcher presence, and the verified bundle process's override
without printing its environment. Discovery exceptions and failed process inspection
are unknown rather than evidence of an absent app. Launch preflights process inspection
before writing the launcher; both operations refuse to open when exit cannot be confirmed.
Restore keeps the launcher on those failures. A later probe may fail after launch has
atomically updated it; this is not a transaction spanning the launcher and app restart.
Other platforms reject all three operations.

The launcher and its executable paths are local code-execution inputs. This
integration installs no network listener, CA, PAC or background watcher, and
starts no proxy timer. Explicit launches are its only activation point.

Tests cover rewriting, byte framing, passthrough degradation, source/compiled
launcher text, stub launcher execution, hidden preflight, and strict config writes
in tests/clients/desktop-*.test.ts. Pipe-crash behavior is mock evidence only;
no bundled-app respawn guarantee is asserted.

## Codex app execution trust

`src/codex/mac-app-bundle.ts` classifies lexical and canonical ancestors named
`Codex.app` or `ChatGPT.app` at any location, including relocated bundles and executable aliases.
The name only routes to verification. `src/codex/exec-boundary.ts` requires a canonical bundle/binary
pair with the binary strictly inside that bundle's `Contents/`, then applies the same synchronous
or asynchronous OpenAI signature and POSIX filesystem policy before returning an invocation.
Canonicalization or verification failure refuses execution. This covers environment/configured
commands and catalog, prompt, login, refresh and remote-workspace consumers. The
`src/cli/codex-launcher.ts` handoff validates the selected shim backing on routed,
passthrough and help/version fast paths, preserving the validated invocation's argv,
environment and Windows interpreter options. This CLI handoff additionally verifies every
enclosing `.app` at the lexical or canonical executable location, independent of its name or mutable
bundle identifier. A lexical app member must remain inside that root's canonical `Contents/`,
including through executable, directory or whole-bundle aliases. Nested apps use the outer canonical
bundle root so its signature is checked too; failed canonicalization refuses. Generated app-server launchers use the
hidden validator in `src/cli/internal-command.ts` on each execution; this command skips
root shim auto-repair, its stdout is a single path, and newline-bearing input or
canonical output is refused. Ordinary non-bundle CLI paths retain their existing policy;
third-party app paths retain their policy outside the stricter CLI handoff. Conventional automatic discovery remains
limited to the two ChatGPT installation roots. Regression coverage is in
`tests/codex-integration/exec-known-app-bundles.test.ts`,
`tests/codex-integration/exec-launcher-boundary.test.ts`,
`tests/codex-integration/exec-cli-renamed-app-bundle.test.ts`,
`tests/codex-integration/exec-cli-bundle-containment.test.ts`,
`tests/codex-integration/exec-renamed-app-bundle.test.ts` and
`tests/clients/desktop-app-server-exec-boundary.test.ts`. Portable injected-verifier and
shell tests do not establish native macOS signature or real Desktop respawn acceptance.

## Experimental Skydive engine

On Windows, macOS and Linux, `ocx chatgpt skydive` in `src/cli/chatgpt-command.ts` dispatches before
app discovery. `src/chatgpt/skydive.ts` runs an explicit foreground loopback HTTPS listener.
It authenticates a dedicated bearer, rejects browser origins, restricts model choice to the operator's
selector and discovers the current OpenCodex proxy using the runtime liveness checks.
The listener uses the live relay's bounded reader to cancel offers above 10 MiB and return
HTTP 413 even without a declared length. This avoids buffering an entire oversized upload.
It passes accepted offer bodies to `native/skydive/engine.py` over a private Unix socket on
macOS and Linux. On Windows it uses anonymous stdin/stdout pipes. EOF on stdin ends the worker.
The worker receives no signaling headers or TLS keys. Parent shutdown stops the worker.
Neither catalog synchronization nor the app-server shim configures the Skydive app.

The worker admits one WebRTC session, receives video and typed input and disables audio.
A newer input cancels the pending request. Session closure releases the latest frame and peer.
The worker checks the original proxy PID and port before each request. The separate file and
screen client uses the same request converter. Both send one JPEG and prompt through Responses.
The default output is a short label. Pointer commands require explicit control mode.
Only the macOS desktop client posts local pointer events after terminal confirmation and a target check.
The engine emits protocol events to its peer and never injects local input.
The CLI and simulated WebRTC tests cover the proposed protocol subset. Retail Skydive
interoperability remains unverified.

> Decision record: [ADR-9667](../decisions/ADR-9667-skydive-engine.md)

### Model selection across requests

> Decision record: [ADR-9713](../decisions/ADR-9713-skydive-selection.md)

`src/chatgpt/skydive-model.ts` projects public IDs with declared image support
from the running proxy's OpenAI model list. An explicit set atomically replaces
only the Skydive preference under the selected OpenCodex home. On Windows
`src/chatgpt/skydive-windows.ts` reads the descriptor and bytes through one
read-only file handle that permits atomic replacement. The Windows set command
verifies the hardened temporary file before publishing it. For a Windows listener
the parent checks the owner and protected DACL asynchronously, cancelling a
superseded lookup. The Windows worker pins a followed destination before
acknowledging the submission. On macOS and Linux, valid text can be acknowledged
before a missing selection reports `model_unavailable`. No platform sends a
frame without a destination. Pinned listeners ignore preference writes.
The peer never chooses the route. `src/chatgpt/skydive-ask.ts` invokes
`native/skydive/desktop.py` with the verified proxy identity and one image
source, with no control mode. It accepts a file on all three platforms. Explicit `--screen`
captures the primary display once on Windows (Pillow `ImageGrab`) or macOS.
Its explicit model override lasts one request.
The CLI tests and `native/skydive/test_engine.py` exercise both routing modes.

### One-shot answers for agents

> Decision record: [ADR-9971](../decisions/ADR-9971-skydive-agent-tool.md)

`requestAnswer` in `src/chatgpt/skydive-ask.ts` is the only one-shot path. `ask` and
`src/chatgpt/skydive-mcp.ts` share it. The worker writes `sending` immediately before the
Responses request. A confirmed failure before that line is `not_sent`. After `sending`,
only an answer or `unconfirmed` is valid. Contradictory, malformed or lost reports also yield
`unconfirmed`. The host drains the report and waits for exit before releasing the slot. Neither
caller resends. A one-shot answer keeps its text up to 8192 characters and marks a longer one
as shortened. The 240 character label limit applies only to WebRTC peers. The provider has
45 seconds for an agent, 120 for `ask` and 35 for a WebRTC request.

`ocx chatgpt skydive mcp` is a foreground stdio host with the single tool `skydive_ask`. The operator
registers it and names each allowed folder with `--root`. It opens no listener and ends with
its client. The host runs outside the agent's command sandbox and holds these limits:

- The registration fixes a trusted working folder. Bun reads its settings and environment files
  from that folder before any OpenCodex code runs, so the host cannot check this itself.
- The agent supplies an absolute image path and a question. The model is always the saved
  Skydive selection. There is no screen capture, pointer, model or worker argument.
- `src/chatgpt/skydive-files.ts` checks lexical containment before file access and verifies
  the registered directory identity on open. The most specific matching root wins regardless of
  registration order. A refusal never falls back to an ancestor. It opens each component
  relative to a held handle with `openat` on POSIX or the Windows file walker in
  `src/codex/windows-installation-files.ts`. Links, junctions, multiple hard links and files
  over 20 MiB are refused. The MCP host pipes a bounded JSON question line and image bytes to
  the worker. The worker command line contains neither the question nor the image path.
- The worker decodes raster formats only, composites transparency onto white and sends
  re-encoded pixels without file metadata.
- The tool is annotated as not read-only and open-world. The client's approval policy decides
  each call. A client that runs without approvals leaves the roots as the only limit.
- One request runs at a time. The result carries the file's modification time, and the server
  instructions forbid acting on an answer without a new capture.
