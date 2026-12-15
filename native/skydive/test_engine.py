"""Offline interoperability checks. No real screen, input device or account."""

import asyncio
import base64
import io
import json
import time
import unittest
import os
from pathlib import Path
import shutil
import socket
import ssl
import sys
import tempfile
from unittest.mock import patch

from aiohttp import ClientSession, TCPConnector, web
from aiohttp.test_utils import TestClient, TestServer
from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription, VideoStreamTrack, RTCRtpSender
from PIL import Image

import desktop
import engine
import protocol


class ProtocolTests(unittest.TestCase):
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


class WebRTCTests(unittest.IsolatedAsyncioTestCase):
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
        self.addAsyncCleanup(self.pc.close)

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

    async def verify_reply(self):
        event = await asyncio.wait_for(self.messages.get(), 10)
        self.assertEqual(event["type"], "computer.label.updated", event)
        self.assertEqual(event["title"], "green")
        body = self.calls.get_nowait()
        self.assertEqual(body["model"], "other/vision")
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

    @unittest.skipUnless(sys.platform == "darwin" and shutil.which("bun"), "needs macOS and Bun")
    async def test_ocx_tls_to_private_worker(self):
        # Use only the test's synthetic peer, local certificate and mock Responses server.
        root = Path(__file__).resolve().parents[2]
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        home = Path(directory.name)
        config = home / "ocx"
        config.mkdir()
        (home / "codex").mkdir()
        (config / "config.json").write_text(json.dumps({
            "port": self.proxy.port, "hostname": "127.0.0.1", "codexAutoStart": False,
            "clientIntegrations": {"codex": False}, "defaultProvider": "other",
            "providers": {"other": {"adapter": "openai-chat", "baseUrl": f"http://127.0.0.1:{self.proxy.port}/v1",
                                      "models": ["vision"], "liveModels": False, "allowPrivateNetwork": True}},
        }))
        key, cert, token = home / "key", home / "cert", home / "token"
        token.write_text(protocol.identifier() * 2)
        openssl_config = home / "openssl.cnf"
        openssl_config.write_text("[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=DNS:localhost\n")
        generation = await asyncio.create_subprocess_exec(
            "/usr/bin/openssl", "req", "-config", str(openssl_config), "-new", "-newkey", "rsa:2048",
            "-x509", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", str(key), "-out", str(cert),
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        self.assertEqual(await generation.wait(), 0)
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        proc = await asyncio.create_subprocess_exec(
            shutil.which("bun"), "--no-env-file", "src/cli/index.ts", "chatgpt", "skydive",
            "--model", "other/vision", "--port", str(port), "--token-file", str(token),
            "--key", str(key), "--cert", str(cert), cwd=root,
            env={"HOME": str(home), "PATH": os.environ["PATH"], "OPENCODEX_HOME": str(config),
                 "CODEX_HOME": str(home / "codex"), "TMPDIR": str(home), "CI": "1"},
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)

        async def stop():
            if proc.returncode is None:
                proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), 5)
                except asyncio.TimeoutError:
                    proc.kill()
                    await proc.wait()

        self.addAsyncCleanup(stop)
        while True:
            line = await asyncio.wait_for(proc.stdout.readline(), 40)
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
        await self.client.close()
        await self.pc.close()
        await stop()
        self.assertEqual(proc.returncode, 0)
