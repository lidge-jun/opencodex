"""Offline interoperability checks. No real screen, input device or account."""

import asyncio
import base64
import io
import datetime as dt
import json
import time
import unittest
import os
from pathlib import Path
import shutil
import socket
import subprocess
import ssl
import sys
import tempfile
from unittest.mock import patch

try:
    from aiohttp import ClientSession, TCPConnector, web
    from aiohttp.test_utils import TestClient, TestServer
    from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription, VideoStreamTrack, RTCRtpSender
    from PIL import Image
except ModuleNotFoundError as error:
    # An empty test run would hide a broken worker installation.
    if error.name not in {"aiohttp", "aiortc", "PIL"}:
        raise
    create, python, only = (
        ("py -3.14", r".\.venv\Scripts\python.exe", "--only-binary=:all: ") if sys.platform == "win32"
        else ("python3", ".venv/bin/python", "")
    )
    raise ImportError(
        "Skydive tests require the worker environment. In native/skydive, run "
        f"{create} -m venv .venv and {python} -m pip install {only}-r requirements.txt, "
        f"then {python} -m unittest -v."
    ) from error

import desktop
import engine
import protocol


def make_certificate(key_path, cert_path):
    # A short-lived local certificate. No openssl command, machine trust or user store.
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "localhost")])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - dt.timedelta(minutes=1)).not_valid_after(now + dt.timedelta(hours=1))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost")]), critical=False)
            .sign(key, hashes.SHA256()))
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                          serialization.NoEncryption()))
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))


def cli_home(home, port):
    """An isolated OpenCodex home that can only reach the test's mock proxy."""
    config = home / "ocx"
    config.mkdir()
    (home / "codex").mkdir()
    (config / "config.json").write_text(json.dumps({
        "port": port, "hostname": "127.0.0.1", "codexAutoStart": False,
        "clientIntegrations": {"codex": False}, "defaultProvider": "other",
        "providers": {"other": {"adapter": "openai-chat", "baseUrl": f"http://127.0.0.1:{port}/v1",
                                  "models": ["vision"], "liveModels": False, "allowPrivateNetwork": True}},
    }))
    env = {"HOME": str(home), "PATH": os.environ["PATH"], "OPENCODEX_HOME": str(config),
           "CODEX_HOME": str(home / "codex"), "TMPDIR": str(home), "CI": "1"}
    if sys.platform == "win32":
        env.update(SystemRoot=os.environ["SystemRoot"], USERPROFILE=str(home), TEMP=str(home),
                   TMP=str(home), LOCALAPPDATA=str(home / "local"), APPDATA=str(home / "appdata"))
    return config, env, [shutil.which("bun"), "--no-env-file", "src/cli/index.ts", "chatgpt", "skydive"]


