# Experimental Skydive adapter for OpenCodex

The OpenCodex command `ocx chatgpt skydive` starts a foreground HTTPS listener on Windows, macOS and Linux.
OpenCodex chooses the vision model and discovers the running proxy. It starts and stops
the WebRTC worker itself. The engine runs independently of the app-server shim.

| Entry point | Input | Output |
| --- | --- | --- |
| `ocx chatgpt skydive ask` | One image file or a primary-display screenshot (Windows and macOS) and a prompt | Full terminal answer, or JSON with `--json` |
| `ocx chatgpt skydive mcp` | One image file from an allowed folder and a question, sent by a coding agent | Full answer as an MCP tool result |
| `desktop.py` | Same input as `ask` | Terminal answer or one confirmed pointer action (macOS only) |
| `ocx chatgpt skydive` | A compatible WebRTC peer with typed input and screen video | A label or one pointer command per request |

**Retail Skydive compatibility is unverified.** Some builds have no external engine setting.
Use `ask` or the separate desktop client when no external engine setting is available. Changing the Codex model picker or
restarting the proxy does not connect Skydive. There is no app patch, automatic provisioning,
microphone forwarding, task restoration, or continuous action loop.

## Install and run from a checkout

Use a separate Python environment. The offline tests ran with macOS arm64, Python 3.9.6,
aiortc 1.13.0, aiohttp 3.13.5 and Pillow 11.3.0. The dependency constraint on pyOpenSSL
keeps that combination on the tested DTLS implementation.

On Windows, run these commands in PowerShell from the checkout root. The CLI looks for
`.venv\Scripts\python.exe` in the worker directory.

```powershell
Set-Location native\skydive
py -3.14 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --only-binary=:all: -r requirements.txt
.\.venv\Scripts\python.exe -m unittest -v
```

On macOS and Linux, use the following commands from the checkout root.

```sh
cd native/skydive
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m unittest -v
```

Use an image-capable model ID known to your running OpenCodex instance. Choose a non-sensitive
file to check routing. The examples below use the macOS interpreter and capture commands.
On Linux use `--image`. On Windows use `.\.venv\Scripts\python.exe` with `--image` or `--screen`.

```sh
.venv/bin/python desktop.py --model provider/vision-model --image ./example.png 'Identify the toolbar'
.venv/bin/python desktop.py --model provider/vision-model --screen 'Where is the toolbar?'
.venv/bin/python desktop.py --model provider/vision-model --screen --control 'Move to the toolbar'
```

The default proxy address is `http://127.0.0.1:10100/v1/responses`. Use `--proxy-port` for a
different local listener. The client expects the ordinary loopback Responses route.
**The selected provider receives the prompt and image and may charge for them.**
A screen request includes everything on the primary display. Close private windows before
running it. Windows uses Pillow’s `ImageGrab` for a single capture. On macOS, grant
Screen Recording permission to the terminal. The macOS capture utility writes a
temporary PNG in a private directory, removed after loading. The client asks the proxy for
`store: false`. Provider retention and proxy logging still follow their own policies.

Only `desktop.py` on macOS can move or click the local pointer. Check the coordinates in screenshot pixels
before typing the action name into the terminal. Empty input cancels. The client samples
the screen again locally, refuses a changed target region or a request over 30 seconds old,
and scales accepted coordinates to Quartz display points. Posting events requires macOS
Accessibility permission. A screen can still change after the check. Never use this on a
sensitive or irreversible operation.

## Choose a model without restarting the engine

Use the CLI from this branch. From the checkout root, substitute `bun src/cli/index.ts`
for `ocx` in these examples. Set up the Python environment above and start your local
OpenCodex proxy. The proxy must accept local requests to its OpenAI-compatible endpoints.

```sh
ocx chatgpt skydive list
ocx chatgpt skydive set provider/vision-model
ocx chatgpt skydive ask --image ./example.png 'Where is the toolbar?'
```

Use the exact public ID from the list. A star marks the saved choice. Discovery uses
the proxy's image capability metadata and cannot prove that a provider will accept
a request. A known model missing metadata can still be pinned with `--model`.
For a one-off override, add `--model provider/other-model` before the question.
On Windows and macOS, replace `--image ./example.png` with `--screen` to send the primary display once.
The CLI checks the proxy identity before sending. The selected provider sees the
image and prompt and may charge for them. No TLS listener or pointer action is needed
for `ask`.

`ask --json` prints one object. `answered` carries `model` and `answer` (up to 8192 characters
plus a marker for shortened text). `not_sent` indicates a failure before dispatch. A timeout after
dispatch or an unreadable worker report returns `unconfirmed`. The provider may already have the
image and may bill it. Check before retrying. Neither `ask` nor the MCP host automatically resends
the request. `ask` waits up to 120 seconds for the provider.

## Let a coding agent ask about an image

`ocx chatgpt skydive mcp` is a stdio MCP host with one tool, `skydive_ask`. Set up the worker and
save a model first. Then register the host in the agent, for example Codex.

```sh
codex mcp add skydive -- bun /absolute/path/to/checkout/src/cli/index.ts chatgpt skydive mcp --root /absolute/path/to/screenshots
```

Then add these lines to the new `[mcp_servers.skydive]` table in Codex's `config.toml`.

