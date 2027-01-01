---
title: Image Bridge
description: Route image_generation hosted-tool calls to xAI Grok Imagine when using a non-OpenAI provider.
---

## Optional image tools for MCP clients

These tools use the image endpoint independently of the hosted tool bridge.
The proxy must listen on the port explicitly set in a valid config file.

Start the local proxy and configure its image route first. In a stdio MCP
client, replace `IMAGE_MODEL_ID` with an ID supported by that route.

```json
{
  "mcpServers": {
    "ocx-media": {
      "command": "ocx",
      "args": ["media", "mcp", "--model", "IMAGE_MODEL_ID"]
    }
  }
}
```

Repeat `--model` to allow more IDs. `list_media_models` reports this list
without checking availability or prices. `generate_image` takes a prompt,
an allowed model and an optional size, and returns one inline image.
The local proxy must belong to the current OpenCodex home, and image generation is
refused before dispatch if the active image bridge or fallback route would
substitute a different model than requested.
The chat model stays unchanged. Remote hubs and proxies requiring a separate
client key are unsupported.

### Transcription

Allow a transcription model to let an agent turn local recordings into text on its own:

```json
"args": ["media", "mcp", "--model", "gemini-transcribe-1"]
```

This adds `transcribe_audio`, which takes the absolute path of an audio file of up to
25 MB, and optionally a language and keywords. The agent does not have to name a model:
the first allowed transcription model is the default. `generate_image` is offered only
when an image model is allowed too. The models are those of
[File transcription](/reference/proxy-formats/#file-transcription).

That endpoint always asks for an OpenCodex API key. The tool uses the first active key in
your local configuration; create one with `ocx access key create`. A file that does not
start like one of these audio formats is refused and not sent. Only the format marks at the
start are checked, so a video in an MP4 or WebM container passes as audio.

### Charges

The proxy controls routing and billing. Require tool approval in your client
if you want to confirm each charge. Each tool call sends one POST and waits up to
180 seconds. Check usage before retrying a cancelled or timed-out request
because the provider may still complete it.

## Estimate media costs locally

`ocx media cost` uses [OpenAI standard rates](https://developers.openai.com/api/docs/pricing/)
and sends no request. Supply only usage counters. The estimate can differ from your relay's bill.

```sh
ocx media cost --model gpt-live-1.2 --usage '{"durationSeconds":60,"standbySeconds":30}'
```

- For GPT-Live 1.2, enter total session time in whole seconds. Optional `standbySeconds`
  and `videoSeconds` default to zero. Video can cover only active time. The example
  costs $0.035 for the session. Backend model and tool charges are separate.
- For `gpt-image-2.6-flare` and `gpt-image-2.6-sunburst`, pass the image API's
  `usage` object including `input_tokens_details`.
- For `gpt-realtime-2.1` and `gpt-realtime-2.1-mini`, pass the Realtime `usage`
  object including `input_token_details` and `output_token_details`. Include
  the cached token breakdown when reporting cached inputs.

MCP image results can include an estimate in `_meta["opencodex/mediaCost"]`.
If the model or counters cannot be priced, the image is still returned without the estimate.

## Overview

When you route Codex through a non-OpenAI model (Claude, Gemini, Grok, etc.), the
`image_generation` **hosted tool** normally doesn't work — it requires OpenAI's server-side
execution environment. The Image Bridge detects these calls and transparently reroutes them to
xAI Grok Imagine, so the model you're actually chatting with can still generate images.

## Prerequisites

- **Enable the bridge** by setting `images.bridgeEnabled: true` in your config (it is off by
  default to avoid unexpected xAI charges — see [Configuration](#configuration) below).
- An `xai` provider entry with an **API key**. The Responses Image Bridge pins fulfillment to the
  registry xAI Images endpoint (`https://api.x.ai/v1`); any configured `baseUrl` override is
  ignored for image calls. OAuth / `ocx login xai` alone does **not** arm this sidecar loop.
  The same `bridgeEnabled` flag does arm the separate Codex `/v1/images` relay so the built-in
  `image_gen` client can call Imagine with the Grok CLI grant — see
  [Built-in image generation](/guides/codex-integration/#built-in-image-generation-image_gen).
  If an xAI provider exists but has neither that grant nor an API key, `/v1/images`
  returns an error instead of falling through to ChatGPT. If no xAI provider exists,
  the relay does not handle the request; normal image-provider selection can still
  choose a configured ChatGPT image provider.

  The relay only owns the route when no image provider is configured: it runs when
  `images.bridgeEnabled` is `true` **and** `images.provider` is omitted. Setting
  `images.provider` explicitly hands `/v1/images` to that provider, and its own
  validation errors are returned as-is rather than being retried through xAI.

  For edits routed to xAI, the smaller of `maxInboundBodyBytes` and 100 MiB limits the
  decompressed JSON request. Each inline image can contain about 66.7 MiB of base64 text.
  Distinct inline images share a 100 MiB encoded-data budget. HTTPS image URLs count toward
  the five-source limit and add no inline image data.

  ```json
  {
    "providers": {
      "xai": { "adapter": "openai-chat", "apiKey": "xai-…", "authMode": "key" }
    }
  }
  ```

- A non-OpenAI model selected as your active provider. (When the active provider is OpenAI,
  the native hosted tool is used directly and the bridge is bypassed.)

## Configuration

Image Bridge options live under `images` in `~/.opencodex/config.json`. Bridging is
**opt-in** — you must set `bridgeEnabled: true` to enable paid xAI Grok Imagine generation:

```json
{
  "images": {
    "bridgeEnabled": true,
    "bridgeModel": "grok-imagine-image-2.0",
    "maxRounds": 3,
    "timeoutMs": 60000
  }
}
```

| Option | Default | Description |
| --- | --- | --- |
| `bridgeEnabled` | `false` | Master switch. Set `true` to enable bridging. Off by default to avoid unexpected xAI charges. |
| `bridgeModel` | `grok-imagine-image-2.0` | The xAI image model id to send prompts to. |
| `maxRounds` | `3` | Maximum image-generation loop iterations per turn. Floored to an integer and clamped to `[0, 10]`; non-finite values fall back to `3`. |
| `timeoutMs` | `60000` | Per-call xAI deadline in milliseconds. Finite positive values are floored and passed to the xAI request. |
| `artifactsKeepCount` | `200` | Maximum number of files retained under `artifacts/`. When exceeded, the oldest files are deleted after each fulfilled call. Set to `0` or a negative value to disable pruning. |

## Artifact Retention

Generated images are written to `~/.opencodex/artifacts/`. To prevent unbounded disk
growth in long-running sessions, the directory is pruned automatically after each fulfilled
image call (once the full batch for that call is on disk) — the oldest files (by modification
time) are deleted when the count exceeds the configured maximum (default 200, configurable via
`images.artifactsKeepCount`). Only paths that survive pruning are returned to the model.

## How It Works

The Image Bridge activates only on **Responses** turns that include the hosted
`image_generation` tool in the `/v1/responses` tools array while a **non-OpenAI**
model is selected. It does **not** intercept Codex's built-in `image_gen` tool,
which POSTs directly to `/v1/images/generations` (or `/images/edits`) — that path
is covered separately in [Codex Integration](/guides/codex-integration/#built-in-image-generation-image_gen).

1. When a Responses request lists `image_generation` in `tools`, OpenCodex detects it
   during request preprocessing.
2. The hosted tool is replaced with a **synthetic function tool** that the routed model can call
   normally — the model sees a callable tool rather than an opaque hosted tool it can't execute.
3. When the model invokes that tool, OpenCodex intercepts the call and sends the prompt to xAI's
   image generation API.
4. Generated images are saved to `~/.opencodex/artifacts/` and the **local file path** is returned
   to the model as the tool result.
5. The model continues the conversation with knowledge of the generated image and its location.

From the model's perspective nothing changed — it called a tool and got a result. From the user's
perspective, image generation works with any routed provider instead of silently failing.

## Limitations

- **Only xAI Grok Imagine is supported.** DALL-E and other image providers may be added later.
- **Web search takes priority** when the request is eligible for the web-search loop. If both web search and image generation are requested in an eligible turn, search runs and image generation is skipped. This includes eligible `runTurn` adapters such as Cursor through `runTurnWebSearchLoop`. The image bridge can handle a dual-tool turn only when web search is not eligible.
- **xAI costs apply.** Image generation via xAI requires an active xAI subscription or API credits.
- **Streaming only.** The bridge works by intercepting the SSE response stream; requests with
  `stream: false` are rejected with a 400 error.

The default is `grok-imagine-image-2.0`. Its `quality` accepts `low`, `medium`, and `auto`; OpenAI `high` and `hd` map to `medium`. The retired `grok-imagine-image-quality` model (and `grok-imagine-image-pro`, redirected to it since 2026-05-15) is served as 2.0 at low quality. Price depends on quality and resolution; edits add $0.01 per input image. The `/v1/images/edits` relay forwards up to five input images (duplicates are dropped first); the `image_gen` bridge tool sends one.
