"""Opt-in local WebRTC peer for OpenCodex. No plugin or app mutation."""

import argparse
import base64
import asyncio
import json
import logging
import os
import stat
import unicodedata
import sys
import time
import threading
from contextlib import suppress

from aiohttp import ClientSession, ClientTimeout, web
from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from aiortc.mediastreams import MediaStreamError

import protocol

MAX_REPLY = 1024 * 1024
SELECTION_TIMEOUT = 8
BAD_INPUT = (ValueError, KeyError, TypeError, AttributeError, IndexError, RecursionError)


class ProxyRefused(ValueError):
    def __init__(self, status):
        super().__init__("proxy refused request")
        self.status = status


async def infer(port, request, expected_pid=None, sending=None, timeout=35, limit=protocol.MAX_TEXT):
    # Only the operator chooses this destination. Signaling headers never reach OCX.
    async with ClientSession(timeout=ClientTimeout(total=timeout), trust_env=False) as client:
        # Do not send a frame to another service after a proxy restart or port reuse.
        if expected_pid is not None:
            async with client.get(f"http://127.0.0.1:{port}/healthz", allow_redirects=False) as check:
                if check.status != 200:
                    raise ValueError("proxy unavailable")
                identity = await check.json()
                if (identity.get("service") != "opencodex" or identity.get("status") != "ok"
                        or identity.get("pid") != expected_pid or identity.get("port") != port):
                    raise ValueError("proxy changed")
        # From here on a failure cannot prove that the provider never saw the image.
        if sending:
            sending()
        async with client.post(f"http://127.0.0.1:{port}/v1/responses",
                               json=request, allow_redirects=False) as response:
            if response.status != 200:
                raise ProxyRefused(response.status)
            data = bytearray()
            async for chunk in response.content.iter_chunked(16384):
                if len(data) + len(chunk) > MAX_REPLY:
                    raise ValueError("response too large")
                data.extend(chunk)
            return protocol.read_reply(json.loads(data), limit)


def selected_model(path):
    # Read the exact file atomically published by the CLI. No fallback destination
    # for screen data when a selection disappears or cannot be read.
    if sys.platform == "win32":
        raise ValueError("Windows preferences must be verified by the parent")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o022 or info.st_size > 4096):
            raise ValueError("invalid model file")
        model = json.loads(source.read(4097))["model"]
    return validate_model(model)


def validate_model(model):
    if (not isinstance(model, str) or not 0 < len(model) <= 256 or model.startswith("-")
            or any(c.isspace() or unicodedata.category(c) in ("Cc", "Cf", "Cs") for c in model)):
        raise ValueError("invalid model")
    return model


