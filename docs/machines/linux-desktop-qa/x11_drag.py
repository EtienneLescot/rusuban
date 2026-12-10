"""Relay the Vivo desktop MCP, using XTEST for drag on its private display."""

import json
import os
from pathlib import Path
import re
import select
import subprocess

AUTHORITY = re.compile(r"/tmp/rb-x11-[A-Za-z0-9_-]+/Xauthority\Z")
COORDINATES = ("start_x", "start_y", "end_x", "end_y")
SCOPE_KEYS = ("DISPLAY", "XAUTHORITY", "XDG_SESSION_TYPE")


def check_scope(env, declared, displays):
    if (
        env.get("DISPLAY") not in displays
        or env.get("XDG_SESSION_TYPE") != "x11"
        or env.get("WAYLAND_DISPLAY")
        or any(env.get(key) != declared.get(key) for key in SCOPE_KEYS)
        or not AUTHORITY.fullmatch(env.get("XAUTHORITY", ""))
    ):
        raise RuntimeError("drag requires the authenticated private X11 lease")
    authority = Path(env["XAUTHORITY"])
    info = authority.stat()
    if (
        not authority.is_file()
        or authority.resolve(strict=True) != authority
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        raise RuntimeError("the private X11 authority is unavailable")


def drag_commands(arguments, width, height):
    if not isinstance(arguments, dict) or set(arguments) != set(COORDINATES):
        raise ValueError("drag requires four screen coordinates")
    start_x, start_y, end_x, end_y = (arguments[key] for key in COORDINATES)
    if any(type(value) is not int for value in arguments.values()):
        raise ValueError("drag coordinates must be integers")
    if not (
        0 <= start_x < width and 0 <= end_x < width
        and 0 <= start_y < height and 0 <= end_y < height
    ):
        raise ValueError("drag coordinates are outside the leased X11 display")
    if start_x == end_x and start_y == end_y:
        raise ValueError("drag requires distinct start and end coordinates")

    commands = ["mousemove", str(start_x), str(start_y), "mousedown", "1", "sleep", "0.05"]
    for step in range(1, 13):
        x = round(start_x + (end_x - start_x) * step / 12)
        y = round(start_y + (end_y - start_y) * step / 12)
        commands.extend(("mousemove", str(x), str(y), "sleep", "0.018"))
    return commands


def drag(arguments, xdotool, env, verify_lease, execute=subprocess.run):
    geometry = execute(
        [xdotool, "getdisplaygeometry"], check=True, timeout=1, env=env,
        capture_output=True, text=True,
    )
    width, height = (int(value) for value in geometry.stdout.split())
    commands = drag_commands(arguments, width, height)
    verify_lease()
    try:
        execute([xdotool, *commands], check=True, timeout=2, env=env, capture_output=True)
    finally:
        # A failed or interrupted motion may have already sent the press.
        execute([xdotool, "mouseup", "1"], check=True, timeout=1, env=env, capture_output=True)


def read_drag(line):
    try:
        request = json.loads(line)
    except ValueError:
        return None
    if (
        isinstance(request, dict)
        and "id" in request
        and request.get("method") == "tools/call"
        and isinstance(request.get("params"), dict)
        and request["params"].get("name") == "drag"
    ):
        return request
    return None


def respond(request, xdotool, env, verify_lease):
    try:
        drag(request["params"].get("arguments"), xdotool, env, verify_lease)
        result = {"action": "drag", "ok": True, "backend": "X11 XTEST"}
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        result = {"action": "drag", "ok": False, "error": str(error)}
    return {
        "jsonrpc": "2.0",
        "id": request["id"],
        "result": {
            "content": [{"type": "text", "text": json.dumps(result)}],
            "structuredContent": result,
            "isError": not result["ok"],
        },
    }


def relay(input_stream, output_stream, driver, xdotool, env, verify_lease):
    requests = input_stream.fileno()
    responses = driver.stdout.fileno()
    pending_requests = b""
    pending_responses = b""
    while True:
        readable, _, _ = select.select([requests, responses], [], [])
        if responses in readable:
            data = os.read(responses, 64 * 1024)
            if not data:
                return
            complete, newline, pending_responses = (pending_responses + data).rpartition(b"\n")
            if newline:
                output_stream.write(complete + newline)
                output_stream.flush()
        if requests in readable:
            data = os.read(requests, 64 * 1024)
            if not data:
                return
            *lines, pending_requests = (pending_requests + data).split(b"\n")
            for line in lines:
                verify_lease()
                request = read_drag(line)
                if request is None:
                    driver.stdin.write(line + b"\n")
                    driver.stdin.flush()
                else:
                    response = respond(request, xdotool, env, verify_lease)
                    output_stream.write(json.dumps(response).encode("utf-8") + b"\n")
                    output_stream.flush()
