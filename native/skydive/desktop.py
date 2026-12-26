"""One explicit screen or image request, independent of Skydive engine settings."""

import argparse
import asyncio
import ctypes
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time

from PIL import Image, ImageChops

from engine import infer, MAX_REPLY, ProxyRefused
import protocol

MAX_IMAGE = 20 * 1024 * 1024
# Raster decoders only. Pillow's EPS reader would start an external interpreter.
FORMATS = ("PNG", "JPEG", "WEBP", "GIF", "BMP")


def capture():
    if sys.platform == "win32":
        from PIL import ImageGrab
        # This is an explicit one-shot request. No clipboard or capture file.
        return ImageGrab.grab(all_screens=False).convert("RGB")
    # The system capture utility respects the terminal's Screen Recording permission.
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder, "screen.png")
        subprocess.run(["/usr/sbin/screencapture", "-x", "-m", "-t", "png", str(path)],
                       check=True, timeout=10)
        with Image.open(path) as image:
            return image.convert("RGB")


def same_target(before, after, point):
    if before.size != after.size:
        return False
    x, y = point
    box = (max(x - 60, 0), max(y - 60, 0), min(x + 60, before.width), min(y + 60, before.height))
    return ImageChops.difference(before.crop(box), after.crop(box)).getbbox() is None


class Point(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]


class Rect(ctypes.Structure):
    _fields_ = [("origin", Point), ("size", Point)]


def pointer(action, point, size):
    # Quartz expects display points, while a Retina capture is in physical pixels.
    cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
    cg.CGDisplayBounds.argtypes = [ctypes.c_uint32]
    cg.CGDisplayBounds.restype = Rect
    cg.CGMainDisplayID.restype = ctypes.c_uint32
    bounds = cg.CGDisplayBounds(cg.CGMainDisplayID())
    where = Point(bounds.origin.x + point[0] * bounds.size.x / size[0],
                  bounds.origin.y + point[1] * bounds.size.y / size[1])
    cg.CGPreflightPostEventAccess.restype = ctypes.c_bool
    if not cg.CGPreflightPostEventAccess():
        raise RuntimeError("Accessibility permission is required for pointer control.")
    cg.CGEventCreateMouseEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, Point, ctypes.c_uint32]
    cg.CGEventCreateMouseEvent.restype = ctypes.c_void_p
    cg.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
    cg.CGEventPost.restype = None
    cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    cf.CFRelease.argtypes = [ctypes.c_void_p]
    cf.CFRelease.restype = None
    # Prepare the full click before posting its down event.
    events = []
    try:
        for kind in {"move": (5,), "click": (1, 2)}[action]:
            event = cg.CGEventCreateMouseEvent(None, kind, where, 0)
            if not event:
                raise RuntimeError("Could not create mouse event.")
            events.append(event)
        for event in events:
            cg.CGEventPost(0, event)
    finally:
        for event in events:
            cf.CFRelease(event)


def confirm(command, frame, started):
    action = command["type"]
    point = (command["x"], command["y"])
    if not sys.stdin.isatty() or input(f"{action} at {point} pixels? Type {action} to approve: ") != action:
        return False
    if time.monotonic() - started > 30 or not same_target(frame, capture(), point):
        raise RuntimeError("Target expired or changed. Request a new action.")
    pointer(action, point, frame.size)
    return True


def load(args):
    if args.screen:
        return capture()
    source = args.image
    if args.image_stdin:
        data = sys.stdin.buffer.read(MAX_IMAGE + 1)
        if len(data) > MAX_IMAGE:
            raise ValueError("image too large")
        source = io.BytesIO(data)
    with Image.open(source, formats=FORMATS if args.image_stdin else None) as image:
        if image.width * image.height > 16_777_216:
            raise ValueError("image too large")
        return image.copy()


def emit(**message):
    # ASCII JSON lines survive any console code page and cannot carry a raw control character.
    print(json.dumps(message), flush=True)