class Peer:
    def __init__(self, model, port, control, session, initial, proxy_pid):
        self.proxy_pid = proxy_pid
        self.model, self.port, self.control = model, port, control
        self.id = "rtc_" + protocol.identifier()
        self.welcome = protocol.created(self.id, session)
        self.initial = initial
        self.pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.latest = None
        self.video_ready = asyncio.Event()
        self.channel = self.reader = self.turn = None
        self.closed = False
        self.batch = 0
        self.seen = set()
        self.pc.on("track", self.track)
        self.pc.on("connectionstatechange", self.state_changed)
        self.pc.on("datachannel", self.attach)
        self.timer = asyncio.get_running_loop().call_later(25, self.expire)

    def expire(self):
        asyncio.create_task(self.close())

    async def state_changed(self):
        if self.pc.connectionState in ("failed", "closed", "disconnected"):
            await self.close()

    def track(self, track):
        if track.kind == "video":
            self.reader = asyncio.create_task(self.receive(track))
        else:
            # Microphone forwarding is deliberately unsupported.
            track.stop()

    async def receive(self, track):
        try:
            while True:
                frame = await track.recv()
                self.latest = (frame, time.monotonic(), protocol.ntp_ms())
                self.video_ready.set()
        except MediaStreamError:
            self.expire()

    def attach(self, channel):
        if self.channel is not None or self.closed:
            channel.close()
            return
        self.channel = channel
        channel.on("close", self.expire)
        channel.on("message", self.message)
        if channel.readyState == "open":
            self.opened()
        else:
            channel.on("open", self.opened)

    def opened(self):
        self.timer.cancel()
        self.timer = asyncio.get_running_loop().call_later(900, self.expire)
        self.emit(self.welcome)
        if self.initial:
            self.submit(self.initial)
            self.initial = None

    def emit(self, event):
        if not self.closed and self.channel.readyState == "open":
            if self.channel.bufferedAmount > 65536:
                self.expire()
                return
            self.channel.send(json.dumps(event, ensure_ascii=False))

    def message(self, raw):
        if self.closed:
            return
        try:
            if len(raw) > 65536:
                raise ValueError()
            event = json.loads(raw)
            kind = event["type"]
            if kind in ("session.close", "client.error"):
                self.expire()
                return
            if kind in ("computer.input.nack", "input.cancel", "response.cancel"):
                self.cancel()
                return
            if kind != "input.text.append":
                return
            event_id = event["event_id"]
            if not isinstance(event_id, str) or not 0 < len(event_id) <= 128:
                raise ValueError()
            if event_id in self.seen:
                return
            if len(self.seen) >= 128:
                self.expire()
                return
            prompt = protocol.validate_text(event["text"])
            self.seen.add(event_id)
            receipt = {"type": "input.accepted", "client_event_id": event_id}
            if "submission_id" in event:
                receipt["submission_id"] = event["submission_id"]
            self.submit(prompt, receipt)
        except BAD_INPUT:
            self.cancel()
            self.emit({"type": "error", "error": {"code": "invalid_input", "message": "Invalid input."}})

    def cancel(self):
        if self.turn:
            self.turn.cancel()

    def submit(self, prompt, receipt=None):
        # A correction supersedes the old turn, including any pending pointer action.
        self.cancel()
        # Pin the destination on submission, before waiting for a video frame.
        try:
            model = self.model() if callable(self.model) else self.model
        except (OSError, ValueError, TypeError, KeyError):
            # Synchronous file selection historically acknowledges valid text
            # even when the saved preference is unavailable.
            if receipt:
                self.emit(receipt)
            self.emit({"type": "error", "error": {
                "code": "model_unavailable", "message": "Check the saved Skydive model."
            }})
            return
        if not asyncio.isfuture(model) and receipt:
            self.emit(receipt)
            receipt = None
        self.turn = asyncio.create_task(self.respond(prompt, model, receipt))
        if asyncio.isfuture(model):
            # A turn cancelled before its first step never awaits the selection.
            self.turn.add_done_callback(lambda _: model.cancel())

    async def respond(self, prompt, model, receipt):
        try:
            if asyncio.isfuture(model):
                selection = model

                def expire_selection():
                    if not selection.done():
                        selection.set_result(None)

                timeout = asyncio.get_running_loop().call_later(SELECTION_TIMEOUT, expire_selection)
                try:
                    model = validate_model(await selection)
                except (asyncio.TimeoutError, ValueError, OSError, TypeError, KeyError):
                    self.emit({"type": "error", "error": {
                        "code": "model_unavailable", "message": "Check the saved Skydive model."
                    }})
                    return
                finally:
                    timeout.cancel()
                if self.closed or self.turn is not asyncio.current_task():
                    return
                if receipt:
                    self.emit(receipt)
            await asyncio.wait_for(self.video_ready.wait(), 8)
            frame, received, capture = self.latest
            if time.monotonic() - received > 2:
                raise ValueError("video stalled")
            if frame.width * frame.height > 16_777_216:
                raise ValueError("video too large")
            picture = await asyncio.to_thread(lambda: protocol.screenshot(frame.to_image()))
            body = protocol.request_body(model, prompt, picture, self.control)
            text = await infer(self.port, body, self.proxy_pid)
            size = frame.width, frame.height
            event = protocol.reply_event(text, picture[0], size, capture, self.control, self.batch + 1)
            if event["type"] == "computer.commands":
                latest, stamp, _ = self.latest
                if (time.monotonic() - received > 5 or time.monotonic() - stamp > 1
                        or (latest.width, latest.height) != size):
                    raise ValueError("stale action")
                self.batch += 1
            if self.turn is asyncio.current_task():
                self.emit(event)
        except asyncio.CancelledError:
            raise
        except Exception:
            self.emit({"type": "error", "error": {
                "code": "turn_failed", "message": "Check video, model and OpenCodex availability."
            }})

    async def answer(self, sdp, channel_id):
        await self.pc.setRemoteDescription(RTCSessionDescription(sdp=sdp, type="offer"))
        for transceiver in self.pc.getTransceivers():
            transceiver.direction = "recvonly" if transceiver.kind == "video" else "inactive"
        if channel_id is not None:
            self.attach(self.pc.createDataChannel("skydive", negotiated=True, id=channel_id))
        await self.pc.setLocalDescription(await self.pc.createAnswer())
        return {"session": {"id": self.id},
                "transport": {"type": "webrtc", "sdp": self.pc.localDescription.sdp}}

    async def close(self):
        if self.closed:
            return
        self.closed = True
        self.timer.cancel()
        jobs = [task for task in (self.turn, self.reader) if task]
        for task in jobs:
            task.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)
        self.latest = self.initial = None
        await asyncio.wait_for(self.pc.close(), 8)


