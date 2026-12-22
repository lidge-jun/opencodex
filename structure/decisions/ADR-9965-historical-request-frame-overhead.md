# ADR-9965: decision recorded under "Decoded checkpoint continuation"

- Contract owner: [transports/responses.md](../transports/responses.md#decoded-checkpoint-continuation)
- Purpose: stop the historical frame from repeating its full guidance on every retained request.
  #7138 accepted that framing "adds prompt tokens per retained request"; Codex retains user messages
  under a large budget, so that cost grows with the thread. In one long-running chat 402 retained
  requests carried about 191,000 characters of frame text beside about 205,000 characters of their
  own text, on every request after the checkpoint.
- Prior constraint: #6764 is a routed model repeating a completed retained request instead of the
  active task. The #7105 review rejected deleting retained requests and asked that each one stay
  verbatim and be labeled as historical source context, with the checkpoint deciding what is
  complete. #7138 did that with a 120-character start marker and a 354-character end marker around
  every request; #9235 applied the same frame to standalone external task inputs. A passthrough body
  can be framed twice (a task-only pass before orphan repair, then the full pass), and a remote
  `compaction_trigger` summary must stay the same projection as the ordinary request it extends
  (ADR-9174).
- Alternatives: frame a run of retained requests once, which leaves the requests inside the run
  unlabeled and is the shape #6764 failed on, most visibly for adapters that send each request as
  its own message; move the guidance into `CHECKPOINT_CONTINUATION_NOTE`, which changes the exact
  ADR-7003 text and leaves remote summaries without it on routes that add no note; drop the short
  end label as well, which saves a little more but marks the end of a request only by the message
  boundary; or delete retained requests or add a setting, which #7105 already rejected.
- Choice: every framed item keeps its own label, `[Historical request, not a new request.]` before
  it and `[End historical request.]` after it. Only the last framed item before the checkpoint
  carries the existing `HISTORICAL_REQUEST_START` and `HISTORICAL_REQUEST_END` text, unchanged, so
  the guidance still sits directly before the checkpoint it refers to. "Last" is the last retained
  user request or standalone task input before the checkpoint, whichever kind it is, and is computed
  the same way in every pass. Content that already carries either form is left as is.
- Consequences: for 400 retained requests the added frame text is about 14% of what it was (26,409
  characters instead of 189,600 as content blocks, 27,209 instead of 190,400 as strings). A thread
  with one retained request projects exactly as before. A thread with two or more projects
  differently once, so its next request rewrites the provider prompt cache from the first retained
  request on. Input that already carries the full form on every item, such as history kept by a
  stateful upstream, stays valid and is not rewritten; if the last item is already framed in the
  short form, no item is upgraded to the full form and the continuation note remains the only copy
  of the guidance. Canonical history, replay-prefix lengths, the note text and its placement, native
  OpenAI passthrough and client-side summarizer turns are unchanged.
- Evidence boundary: offline tests bound the added text for 400 requests in both content shapes,
  pin which item carries the full guidance in the parser context and in both passthrough passes,
  cover full-form, short-form and mixed input, and keep the remote-summary prefix equal to the
  ordinary request. They do not establish live model behavior.