class ProtocolTests(unittest.TestCase):
    def test_explicit_windows_capture_is_primary_only(self):
        with patch.object(sys, "platform", "win32"), patch("PIL.ImageGrab.grab") as grab:
            grab.return_value = Image.new("RGBA", (16, 12), "green")
            self.assertEqual(desktop.capture().mode, "RGB")
            grab.assert_called_once_with(all_screens=False)

    def test_coordinates_and_restrictions(self):
        def reply(payload, control=True):
            return protocol.reply_event(json.dumps(payload), (512, 300), (1024, 600), 11, control, 7)
        click = dict(action="click", x=511, y=299)
        event = reply(click)
        self.assertEqual(event["updates"][0]["command"],
                         dict(type="click", x=1022, y=598, button="left"))
        self.assertEqual(event["batch_seq"], 7)
        for invalid in [dict(click, x=True), dict(click, y=300), dict(click, x=-1),
                        dict(click, action="hotkey"), dict(click, command="text"), {"updates": []}]:
            with self.assertRaises(ValueError):
                reply(invalid)
        with self.assertRaises(ValueError):
            reply(click, False)
        self.assertEqual(reply(dict(answer=" hello\nthere "), False)["title"], "hello there")

    @unittest.skipIf(sys.platform == "win32", "Windows selection is verified by the CLI")
    def test_invalid_saved_selection_never_falls_back(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "model.json")
            for data in ("", "{}", '{"model":false}', '{"model":"x y"}', " " * 4097):
                path.write_text(data)
                with self.assertRaises((ValueError, KeyError)):
                    engine.selected_model(path)
            path.write_text('{"model":"other/vision"}')
            path.chmod(0o600)
            self.assertEqual(engine.selected_model(path), "other/vision")
            alias = Path(directory, "alias")
            alias.symlink_to(path)
            with self.assertRaises(OSError):
                engine.selected_model(alias)

    def test_windows_never_reads_posix_permissions_or_controls_the_pointer(self):
        with patch.object(sys, "platform", "win32"):
            with self.assertRaises(ValueError):
                engine.selected_model("unused")
            with patch.object(sys, "argv", ["desktop.py", "--model", "vision", "--screen", "--control", "test"]), \
                    patch("desktop.capture") as grab, patch("desktop.pointer") as pointer, \
                    patch.object(sys, "stderr", io.StringIO()), self.assertRaises(SystemExit) as error:
                desktop.main()
            self.assertEqual(error.exception.code, 2)
            grab.assert_not_called()
            pointer.assert_not_called()

    def test_no_context_or_failed_output(self):
        self.assertIsNone(protocol.user_text([{"role": "system", "content": "private"}]))
        with self.assertRaises(ValueError):
            protocol.read_reply({"status": "incomplete", "output_text": "partial"})
        for session in [{"history": {"resume": True}}, {"state_checkpoint": {"revision": 1}}]:
            with self.assertRaises(ValueError):
                protocol.parse_offer({"session": dict(session, type="skydive"),
                                      "transport": {"type": "webrtc", "sdp": "m=video\nm=application"}})


class DesktopTests(unittest.TestCase):
    def test_confirm_checks_target_and_requires_explicit_approval(self):
        before = Image.new("RGB", (320, 240), "green")
        changed = before.copy()
        changed.putpixel((63, 40), (0, 0, 255))
        cmd = {"type": "click", "x": 60, "y": 35}
        with patch("desktop.pointer") as send, patch("desktop.capture") as capture, \
             patch("desktop.sys.stdin.isatty", return_value=True), patch("builtins.input") as answer:
            answer.return_value = ""
            self.assertFalse(desktop.confirm(cmd, before, time.monotonic()))
            capture.assert_not_called()
            answer.return_value = "click"
            capture.return_value = changed
            with self.assertRaises(RuntimeError):
                desktop.confirm(cmd, before, time.monotonic())
            capture.return_value = before
            with self.assertRaises(RuntimeError):
                desktop.confirm(cmd, before, time.monotonic() - 45)
            send.assert_not_called()
            self.assertTrue(desktop.confirm(cmd, before, time.monotonic()))
            send.assert_called_once_with("click", (60, 35), before.size)

    def test_resize_and_encode(self):
        image = Image.new("RGB", (3072, 1536), "green")
        self.assertEqual(protocol.screenshot(image)[0], (1536, 768))
        self.assertEqual(image.size, (3072, 1536))


class NegotiationTests(unittest.IsolatedAsyncioTestCase):
    async def test_close_timeout_preserves_offer_error_and_cancellation(self):
        class ClosingPeer:
            closed = False

            def __init__(self, *args):
                pass

            async def answer(self, sdp, channel_id):
                if sdp == "cancel":
                    raise asyncio.CancelledError()
                if sdp == "invalid":
                    raise ValueError()
                return {"accepted": True}

            async def close(self):
                self.closed = True
                raise asyncio.TimeoutError()

        negotiate, _ = engine.negotiation("test", 1, False, 1)
        offers = [({}, sdp, None) for sdp in ("invalid", "cancel", "valid")]
        with patch.object(engine, "Peer", ClosingPeer), \
             patch.object(engine.protocol, "parse_offer", side_effect=offers):
            with self.assertRaises(web.HTTPBadRequest):
                await negotiate({"transport": {}})
            with self.assertRaises(asyncio.CancelledError):
                await negotiate({"transport": {}})
            self.assertEqual(await negotiate({"transport": {}}), {"accepted": True})


class ParentSelectionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.selections = []
        self.events = []
        self.video = asyncio.Event()

        class Selection(asyncio.Future):
            def __init__(self):
                super().__init__()
                self.waiting = asyncio.Event()

            def __await__(self):
                self.waiting.set()
                return super().__await__()

        def select():
            self.selections.append(Selection())
            return self.selections[-1]

        async def wait_video():
            self.events.append({"type": "video.wait"})
            self.video.set()
            await asyncio.Future()

        self.peer = engine.Peer(select, 1, False, {}, None, None)
        self.addAsyncCleanup(self.peer.close)
        self.peer.emit = self.events.append
        self.peer.video_ready.wait = wait_video

    def append(self, key):
        self.peer.message(json.dumps({"type": "input.text.append", "event_id": key,
                                      "submission_id": "sub", "text": "color?"}))
        return self.selections[-1]

    async def test_selection_precedes_receipt_and_video(self):
        selected = self.append("1")
        await asyncio.wait_for(selected.waiting.wait(), 2)
        self.assertEqual(self.events, [])
        selected.set_result("other/vision")
        await asyncio.wait_for(self.video.wait(), 2)
        self.assertEqual(self.events, [
            {"type": "input.accepted", "client_event_id": "1", "submission_id": "sub"},
            {"type": "video.wait"},
        ])

    async def test_immediate_cancel_releases_selection(self):
        selected = self.append("1")
        self.peer.message('{"type":"input.cancel"}')
        with self.assertRaises(asyncio.CancelledError):
            await self.peer.turn
        self.assertTrue(selected.cancelled())
        self.assertEqual(self.events, [])

    async def test_superseded_selection_cannot_accept(self):
        selected = self.append("1")
        first = self.peer.turn
        await asyncio.wait_for(selected.waiting.wait(), 2)
        selected.set_result("old/vision")
        replacement = self.append("2")
        replacement.set_result("new/vision")
        await asyncio.wait_for(self.video.wait(), 2)
        self.assertTrue(first.cancelled())
        self.assertEqual([e.get("client_event_id") for e in self.events], ["2", None])

    async def test_invalid_and_timed_out_selection_never_accept(self):
        for index, model in enumerate([None, False, "bad model"]):
            self.append(str(index)).set_result(model)
            await asyncio.wait_for(self.peer.turn, 2)
        with patch.object(engine, "SELECTION_TIMEOUT", 0):
            selected = self.append("timeout")
            await asyncio.wait_for(self.peer.turn, 2)
        self.assertIsNone(selected.result())
        self.assertEqual([e["error"]["code"] for e in self.events], ["model_unavailable"] * 4)