def negotiation(model, proxy_port, control, proxy_pid):
    active = None

    async def close_failed_offer(peer):
        # Leave time for a status after a 12s handshake, before the parent's
        # 18s request deadline. Cleanup must not mask the negotiation result.
        with suppress(Exception):
            await asyncio.wait_for(peer.close(), 4)

    async def negotiate(body):
        nonlocal active
        try:
            session, sdp, initial = protocol.parse_offer(body)
            channel_id = body["transport"].get("dcid")
            if channel_id is not None and (type(channel_id) is not int or not 0 <= channel_id < 65535):
                raise ValueError()
            if active and not active.closed:
                raise web.HTTPConflict()
            active = peer = Peer(model, proxy_port, control, session, initial, proxy_pid)
        except BAD_INPUT + (asyncio.TimeoutError,):
            raise web.HTTPBadRequest(text="Unsupported Skydive offer.") from None
        try:
            answer = await asyncio.wait_for(peer.answer(sdp, channel_id), 12)
            return answer
        except asyncio.CancelledError:
            await close_failed_offer(peer)
            raise
        except Exception:
            await close_failed_offer(peer)
            raise web.HTTPBadRequest(text="WebRTC negotiation failed.") from None

    async def shutdown(_app):
        if active:
            await active.close()

    return negotiate, shutdown


def application(model, proxy_port, control, proxy_pid):
    app = web.Application(client_max_size=10 * 1024 * 1024, handler_args={"auto_decompress": False})
    negotiate, shutdown = negotiation(model, proxy_port, control, proxy_pid)

    async def connect(request):
        if "Origin" in request.headers or "Authorization" in request.headers:
            raise web.HTTPUnauthorized()
        if request.content_type != "application/json" or "Content-Encoding" in request.headers:
            raise web.HTTPUnsupportedMediaType()
        try:
            body = await asyncio.wait_for(request.json(), 5)
        except BAD_INPUT + (asyncio.TimeoutError,):
            raise web.HTTPBadRequest(text="Unsupported Skydive offer.") from None
        return web.json_response(await negotiate(body))

    app.router.add_post("/v1/connect", connect)
    app.on_shutdown.append(shutdown)
    return app


