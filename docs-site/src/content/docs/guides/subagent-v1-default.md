---
title: Why v1 is the default sub-agent surface
description: What the v2 encrypted-task limitation breaks, why OpenCodex now ships v1, and what to do if you still want v2.
---

OpenCodex installs with the sub-agent surface set to **v1**. The Dashboard, Models and Subagents
pages all ask you to confirm before moving to **base** or **v2**, and this page is what that
confirmation links to. The CLI does not prompt.

The reason is narrow and specific: on the unchanged encrypted v2 path, a task handed from a ChatGPT-native model to a routed
model cannot be read by the routed model. That is the single most common way people delegate —
a GPT parent spawning a Grok, Claude or GLM child. An unreadable encrypted task fails at that boundary. The experimental opt-in below changes how new task messages are produced; it does not decrypt existing ones.

Explicit exceptions are `keepNativeChatGptOnV1`, which keeps native ChatGPT entries on v1 while routed entries use v2; an authorized destination that can process the encrypted task with `allowEncryptedV2AgentTasks: true`; or experimental `agentTaskRecovery`, described below.

## Optional V2 with plaintext task messages

**V2 · plaintext tasks** (`v2-plaintext`) selects V2 for new chats while leaving the global V2 override off. It preserves V2 task names, hierarchy, follow-up messages, cancellation and concurrency, and reuses the experimental plaintext compiler for eligible canonical ChatGPT Responses requests. Existing chats retain their recorded selection. This is an additional explicit option; installing an update does not select it for you.

Catalog pins apply to new sessions. The compiler follows the current setting on every eligible canonical ChatGPT request, including subsequent requests from existing V2 sessions. Keeping a session's recorded V2 selection does not exempt its later requests from compilation.

In `v2-plaintext` mode, local response-ID continuations require the same admitted opencodex API-key identity and the request's own `thread-id`. A parent thread ID does not grant access to a child's retained task. Without either identity, after a proxy restart, or for older unbound cache entries, resend the full conversation without `previous_response_id`. State retained in this mode remains bound after switching modes. Default `v1` keeps the existing parent-thread-scoped continuation behavior for unbound state, including loopback callers. Opting out still leaves independently retained copies on disk.

The dashboard requires acknowledgment that task text can remain in Codex history, selected-provider requests and local response/debug state, including on-disk continuation snapshots or spills. HTTPS and authentication remain enabled. No recovery model call is added. Existing ciphertext is not decrypted and stored history is not rewritten. Disabling the compiler does not delete retained copies. Unsupported backend/client behavior can still fail. The ordinary v1 and mixed native-v1/routed-v2 modes remain available.

```bash
ocx v2 mode v2-plaintext --live --acknowledge-plaintext-agent-messages
```

Read `ocx v2 status --live --json` afterward for the live target. For the local target, omit `--live` from both commands and read `ocx v2 status --json`; configured state and catalog convergence are distinct from a successful real delegation. To leave this mode, explicitly choose another mode. Independently set `plaintextV2AgentMessages` values are preserved.

## What you see when it happens

The spawn is rejected rather than silently producing an empty child task:

```json
{
  "error": {
    "code": "unreadable_encrypted_agent_task",
    "message": "Routed V2 worker task is encrypted for the native ChatGPT backend and cannot be read by the selected provider. Use plaintext V2 agent-message delivery, select a native ChatGPT model, or run 'ocx v2 model-mode <model> v1' for the parent model that spawned this task, then start a new thread (if the old surface persists, run 'ocx sync' and restart the Codex App)."
  }
}
```

To recover, pin the parent model that spawned the task with `ocx v2 model-mode <model> v1` and start a new thread, because an existing thread keeps its encrypted agent messages. If a long-running Codex App still uses the old surface, run `ocx sync` and restart the app. This changes the local target. For a separate live runtime, run `ocx v2 model-mode <model> v1 --live`, then confirm with `ocx v2 status --live --json`. In base mode the pin is refused while Codex's global `multi_agent_v2` override is on, so run `ocx v2 off` first (`ocx v2 off --live` for a live runtime). Under an explicit `ocx v2 mode`, the pin turns that override off itself, and unpinned models keep the surface their mode selects.

HTTP 400, and the ciphertext is never echoed back. Failing closed is deliberate: forwarding an
unreadable payload would give the child an empty instruction and a confidently wrong answer.

## Why it happens

![Two lanes compare the same delegation. On v1 a ChatGPT parent sends a plaintext task through OpenCodex, it crosses the provider boundary, and the routed child reads it. On v2 the parent sends encrypted_content minted by the ChatGPT backend; OpenCodex cannot decrypt it, so the task stops at the provider boundary and the request fails with unreadable_encrypted_agent_task.](../../../assets/subagent-v2-encrypted-task.svg)

On v1 the parent emits the child's task as plain text. OpenCodex reads it, routes it, and the
routed child receives something it can act on.

On v2 the parent emits the task as `encrypted_content`, minted by the ChatGPT backend. The key
stays in that backend. OpenCodex never had it, so there is nothing for a proxy to decrypt and
nothing to rewrite — the value really is ciphertext, not plaintext behind a flag. That is why
this is structural rather than a misconfiguration: no proxy-side setting enables local decryption.

Experimental `agentTaskRecovery` can instead ask the ChatGPT backend to recover eligible tasks; it does not decrypt their ciphertext locally. Its authorization, eligibility and failure limits described above still apply.

The following comparison describes the encrypted v2 path without plaintext compilation:

