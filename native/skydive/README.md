# Experimental Skydive adapter for OpenCodex

The OpenCodex command `ocx chatgpt skydive` starts a foreground HTTPS listener on macOS.
OpenCodex chooses the vision model and discovers the running proxy. It starts and stops
the WebRTC worker itself. Neither the app-server shim nor an app restart is required.

| Entry point | Input | Output |
| --- | --- | --- |
| `desktop.py` | One file or a macOS primary-display screenshot and a typed request | Terminal answer or one confirmed pointer action |
| `ocx chatgpt skydive` | A compatible WebRTC peer with typed input and screen video | A label or one pointer command per request |

**Retail Skydive compatibility is unverified.** Some builds have no external engine setting.
In that case only the separate desktop client is usable. Changing the Codex model picker or
restarting the proxy does not connect Skydive. There is no app patch, automatic provisioning,
microphone forwarding, task restoration, or continuous action loop.

## Install and run from a checkout

Use a separate Python environment. The offline tests ran with macOS arm64, Python 3.9.6,
aiortc 1.13.0, aiohttp 3.13.5 and Pillow 11.3.0. The dependency constraint on pyOpenSSL
keeps that combination on the tested DTLS implementation.

```sh
cd native/skydive
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m unittest -v
```

Use an image-capable model ID known to your running OpenCodex instance. Choose a non-sensitive
file to check routing. Substitute your own model and image below.

```sh
.venv/bin/python desktop.py --model provider/vision-model --image ./example.png 'Identify the toolbar'
.venv/bin/python desktop.py --model provider/vision-model --screen 'Where is the toolbar?'
.venv/bin/python desktop.py --model provider/vision-model --screen --control 'Move to the toolbar'
```

The default proxy address is `http://127.0.0.1:10100/v1/responses`. Use `--proxy-port` for a
different local listener. The client expects the ordinary loopback Responses route.
**The selected provider receives the prompt and image and may charge for them.**
A screen request includes everything on the primary display. Close private windows before
running it. macOS Screen Recording permission is required. The capture utility writes a
temporary PNG in a private directory, removed after loading. The client asks the proxy for
`store: false`. Provider retention and proxy logging still follow their own policies.

Control mode proposes a move or left click. Check the coordinates in screenshot pixels
before typing the action name into the terminal. Empty input cancels. The client samples
the screen again locally, refuses a changed target region or a request over 30 seconds old,
and scales accepted coordinates to Quartz display points. Posting events requires macOS
Accessibility permission. A screen can still change after the check. Never use this on a
sensitive or irreversible operation.

## OpenCodex WebRTC listener

Start with an existing local OpenCodex proxy and install the worker environment above.
The following example runs the new command from source using Bun. The current directory
is `native/skydive`. Install the locked root dependencies first. A compiled OCX build
containing this command can use `ocx chatgpt skydive` instead of the Bun invocation.
Use only with a client supporting external engines, HTTPS and a dedicated engine bearer.
Provide a trusted TLS certificate for the local hostname and a private key. Create an
independent random token file outside the checkout. Do not use ChatGPT or provider tokens.

```sh
umask 077
engine_dir="$(mktemp -d)"
openssl rand -hex 32 > "$engine_dir/engine.token"
bun ../../src/cli/index.ts chatgpt skydive --worker-dir "$PWD" --model provider/vision-model \
  --cert /path/to/localhost.pem --key /path/to/localhost.key \
  --token-file "$engine_dir/engine.token"
```

Use a trusted checkout for `--worker-dir`. The command executes the Python interpreter
and worker in that directory. Source runs default to the adjacent native worker.
The listener binds to 127.0.0.1 on port 10101. Change the listener with `--port`. A compatible client posts JSON to
`https://localhost:10101/v1/connect` with its dedicated bearer. The experimental
`/realtime/sd` and `/realtime/sd/v1/connect` paths use the same handler. The signaling
socket is loopback only. WebRTC uses host ICE candidates and no configured STUN or TURN
servers. Stop the listener with Ctrl-C when finished. The optional `--control` flag on
this listener allows a client to receive move/click commands **without a terminal prompt**.
Use it only with a controlled client that reviews the commands before execution.

The worker uses a private Unix socket. Before every inference it checks the original
proxy port and process identity on 127.0.0.1. Restart the command after restarting the proxy.
The client cannot redirect requests or select a different model. No setting is written
to another app. Stop and start the command with another `--model` to change providers.

The proposed v1 subset accepts `session.type=skydive`, optional `session.input` user
messages, and a `transport` containing `type=webrtc`, offer SDP and optional negotiated
channel ID `dcid`. The JSON answer carries `session.id` and `transport.sdp`. A channel
opens with `session.created`. An `input.text.append` with an event ID and text triggers
`input.accepted` and a fresh turn. No video is sent to the model until a prompt arrives.
The only model-bound image is the latest frame scaled to fit 1536 × 1536. Corrections
cancel outstanding work. The listener admits one peer, at most 128 new text events,
25 seconds to open a channel and 15 minutes per session.

## Verification

`test_engine.py` uses two real local aiortc peers, generated H.264 frames and a mock
Responses server. On macOS with Bun on PATH, the CLI test also starts the source
command in a temporary home, verifies TLS with an ephemeral local certificate, sends a
WebRTC offer and checks the chosen model, image and reply. It checks both data-channel modes, cancellation, model selection,
duplicate suppression, input validation, resizing and local pointer approval with mocked
capture and input. A passing run establishes the tested subset. It cannot establish that
a particular Skydive release accepts the offer, events or command coordinates.