async def pipe_worker(args):
    # Proactor loops cannot add_reader(stdin) or create UnixSite. Only read
    # this child's inherited pipes. There is no unauthenticated local port.
    loop = asyncio.get_running_loop()
    pending = {}
    serial = 0

    def send(value):
        sys.stdout.buffer.write(json.dumps(value, ensure_ascii=True).encode("ascii") + b"\n")
        sys.stdout.buffer.flush()

    def select_model():
        nonlocal serial
        serial += 1
        key = serial
        future = loop.create_future()
        pending[key] = future
        future.add_done_callback(lambda _: pending.pop(key, None))
        try:
            send({"select": key})
        except OSError:
            future.set_result(None)
        return future

    negotiate, shutdown = negotiation(select_model if args.follow_parent else args.model,
                                       args.proxy_port, args.control, args.proxy_pid)

    async def offer(encoded):
        try:
            raw = base64.b64decode(encoded, validate=True)
            if len(raw) > 10 * 1024 * 1024:
                send({"status": 413})
                return
            result = await negotiate(json.loads(raw))
            send({"status": 200, "answer": result})
        except web.HTTPConflict:
            send({"status": 409})
        except BAD_INPUT + (web.HTTPBadRequest,):
            send({"status": 400})

    # A Windows venv launcher may be a different process from the worker.
    # Arm a last resort inside this interpreter when the parent's pipe goes
    # away. Normal teardown closes ICE and pending tasks first.
    def read_command():
        try:
            line = sys.stdin.buffer.readline(14 * 1024 * 1024)
        except OSError:
            line = b""
        if not line.endswith(b"\n"):
            deadline = threading.Timer(12, os._exit, args=(1,))
            deadline.daemon = True
            deadline.start()
        return line

    active = None
    sys.stdout.buffer.write(b"ready\n")
    sys.stdout.buffer.flush()
    try:
        while True:
            # One bounded, newline-delimited envelope per request. Reading on
            # another thread also lets EOF interrupt an outstanding negotiation.
            line = await asyncio.to_thread(read_command)
            if not line.endswith(b"\n"):
                return
            msg = json.loads(line)
            if "selection" in msg:
                selected = pending.get(msg["selection"])
                if selected is not None and not selected.done():
                    selected.set_result(msg.get("model"))
            elif "offer" in msg and (active is None or active.done()):
                active = asyncio.create_task(offer(msg["offer"]))
            else:
                return
    finally:
        if active:
            active.cancel()
            await asyncio.gather(active, return_exceptions=True)
        await shutdown(None)


async def worker(args):
    # Only the OCX parent listens on TCP. EOF tears the peer down even if the
    # parent died before it could signal us.
    loop = asyncio.get_running_loop()
    done = asyncio.Event()
    loop.add_reader(sys.stdin.fileno(), done.set)
    selector = (lambda: selected_model(args.model_file)) if args.model_file else args.model
    runner = web.AppRunner(application(selector, args.proxy_port, args.control, args.proxy_pid),
                           access_log=None, handle_signals=False, handler_cancellation=True)
    await runner.setup()
    try:
        await web.UnixSite(runner, args.socket).start()
        await done.wait()
    finally:
        loop.remove_reader(sys.stdin.fileno())
        await runner.cleanup()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--model")
    selection.add_argument("--model-file")
    selection.add_argument("--follow-parent", action="store_true")
    parser.add_argument("--proxy-port", type=int, required=True)
    parser.add_argument("--proxy-pid", type=int, required=True)
    transport = parser.add_mutually_exclusive_group(required=True)
    transport.add_argument("--socket")
    transport.add_argument("--stdio", action="store_true")
    parser.add_argument("--control", action="store_true")
    args = parser.parse_args()
    logging.disable(logging.WARNING)
    if (args.follow_parent and not args.stdio) or (args.model_file and args.stdio):
        parser.error("Invalid selection for the worker transport")
    if sys.platform == "win32" and not args.stdio:
        parser.error("Windows workers require private stdio pipes")
    if sys.platform == "win32":
        # Concurrent DTLS shutdown can strand the last UDP write on the
        # Proactor loop. Pipe reads already run outside the socket loop.
        with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
            runner.run(pipe_worker(args))
    else:
        asyncio.run(pipe_worker(args) if args.stdio else worker(args))


if __name__ == "__main__":
    main()
