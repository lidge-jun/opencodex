"""One-shot answers for terminals and coding agents. Uses only a local mock proxy."""

import asyncio
import base64
import datetime
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from aiohttp import web
from aiohttp.test_utils import TestServer
from PIL import Image

import protocol
from test_engine import cli_home

ROOT = Path(__file__).resolve().parents[2]
LONG = "Toolbar:\n- 저장\n- 닫기\n" + "detail " * 200


def picture(kind="PNG", **options):
    data = io.BytesIO()
    Image.new("RGB", (80, 60), "green").save(data, format=kind, **options)
    return data.getvalue()


class AnswerTests(unittest.TestCase):
    def test_an_answer_keeps_its_length_lines_and_requested_format(self):
        self.assertEqual(protocol.answer_text(json.dumps({"answer": LONG})), LONG)
        self.assertEqual(protocol.answer_text("plain"), "plain")
        # A pointer reply stays text here. Only explicit control mode turns it into a command.
        for text in ('["save","close"]', '{"answer":["x"]}', '{"action":"click","x":1,"y":2}'):
            self.assertEqual(protocol.answer_text(text), text)
        for empty in ("", " ", '{"answer":" "}'):
            with self.assertRaises(ValueError):
                protocol.answer_text(empty)
        # Escapes make the wire text longer than the limit that applies to the answer itself.
        table = '{"id": "a", "n": "b"},\n' * 300
        self.assertGreater(len(json.dumps({"answer": table})), protocol.MAX_TEXT)
        self.assertEqual(protocol.answer_text(json.dumps({"answer": table})), table)
        for text in ("x" * 9000, json.dumps({"answer": "x" * 9000})):
            self.assertEqual(protocol.answer_text(text), "x" * protocol.MAX_TEXT + "\n[answer shortened]")
        self.assertEqual(len(protocol.reply_event(json.dumps({"answer": LONG}), (1, 1), (1, 1), 0, False, 1)["title"]), 240)

    def test_transparent_pixels_cannot_reappear_in_the_jpeg(self):
        white = protocol.screenshot(Image.new("RGB", (24, 24), "white"))
        for color in ("red", "blue"):
            for mode in ("RGBA", "LA", "P", "RGB"):
                with self.subTest(mode=mode, color=color):
                    source = Image.new("RGB", (24, 24), color).convert(mode)
                    if mode in ("RGBA", "LA"):
                        source.putalpha(0)
                    else:
                        source.info["transparency"] = source.getpixel((0, 0))
                    self.assertEqual(protocol.screenshot(source), white)
        opaque = Image.new("RGBA", (24, 24), "red")
        self.assertEqual(protocol.screenshot(opaque), protocol.screenshot(opaque.convert("RGB")))
        opaque.putalpha(128)
        self.assertEqual(protocol.screenshot(opaque), protocol.screenshot(Image.new("RGB", (24, 24), (255, 127, 127))))

    def test_only_a_one_shot_answer_asks_for_detail(self):
        sent = [protocol.request_body("m", "q", ((1, 1), "data:"), False, brief)["instructions"] for brief in (True, False)]
        self.assertIn('{"answer":"brief answer', sent[0])
        self.assertIn('{"answer":"complete answer', sent[1])


class WorkerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.calls = []
        self.status = 200
        self.text = json.dumps({"answer": LONG})
        self.stall = False
        self.received = asyncio.Event()
        self.disconnected = asyncio.Event()

        async def respond(request):
            self.calls.append(await request.json())
            if self.stall:
                self.received.set()
                # TestServer cancels the handler when the peer closes. Observe that
                # instead of writing a response to a worker that has already exited.
                try:
                    await asyncio.Future()
                finally:
                    self.disconnected.set()
            return web.json_response({"output_text": self.text}, status=self.status)

        async def health(_):
            return web.json_response(dict(service="opencodex", pid=12345, port=self.proxy.port, status="ok"))

        async def models(_):
            return web.json_response({"data": [{"id": "other/vision", "capabilities": {"supports_vision": True}}]})

        app = web.Application()
        app.router.add_get("/healthz", health)
        app.router.add_get("/v1/models", models)
        app.router.add_post("/v1/responses", respond)
        self.proxy = TestServer(app, host="127.0.0.1")
        await self.proxy.start_server()
        self.addAsyncCleanup(self.proxy.close)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        # Resolve a short Windows temp name. An allowed folder is matched by its spelling.
        self.home = Path(directory.name).resolve()

    async def worker(self, data, *extra, pid=12345, framed=False):
        source = ["--request-stdin"] if framed else ["--image-stdin", "질문"]
        proc = await asyncio.to_thread(subprocess.run, [
            sys.executable, "-B", "-E", "-s", str(Path(__file__).with_name("desktop.py")), "--json", "--model", "other/vision",
            "--proxy-port", str(self.proxy.port), "--proxy-pid", str(pid), *extra, *source],
            input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
        return proc.returncode, [json.loads(line) for line in proc.stdout.splitlines()]

    async def test_agent_question_and_image_share_bounded_stdin(self):
        question = '--screen\n"한글" ☃'
        line = json.dumps(question, ensure_ascii=False).encode() + b"\n"
        code, lines = await self.worker(line + picture(), framed=True)
        self.assertEqual((code, lines[-1]["status"]), (0, "answered"))
        self.assertEqual(self.calls.pop()["input"][0]["content"][0]["text"], question)
        for bad in (b'{}\n', b'"bad"', b'"' + b"a" * (protocol.MAX_TEXT + 1) + b'"\n'):
            self.assertEqual(await self.worker(bad + picture(), framed=True),
                             (1, [{"status": "not_sent", "reason": "image_unusable"}]))
        self.assertEqual(self.calls, [])

    async def test_every_failure_says_whether_the_image_left(self):
        self.text = json.dumps({"answer": "가\"" * 2500})
        code, lines = await self.worker(picture("JPEG", comment=b"private-note"))
        self.assertEqual((code, lines), (0, [{"status": "sending"}, {"status": "answered", "answer": "가\"" * 2500}]))
        request = self.calls.pop()
        self.assertIn("complete answer", request["instructions"])
        sent = base64.b64decode(request["input"][0]["content"][1]["image_url"].split(",")[1])
        self.assertEqual(Image.open(io.BytesIO(sent)).size, (80, 60))
        self.assertNotIn(b"private-note", sent)

        # A file that is no plain raster image never leaves, whatever its name says.
        for data in (b"", b"API_KEY=secret", picture("TIFF"), b"%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 9 9\n",
                     picture() + b"\0" * 20 * 1024 * 1024):
            self.assertEqual(await self.worker(data), (1, [{"status": "not_sent", "reason": "image_unusable"}]))
        self.assertEqual(await self.worker(picture(), pid=1), (1, [{"status": "not_sent", "reason": "proxy_unavailable"}]))
        self.assertEqual(self.calls, [])

        self.status = 429
        self.assertEqual((await self.worker(picture()))[1][-1], {"status": "unconfirmed", "reason": "http_429"})
        self.status, self.text = 200, ""
        self.assertEqual((await self.worker(picture()))[1][-1], {"status": "unconfirmed", "reason": "no_usable_answer"})
        self.assertEqual(len(self.calls), 2)
        self.stall = True
        self.assertEqual((await self.worker(picture(), "--timeout", "1"))[1][-1], {"status": "unconfirmed", "reason": "timeout"})
        await asyncio.wait_for(self.disconnected.wait(), 5)
        self.assertEqual(len(self.calls), 3)

    async def test_json_output_cannot_enable_control(self):
        code, lines = await self.worker(picture(), "--control")
        self.assertEqual((code, lines, self.calls), (2, [], []))

    @unittest.skipUnless(shutil.which("bun"), "needs Bun")
    async def test_ocx_json_and_agent_tool(self):
        config, env, command = cli_home(self.home, self.proxy.port)
        shots = self.home / "shots 화면"
        shots.mkdir()
        (shots / "a.png").write_bytes(picture())

        async def ask(*args, text=False):
            task = await asyncio.to_thread(subprocess.run, [*command, "ask", *([] if text else ["--json"]), *args], cwd=ROOT,
                                           env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=40)
            return task.returncode, task.stdout.decode() if text else json.loads(task.stdout)

        # An interpreter that the system refuses to start is still a definite answer for a script.
        broken = self.home / "broken"
        python = broken / ".venv" / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
        python.parent.mkdir(parents=True)
        for file in (python, broken / "desktop.py"):
            file.write_text("not a program")
        self.assertEqual(await ask("--image", str(shots / "a.png"), "--model", "m", "--worker-dir", str(broken), "무엇?"),
                         (1, {"status": "not_sent", "model": "m", "reason": "worker_failed"}))
        self.assertEqual(await ask("--image", str(shots / "a.png"), "--model", "other/vision", "무엇?"),
                         (0, {"status": "answered", "model": "other/vision", "answer": LONG}))
        self.assertEqual(await ask("--image", str(shots / "a.png"), "--model", "other/vision", "무엇?", text=True), (0, LONG + "\n"))
        self.assertEqual(await ask("--image", str(shots / "a.png"), "무엇?"),
                         (1, {"status": "not_sent", "reason": "model_not_selected"}))
        self.assertEqual(len(self.calls), 2)

        proc = await asyncio.create_subprocess_exec(*command, "mcp", "--root", str(shots), cwd=ROOT, env=env,
                                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

        async def send(**message):
            proc.stdin.write(json.dumps(dict(jsonrpc="2.0", **message)).encode() + b"\n")
            await proc.stdin.drain()

        async def reply(number):
            message = json.loads(await asyncio.wait_for(proc.stdout.readline(), 40))
            self.assertEqual(message["id"], number)
            result = message["result"]
            return result if "content" not in result else (result["isError"], json.loads(result["content"][0]["text"]))

        question = '--screen\n무슨 "화면"인가요?'

        async def tool(number, **extra):
            await send(id=number, method="tools/call", params=dict(name="skydive_ask", arguments=dict(
                image_path=str(shots / "a.png"), question=question, **extra)))

        try:
            await send(id=1, method="initialize", params=dict(
                protocolVersion="2025-06-18", capabilities={}, clientInfo=dict(name="test", version="1")))
            self.assertEqual((await reply(1))["serverInfo"]["name"], "opencodex-skydive")
            await send(method="notifications/initialized")
            await tool(2)
            self.assertEqual(await reply(2), (True, dict(status="not_sent", reason="model_not_selected",
                                                       image_modified_at=self.modified(shots / "a.png"))))
            # The operator selects a model while the agent stays connected. A model named by the agent never wins.
            await self.select(command, env)
            await tool(3, model="agent/choice")
            failed, answer = await reply(3)
            self.assertEqual((failed, answer["status"], answer["model"], answer["answer"]), (False, "answered", "other/vision", LONG))
            self.assertEqual(self.calls[-1]["model"], "other/vision")
            self.assertEqual(self.calls[-1]["input"][0]["content"][0]["text"], question)

            # Closing the client while the provider still works must end the host and its worker.
            self.stall = True
            await tool(4)
            await asyncio.wait_for(self.received.wait(), 40)
            proc.stdin.close()
            self.assertEqual(await asyncio.wait_for(proc.wait(), 10), 0)
            await asyncio.wait_for(self.disconnected.wait(), 5)
            self.assertEqual(len(self.calls), 4)
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()

    def modified(self, path):
        stamp = datetime.datetime.fromtimestamp(path.stat().st_mtime_ns // 1_000_000 / 1000, datetime.timezone.utc)
        return stamp.isoformat(timespec="milliseconds").replace("+00:00", "Z")

    async def select(self, command, env):
        task = await asyncio.to_thread(subprocess.run, [*command, "set", "other/vision"], cwd=ROOT, env=env,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=40)
        self.assertEqual(task.returncode, 0, task.stderr.decode())


if __name__ == "__main__":
    unittest.main()