async def report(args):
    """Tell the parent what is known. Only an answer or a request that never left is certain."""
    stage = "image_unusable" if not args.screen else "screen_unavailable"

    def sending():
        nonlocal stage
        stage = None
        emit(status="sending")

    try:
        if args.request_stdin:
            # One UTF-8 JSON string line, then bounded raster bytes on the same pipe.
            line = sys.stdin.buffer.readline(6 * protocol.MAX_TEXT + 4)
            if not line.endswith(b"\n"):
                raise ValueError("invalid request header")
            args.prompt = protocol.validate_text(json.loads(line.decode("utf-8")))
            if "\0" in args.prompt:
                raise ValueError("invalid question")
        picture = protocol.screenshot(load(args))
        body = protocol.request_body(args.model, protocol.validate_text(args.prompt), picture, False, brief=False)
        stage = "proxy_unavailable"
        reply = await infer(args.proxy_port, body, args.proxy_pid, sending, args.timeout, MAX_REPLY)
        answer = protocol.answer_text(reply)
    except Exception as exc:
        if stage:
            emit(status="not_sent", reason=stage)
        elif isinstance(exc, ProxyRefused):
            emit(status="unconfirmed", reason=f"http_{exc.status}")
        else:
            emit(status="unconfirmed", reason="timeout" if isinstance(exc, asyncio.TimeoutError) else "no_usable_answer")
        return 1
    emit(status="answered", answer=answer)
    return 0


async def run(args):
    frame = load(args)
    started = time.monotonic()
    picture = protocol.screenshot(frame)
    body = protocol.request_body(args.model, protocol.validate_text(args.prompt), picture, args.control)
    reply = await infer(args.proxy_port, body, args.proxy_pid)
    event = protocol.reply_event(reply, picture[0], frame.size, protocol.ntp_ms(), args.control, 1)
    if event["type"] == "computer.label.updated":
        print("".join(c for c in event["title"] if c.isprintable()))
    else:
        cmd = event["updates"][0]["command"]
        print("Submitted." if confirm(cmd, frame, started) else "Cancelled.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True, help="OpenCodex vision model selector")
    parser.add_argument("--proxy-port", type=int, default=10100)
    parser.add_argument("--proxy-pid", type=int, help="Expected local OpenCodex process")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--image", type=Path, help="Send only this saved image")
    group.add_argument("--image-stdin", action="store_true", help="Send only the image bytes on standard input")
    group.add_argument("--request-stdin", action="store_true", help=argparse.SUPPRESS)
    group.add_argument("--screen", action="store_true", help="Send one primary-display screenshot")
    parser.add_argument("--control", action="store_true", help="Offer one confirmed move or click")
    parser.add_argument("--json", action="store_true", help="Report the full answer or a failure stage as JSON lines")
    parser.add_argument("--timeout", type=int, default=35, help="Seconds to wait for a --json answer")
    parser.add_argument("prompt", nargs="?")
    args = parser.parse_args()
    if args.request_stdin:
        if not args.json or args.prompt is not None:
            parser.error("--request-stdin requires --json and no positional prompt")
        args.image_stdin = True
    elif args.prompt is None:
        parser.error("a prompt is required")
    if args.control and not args.screen:
        parser.error("--control requires --screen")
    if args.control and args.json:
        parser.error("--control needs the interactive output")
    if args.screen and sys.platform not in ("darwin", "win32"):
        parser.error("--screen requires macOS or Windows")
    if args.control and sys.platform != "darwin":
        parser.error("Local pointer control requires macOS")
    if not args.model.strip() or not 1 <= args.proxy_port <= 65535 or not 1 <= args.timeout <= 600:
        parser.error("Invalid model, port or timeout.")
    if args.json:
        sys.exit(asyncio.run(report(args)))
    try:
        asyncio.run(run(args))
    except RuntimeError as exc:
        parser.exit(1, f"{exc}\n")
    except (KeyboardInterrupt, EOFError):
        parser.exit(1, "Cancelled.\n")
    except Exception:
        parser.exit(1, "Check the image, screen permission, OpenCodex port and vision model.\n")


if __name__ == "__main__":
    main()
