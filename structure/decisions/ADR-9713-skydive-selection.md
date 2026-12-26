# ADR-9713 — Skydive model selection across requests

Contract owner [ChatGPT Desktop](../clients/chatgpt-desktop.md#model-selection-across-requests)

[Decision Log]

- Purpose — let an operator switch vision providers without dropping a WebRTC connection.
- Constraint — the worker previously received one model at launch. Some clients lack external engine settings.
- Alternatives — restart for every change, accept a model from the peer, or follow a local preference.
- Choice — expose the public image model IDs, reuse the atomic config writer, and snapshot a per-home selection for each new prompt only when explicitly following. Keep fixed models and offer a separate one-image path through the existing Python client.
- Rationale — a local choice keeps destination control with the person sending frames, preserves in-flight work and avoids changing unrelated chats.
- Impact — every following listener in the same home observes changes. Catalog eligibility does not prove provider access. The worker still requires a separate virtual environment and a compatible peer for WebRTC.