class WebRTCTests(unittest.IsolatedAsyncioTestCase):
    if sys.platform == "win32":
        # Match the worker socket loop. Run process waits in threads.
        loop_factory = asyncio.SelectorEventLoop

    async def asyncSetUp(self):
        self.calls = asyncio.Queue()
        self.messages = asyncio.Queue()

        async def proxy(request):
            self.assertNotIn("Authorization", request.headers)
            body = await request.json()
            self.calls.put_nowait(body)
            return web.json_response({"status": "completed", "output": [
                {"role": "assistant", "type": "message", "content": [
                    {"type": "output_text", "text": '{"answer":"green"}'}
                ]}
            ]})

        app = web.Application()
        self.pid = 12345

        async def health(_):
            return web.json_response(dict(service="opencodex", pid=self.pid, port=self.proxy.port, status="ok"))

        async def models(_):
            return web.json_response({"data": [
                {"id": "other/vision", "capabilities": {"supports_vision": True}},
                {"id": "next/eyes", "capabilities": {"input_modalities": ["text", "image"]}},
                {"id": "other/text", "capabilities": {"input_modalities": ["text"]}},
            ]})

        app.router.add_get("/v1/models", models)
        app.router.add_get("/healthz", health)
        app.router.add_post("/v1/responses", proxy)
        self.proxy = TestServer(app, host="127.0.0.1")
        await self.proxy.start_server()
        self.addAsyncCleanup(self.proxy.close)
        self.headers = {}
        await self.start_engine(False)

    async def start_engine(self, control):
        self.client = TestClient(TestServer(engine.application(
            "other/vision", self.proxy.port, control, 12345
        )))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        self.pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.addAsyncCleanup(self.close_peer)

    async def close_peer(self):
        await asyncio.wait_for(self.pc.close(), 8)

    async def test_worker_stdin_eof_releases_private_transport(self):
        proc = subprocess.Popen([
            sys.executable, "-B", "-E", "-s", "-X", "utf8", str(Path(__file__).with_name("engine.py")),
            "--stdio", "--proxy-port", str(self.proxy.port), "--proxy-pid", str(self.pid), "--model", "test"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            self.assertEqual(await asyncio.wait_for(asyncio.to_thread(proc.stdout.readline), 15), b"ready\n")
            proc.stdin.write(json.dumps({"offer": "invalid!"}).encode() + b"\n")
            proc.stdin.flush()
            result = json.loads(await asyncio.wait_for(asyncio.to_thread(proc.stdout.readline), 5))
            self.assertEqual(result, {"status": 400})
            proc.stdin.close()
            self.assertEqual(await asyncio.to_thread(proc.wait, timeout=5), 0)
            self.assertTrue(self.calls.empty())
        finally:
            if proc.returncode is None:
                proc.kill()
                await asyncio.to_thread(proc.wait, timeout=5)
            proc.stdin.close()
            proc.stdout.close()

    async def test_bad_offers(self):
        for headers, status in [({"Authorization": "unexpected"}, 401), (dict(self.headers, Origin="https://example.org"), 401),
                                (self.headers, 400)]:
            response = await self.client.post("/v1/connect", json={}, headers=headers)
            self.assertEqual(response.status, status)
        self.assertTrue(self.calls.empty())

    async def negotiate(self, negotiated, bootstrap, base=""):
        track = self.pc.addTransceiver(VideoStreamTrack(), direction="sendonly")
        track.setCodecPreferences([c for c in RTCRtpSender.getCapabilities("video").codecs
                                   if c.mimeType == "video/H264"])
        self.pc.addTransceiver("audio", direction="sendonly")
        self.channel = self.pc.createDataChannel("events", negotiated=negotiated,
                                                 id=0 if negotiated else None)
        self.channel.on("message", lambda msg: self.messages.put_nowait(json.loads(msg)))
        await self.pc.setLocalDescription(await self.pc.createOffer())
        transport = dict(type="webrtc", sdp=self.pc.localDescription.sdp)
        if negotiated:
            transport["dcid"] = 0
        session = {"type": "skydive", "context": "private", "model": "wrong",
                   "state_snapshot": {"revision": 0, "tasks": ["private"]}}
        if bootstrap:
            session["input"] = [{"type": "message", "role": "user", "content": [
                {"type": "input_text", "text": "color?"}]}]
        body = {"transport": transport, "session": session}
        response = await self.client.post(base + "/v1/connect", headers=self.headers, json=body)
        self.assertEqual(response.status, 200, await response.text())
        answer = await response.json()
        conflict = await self.client.post(base + "/v1/connect", headers=self.headers, json=body)
        self.assertEqual(conflict.status, 409)
        await self.pc.setRemoteDescription(RTCSessionDescription(
            type="answer", sdp=answer["transport"]["sdp"]))
        welcome = await asyncio.wait_for(self.messages.get(), 6)
        self.assertEqual(welcome["type"], "session.created")
        self.assertEqual(welcome["session"], dict(answer["session"], state_revision=0))

    async def verify_reply(self, model="other/vision"):
        event = await asyncio.wait_for(self.messages.get(), 10)
        self.assertEqual(event["type"], "computer.label.updated", event)
        self.assertEqual(event["title"], "green")
        body = self.calls.get_nowait()
        self.assertEqual(body["model"], model)
        self.assertFalse(body["store"])
        self.assertNotIn("private", json.dumps(body))
        text, image = body["input"][0]["content"]
        self.assertEqual(text["text"], "color?")
        jpeg = base64.b64decode(image["image_url"].split(",")[1])
        self.assertEqual(Image.open(io.BytesIO(jpeg)).size, (640, 480))

    async def test_changed_proxy_refuses_frame(self):
        self.pid = 12346
        await self.negotiate(True, True)
        event = await asyncio.wait_for(self.messages.get(), 5)
        self.assertEqual(event["type"], "error")
        self.assertTrue(self.calls.empty())

    async def test_bootstrap_h264(self):
        await self.negotiate(True, True)
        await self.verify_reply()

    async def test_append_and_duplicate(self):
        await self.negotiate(False, False)
        event = json.dumps({"type": "input.text.append", "event_id": "1", "text": "color?"})
        self.channel.send(event)
        self.channel.send(event)
        self.assertEqual((await asyncio.wait_for(self.messages.get(), 3))["type"], "input.accepted")
        await self.verify_reply()
        self.assertTrue(self.calls.empty())
        self.assertTrue(self.messages.empty())

    async def test_pointer_event(self):
        await self.start_engine(True)
        await self.negotiate(True, False)
        with patch.object(engine, "infer", return_value='{"action":"move","x":30,"y":42}'):
            self.channel.send(json.dumps({"type": "input.text.append", "event_id": "1", "text": "move"}))
            receipt = await asyncio.wait_for(self.messages.get(), 3)
            self.assertEqual(receipt["type"], "input.accepted")
            event = await asyncio.wait_for(self.messages.get(), 5)
        self.assertEqual(event["type"], "computer.commands")
        self.assertEqual(event["updates"][0]["command"], {"type": "move", "x": 30, "y": 42})

    async def test_cancellation(self):
        await self.negotiate(True, False)
        started = asyncio.Event()
        cancelled = asyncio.Event()

        async def blocked(*args):
            started.set()
            try:
                await asyncio.Future()
            finally:
                cancelled.set()

        with patch.object(engine, "infer", blocked):
            self.channel.send(json.dumps({"type": "input.text.append", "event_id": "1", "text": "go"}))
            await asyncio.wait_for(started.wait(), 5)
            self.channel.send(json.dumps({"type": "computer.input.nack"}))
            await asyncio.wait_for(cancelled.wait(), 3)
        self.assertEqual(self.messages.get_nowait()["type"], "input.accepted")
        self.assertTrue(self.messages.empty())

    @unittest.skipUnless(sys.platform in ("linux", "darwin", "win32") and shutil.which("bun"), "needs Bun")
    async def test_ocx_tls_to_private_worker(self):
        await self.cli_round_trip(follow=False)

    @unittest.skipUnless(sys.platform in ("linux", "darwin", "win32") and shutil.which("bun"), "needs Bun")
    async def test_ocx_live_switch_and_image(self):
        await self.cli_round_trip(follow=True)

    async def cli_round_trip(self, follow):
        # Use only the test's synthetic peer, local certificate and mock Responses server.
        root = Path(__file__).resolve().parents[2]
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        home = Path(directory.name)
        config, env, command = cli_home(home, self.proxy.port)

        async def run(*args, expected=0):
            task = await asyncio.to_thread(subprocess.run, [*command, *args], cwd=root, env=env,
                                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
            self.assertEqual(task.returncode, expected)
            return task.stdout.decode()

        if follow:
            choices = await run("list")
            self.assertIn("other/vision", choices)
            self.assertIn("next/eyes", choices)
            self.assertNotIn("other/text", choices)
            await run("set", "other/vision")
            await run("set", "other/text", expected=1)
            selection = config / "skydive-model.json"
            if sys.platform != "win32":
                self.assertEqual(selection.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(selection.read_text()), {"model": "other/vision"})
            image = home / "sample 한글.png"
            Image.new("RGB", (80, 60), "green").save(image)
            out = await run("ask", "--image", str(image), "무슨 색인가요?")
            self.assertEqual(out.strip(), "green")
            first = self.calls.get_nowait()
            self.assertEqual(first["model"], "other/vision")
            self.assertEqual(first["input"][0]["content"][0]["text"], "무슨 색인가요?")
            await run("ask", "--image", str(image), "--model", "next/eyes", "color?")
            self.assertEqual(self.calls.get_nowait()["model"], "next/eyes")
            self.assertEqual(json.loads(selection.read_text()), {"model": "other/vision"})

        key, cert, token = home / "key", home / "cert", home / "token"
        token.write_text(protocol.identifier() * 2)
        await asyncio.to_thread(make_certificate, key, cert)
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        proc = subprocess.Popen([
            *command, *(["--follow-model"] if follow else ["--model", "other/vision"]),
            "--port", str(port), "--token-file", str(token),
            "--key", str(key), "--cert", str(cert)], cwd=root, env=env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

        async def stop():
            if proc.returncode is None:
                proc.terminate()
                try:
                    await asyncio.to_thread(proc.wait, timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    await asyncio.to_thread(proc.wait, timeout=5)
            proc.stdout.close()

        self.addAsyncCleanup(stop)
        while True:
            line = await asyncio.wait_for(asyncio.to_thread(proc.stdout.readline), 40)
            if not line:
                self.fail("OpenCodex listener exited before readiness")
            if b"Skydive listener ready" in line:
                break
        context = ssl.create_default_context(cafile=str(cert))
        self.headers = {"Authorization": "Bearer " + token.read_text()}
        self.client = ClientSession(connector=TCPConnector(ssl=context, family=socket.AF_INET))
        self.addAsyncCleanup(self.client.close)
        base = f"https://localhost:{port}"
        denied = await self.client.post(base + "/v1/connect", json={})
        self.assertEqual(denied.status, 401)
        await self.negotiate(True, True, base + "/realtime/sd")
        await self.verify_reply()
        # Same peer, channel and listener. A peer-supplied model must never win.
        await run("set", "next/eyes")
        self.channel.send(json.dumps({"type": "input.text.append", "event_id": "2",
                                      "model": "wrong", "text": "color?"}))
        self.assertEqual((await asyncio.wait_for(self.messages.get(), 3))["type"], "input.accepted")
        await self.verify_reply("next/eyes" if follow else "other/vision")
        if follow:
            selection.write_text('{"model":false}', encoding="utf-8")
            self.channel.send(json.dumps({"type": "input.text.append", "event_id": "bad", "text": "color?"}))
            if sys.platform != "win32":
                self.assertEqual((await asyncio.wait_for(self.messages.get(), 3))["type"], "input.accepted")
            self.assertEqual((await asyncio.wait_for(self.messages.get(), 10))["error"]["code"], "model_unavailable")
            self.assertTrue(self.calls.empty())
            selection.unlink()
            self.channel.send(json.dumps({"type": "input.text.append", "event_id": "3", "text": "color?"}))
            if sys.platform != "win32":
                self.assertEqual((await asyncio.wait_for(self.messages.get(), 3))["type"], "input.accepted")
            failure = await asyncio.wait_for(self.messages.get(), 3)
            self.assertEqual(failure["error"]["code"], "model_unavailable")
            self.assertTrue(self.calls.empty())
        await self.client.close()
        await self.close_peer()
        await stop()
        # terminate() uses TerminateProcess on Windows. It does not deliver SIGTERM.
        self.assertEqual(proc.returncode, 1 if sys.platform == "win32" else 0)
