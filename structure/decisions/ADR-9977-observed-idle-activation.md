# ADR-9977: decision recorded under "Public provider contract"

An opted-in pool account can show zero usage and a full interval remaining on
each observation. Waiting for a previously saved clock can delay the first use
even though the account is available. A rounded zero alone cannot establish
this condition. Two recent observations from the current credential must show
a moving reset. The worker reuses existing observations and checks policy again
after preparing the token.

An early start can consume quota. A retry after an unknown outcome could spend
it twice, so the worker reserves the interval before transport. A separate
claim in the existing mutation database survives saves by older readers that
drop the JSON hold. A failed claim can be rolled back before dispatch when the
owner and reservation still match. A due sibling may proceed after its own
policy check. An early-only attempt has no fallback model.

A known refusal restores the original deadline for the same quota history.
A lost response, a crash at dispatch or an explicit login that starts a new
history can delay activation until the next boundary. Releasing a hold based
only on a matching slot or email would let an old result change a new login.
The worker accepts that delay to avoid an extra request. Ordinary token
refreshes preserve history and do not carry this penalty.