| Topology | v1 | v2 |
| --- | --- | --- |
| ChatGPT parent to routed child | works | **fails by default**; exceptions: `keepNativeChatGptOnV1` keeps the native parent on v1, an authorized destination uses `allowEncryptedV2AgentTasks: true`, or experimental `agentTaskRecovery` recovers the task |
| Routed parent to routed child | works | depends on whether the child can read the task |
| ChatGPT parent to ChatGPT child | works | works — the backend can decrypt what it minted |

The backend can always read its own ciphertext. Only the boundary crossing breaks.

## Is it fixed upstream?

Not yet, and not for the half that matters. Upstream merged
[openai/codex#35845](https://github.com/openai/codex/pull/35845), which added support for
plaintext collaboration messages — but that is the *receiving* side. It handles plaintext that
was already produced; it does not make an OpenAI parent produce it.

The sending side is still open:
[#36376](https://github.com/openai/codex/issues/36376), reproduced across CLI 0.146 to 0.151 on
Windows, macOS and Linux, and [#37197](https://github.com/openai/codex/issues/37197), which
states the missing piece directly — a sending-side delivery policy. Neither has a maintainer
commitment or an ETA.

OpenCodex recorded the consequence as [#92](https://github.com/lidge-jun/opencodex/issues/92),
closed as not planned: nothing in this repository can fix it, so the issue is a pointer to the
upstream work rather than a task waiting on a maintainer here.

## What the modes do now

| Mode | Surface | When to choose it |
| --- | --- | --- |
| **v1** (default) | Every model advertises the classic namespaced spawn tools. A spawn can name another model directly. | Anyone who delegates across providers. This is the shipped default. |
| **base** | Upstream model pins: Sol and Terra use v2, Luna uses v1, unpinned models follow Codex's own flag. | You want Codex's intended per-model surface and you only delegate within one provider. |
| **v2** | Every model advertises the flat concurrent tools. | You want the newer concurrent session model and your parent and child are on the same side of the boundary. |
| **v2-plaintext** | V2 for new sessions, with the global override off and plaintext compilation for eligible requests. | You accept the retention of plaintext task messages and want the experimental path. |

base is listed second rather than first because its pins put Sol and Terra — the two models most
people delegate *from* — on v2. base is not a middle setting for this problem; for a
ChatGPT-to-routed spawn it behaves like v2.

## If you already chose base or v2

Nothing was changed for you. Upgrading to a release that ships this default does not rewrite an
existing setting; the dashboard raises the notice once and waits for an answer.

- **Continue** keeps the mode you are on and stops asking.
- **Switch to v1** applies v1 and stops asking.

Either answer is recorded, and the notice does not come back. Dismissing it without answering
leaves it for the next time you open the dashboard.

Catalog pin changes apply to **new** Codex sessions; the plaintext compiler follows the current setting for eligible requests, including later requests from existing V2 sessions. Start a new session after choosing; if a long-running
App host still shows the old surface, run `ocx sync` and restart that surface.

## If you want v2 anyway

Four routes, in the order most people should try them:

1. **Keep ChatGPT on v1.** Inside v2, the `keepNativeChatGptOnV1` switch leaves Sol and Terra on
   the v1 surface so they can still spawn Grok or Claude, while routed parents get v2. This is the
   closest thing to having both.
2. **Check the parent route.** A third-party Responses provider can send an encrypted task that the child cannot read. Set that parent to v1 with `ocx v2 model-mode <model> v1`.
3. **Trust a direct key-auth Responses relay.** A provider you explicitly mark with
   `allowEncryptedV2AgentTasks: true` receives the opaque payload instead of the 400. Only do this
   for a destination you know can consume it.
4. **Enable `agentTaskRecovery`.** Experimental and off by default. It recovers unreadable encrypted
   `NEW_TASK`, `MESSAGE`, `FOLLOWUP_TASK`, and `FINAL_ANSWER` items through the ChatGPT backend, at
   the cost of quota, latency and a dependency on undocumented behavior; combo recovery remains
   limited to spawned-child turns, and split-token fragments stay unsupported.

None of this has to be all or nothing. `ocx v2 model-mode <model> <v1|v2|v2-plaintext>` gives one
model its own surface while the rest follow the mode. You can stay on v1 and put a single routed
parent on v2, or run v2 and move one parent whose child tasks arrive encrypted back to v1. That
includes a GPT model served by a third-party Responses relay: its tasks are encrypted like a
ChatGPT parent's, and the plaintext compiler does not reach that route.

See [Sub-agent Surface](/guides/sub-agent-surface/) for the full mechanics of each, and
[Agent configuration](/reference/configuration/agents/) for the settings themselves.

## When this page goes away

When an upstream release makes a ChatGPT-native parent emit a routed child's task as plaintext,
the reason for the default disappears with it. At that point the default moves back to base, the
confirmation stops appearing, and this page becomes history rather than advice.

## Changing the mode

Dashboard, Models and Subagents all carry the same v1/base/v2 switch, and all three ask before
base or v2. From the CLI:

```bash
ocx v2 status
ocx v2 mode v1
```

The CLI does not prompt. It is the same setting, so choose it knowing what this page describes.

## Concurrent child limit

In **Models → Model settings**, the subagent limit control sets the maximum number of concurrent
child agents, excluding the primary agent. It remains available in v1, base and v2, including
hybrid mode with the global v2 flag disabled. Choose the surface mode separately from this limit.

Raising the cap permits more children; it does not create them automatically or guarantee faster
execution. Start a new Codex session after changing the limit. If a long-running App host still
uses the previous limit, restart that host.
