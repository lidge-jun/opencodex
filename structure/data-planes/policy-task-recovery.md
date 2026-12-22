# Encrypted Task Recovery Across Policy Candidates

A routing profile keeps the right to recover across its candidates (#10082). The next candidate's request has no
ChatGPT login, so `src/server/responses/policy-fallback.ts` hands the core a function that opens one handle per
request when a task first needs it. The handle is an empty frozen object. Login, admitted tasks and text sit in a
map private to `src/server/responses/agent-task-recovery.ts`, and the fallback releases them when it returns. The handle admits only the
tasks of the original body, bound to account and parent thread, and checks the original request again on each use. The
login's expiry is checked before every send. One recovery runs per handle; its result is shared, and a failure is not
sent again. A cancelled caller leaves the others waiting; the last one to leave, or the end of the request, stops it. A task that history expansion added is outside the handle and stays available to the first candidate only.
Combos cannot be policy candidates. `tests/server/agent-task-recovery-policy.test.ts` pins this.