```toml
cwd = "/absolute/path/to/checkout"
required = true
```

Always set `cwd` to a trusted folder. Otherwise the host starts in the project that Codex has open,
and Bun applies the `bunfig.toml` and `.env` files it finds there. Without `required`, Codex may send
its first request before the tool is ready. With it, Codex starts no session while the host
cannot start. `codex mcp remove skydive` undoes the registration. With a custom OpenCodex home,
pass `--env OPENCODEX_HOME=/absolute/path` before `--`.

The host runs outside the agent's command sandbox. Use a dedicated local `--root` folder on
Windows x64, macOS or Linux. A drive or filesystem root is refused. The host resolves operator
aliases at startup and checks the directory identity when opening an image. Restart the host
if you replace the folder. It refuses symbolic links and junctions below the root, files with
multiple hard links and files larger than 20 MiB. If it cannot check the path, the call fails
before dispatch. Use a worker from the same version as the host. The host passes the question
and file contents through standard input. The worker decodes only PNG, JPEG, WebP, GIF and BMP.
It flattens transparency onto white and strips metadata before sending the image.

The agent cannot select a model, a worker or the screen. One request runs at a time and waits
up to 45 seconds for the provider. `image_modified_at` shows the file's modification time.

Treat an answer as a description of that file. Capture the window again before acting on it.
Codex normally asks before each call. It does not ask if the operator sets
`default_tools_approval_mode = "approve"`, or in a session with full access and approvals
turned off. The `--root` folders are then the only limit on what the agent can send.

The npm package includes the scripts and requirements. Use a trusted writable copy
of those files and its own virtual environment for a read-only or compiled install.
Pass its absolute directory via `--worker-dir` to `ask`, `mcp` or the listener.

## OpenCodex WebRTC listener

Start with an existing local OpenCodex proxy and install the worker environment above.
The following example runs the new command from source using Bun. The current directory
is `native/skydive`. Install the locked root dependencies first. A compiled OCX build
containing this command can use `ocx chatgpt skydive` instead of the Bun invocation.
Use only with a client supporting external engines, HTTPS and a dedicated engine bearer.
Provide a trusted TLS certificate for the local hostname and a private key. Create an
independent random token file outside the checkout. Do not use ChatGPT or provider tokens.

On Windows, restrict access to the token and key to your account. In PowerShell, replace
these paths with the files you prepared.

```powershell
bun ../../src/cli/index.ts chatgpt skydive --worker-dir "$PWD" --model provider/vision-model `
  --cert "$HOME\localhost.pem" --key "$HOME\localhost.key" --token-file "$HOME\engine.token"
```

On macOS and Linux, you can generate the token with OpenSSL.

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

The listener talks to the worker over private standard input and output pipes on Windows
and a private Unix socket on macOS and Linux. Before every inference the worker checks the original
proxy port and process identity on 127.0.0.1. Restart the command after restarting the proxy.
The client cannot redirect requests or select a different model. No setting is written
to another app. The example pins the model for the lifetime of that process.
For live switching, replace `--model provider/vision-model` with `--follow-model`
after saving a choice. Run `ocx chatgpt skydive set provider/other-model` in a second
terminal with the same OpenCodex home. All following listeners for that home read
`skydive-model.json` for each new prompt. An in-flight request keeps its original
destination. On Windows, the listener verifies and pins the destination before
sending `input.accepted`. If verification fails, the peer receives
`model_unavailable` with no image sent. Missing or malformed state prevents a new
frame from being sent on all platforms.
To switch back, select the previous ID again.

The proposed v1 subset accepts `session.type=skydive`, optional `session.input` user
messages, and a `transport` containing `type=webrtc`, offer SDP and optional negotiated
channel ID `dcid`. The JSON answer carries `session.id` and `transport.sdp`. A channel
opens with `session.created`. An `input.text.append` with an event ID and text triggers
`input.accepted` and a fresh turn. No video is sent to the model until a prompt arrives.
The only model-bound image is the latest frame scaled to fit 1536 × 1536. Corrections
cancel outstanding work. The listener admits one peer, at most 128 new text events,
25 seconds to open a channel and 15 minutes per session.

## Verification

The tests import `aiohttp`, `aiortc` and Pillow from the worker environment.
On a clean checkout, run the virtual environment and requirements commands above
before test discovery. Run `.venv/bin/python -m unittest -v` from this directory
(`.\.venv\Scripts\python.exe -m unittest -v` on Windows)
with Bun on PATH to include the CLI tests. A missing Python dependency is a
setup failure. A skipped CLI test provides no evidence for the listener.

`test_desktop.py` runs the one-shot worker, `ask --json` and the MCP host against a mock Responses
server. It checks full answers, each failure stage, the saved model and shutdown.

`test_engine.py` uses two real local aiortc peers, generated H.264 frames and a mock
Responses server. On Windows, macOS or Linux with Bun on PATH, the CLI test also starts the source
command in a temporary home, verifies TLS with an ephemeral local certificate, sends a
WebRTC offer and checks the chosen model, image and reply. It checks both data-channel modes, cancellation, switching the model on an open connection, pinned routing, one-shot images,
duplicate suppression, input validation, resizing and local pointer approval with mocked
capture and input. A passing run establishes the tested subset. It cannot establish that
a particular Skydive release accepts the offer, events or command coordinates.
