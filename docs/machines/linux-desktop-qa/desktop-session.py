#!/usr/bin/env python3
"""Lease-bound computer-use for a private X11 desktop on the Vivo worker."""
import fcntl
import json
import os
from datetime import datetime, timezone
from pathlib import Path
import pwd
import re
import secrets
import select
import signal
import subprocess
import sys
import tempfile
import time

import x11_drag

DESKTOP = Path.home() / "rusuban" / "desktop-qa"
LEASE = DESKTOP.parent / ".lease" / "lease.json"
RUN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\Z")
DISPLAYS = range(191, 241)
XVFB = "/nix/store/l6m31fblckwsq4nbqpcwq23zhw8alga2-xvfb-21.1.25/bin/Xvfb"
XDOTOOL = "/nix/store/dax3zzrrab4fl3hygxdnfhsw6hq3kw58-xdotool-4.20260303.1/bin"
DRIVER = DESKTOP / "computer-use-linux-0.7.16"
ENV_KEYS = (
    "DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME", "XDG_STATE_HOME", "DBUS_SESSION_BUS_ADDRESS",
    "XDG_SESSION_TYPE", "GDK_BACKEND", "LIBGL_ALWAYS_SOFTWARE",
    "GIO_USE_VFS", "GIO_USE_VOLUME_MONITOR", "GVFS_DISABLE_FUSE",
)


def verify_run(run):
    if pwd.getpwuid(os.getuid()).pw_name != "rusuban" or not RUN.fullmatch(run):
        raise RuntimeError("expected a valid run on the dedicated Rusuban account")
    lease = json.loads(LEASE.read_text(encoding="utf-8"))
    expires = datetime.fromisoformat(lease["expires"].replace("Z", "+00:00"))
    if (lease["machine"], lease["project"], lease["run"]) != ("vivobook", "openscreen", run):
        raise RuntimeError("the OpenScreen run does not hold the Vivo lease")
    if expires <= datetime.now(timezone.utc):
        raise RuntimeError("the Vivo lease has expired")


def stop(process, *, group=False):
    if process.poll() is not None:
        return
    try:
        if group:
            os.killpg(process.pid, signal.SIGTERM)
        else:
            process.terminate()
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            if group:
                os.killpg(process.pid, signal.SIGKILL)
            else:
                process.kill()
            process.wait(timeout=2)
    except ProcessLookupError:
        pass


def wait_with_lease(process, run):
    while process.poll() is None:
        time.sleep(0.25)
        if process.poll() is None:
            verify_run(run)
    return process.returncode


def display_for_run():
    for number in DISPLAYS:
        if not Path(f"/tmp/.X{number}-lock").exists() and not Path(f"/tmp/.X11-unix/X{number}").is_socket():
            return f":{number}"
    raise RuntimeError("no disposable X11 display is available")


def session_env(root, display):
    env = dict(os.environ)
    env.pop("WAYLAND_DISPLAY", None)
    env.pop("XDG_CURRENT_DESKTOP", None)
    env.pop("XDG_SESSION_DESKTOP", None)
    env.pop("DESKTOP_SESSION", None)
    env.pop("DBUS_SESSION_BUS_ADDRESS", None)
    env.pop("DBUS_STARTER_ADDRESS", None)
    env.pop("DBUS_STARTER_BUS_TYPE", None)
    env.update(
        DISPLAY=display,
        XAUTHORITY=str(root / "Xauthority"),
        XDG_RUNTIME_DIR=str(root / "run"),
        XDG_CONFIG_HOME=str(root / "config"),
        XDG_CACHE_HOME=str(root / "cache"),
        XDG_STATE_HOME=str(root / "state"),
        XDG_SESSION_TYPE="x11",
        GDK_BACKEND="x11",
        LIBGL_ALWAYS_SOFTWARE="1",
        GIO_USE_VFS="local", GIO_USE_VOLUME_MONITOR="unix", GVFS_DISABLE_FUSE="1",
        PATH=f"{XDOTOOL}:{env.get('PATH', '/usr/bin:/bin')}",
    )
    for key in ("XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"):
        Path(env[key]).mkdir(mode=0o700)
    Path(env["XAUTHORITY"]).touch(mode=0o600)
    subprocess.run(
        ["/usr/bin/xauth", "-f", env["XAUTHORITY"], "add", display, "MIT-MAGIC-COOKIE-1", secrets.token_hex(16)],
        check=True,
        stdout=subprocess.DEVNULL,
        env=env,
    )
    return env


def run_desktop(run, manifest):
    with tempfile.TemporaryDirectory(prefix="rb-x11-", dir="/tmp") as directory:
        root = Path(directory)
        env = session_env(root, display_for_run())
        xvfb = subprocess.Popen(
            [XVFB, env["DISPLAY"], "-screen", "0", "1280x720x24", "-auth", env["XAUTHORITY"], "-nolisten", "tcp"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, env=env,
        )
        bus = tool = None
        try:
            for _ in range(20):
                if xvfb.poll() is not None:
                    raise RuntimeError("Xvfb exited before opening its display")
                if subprocess.run(
                    ["/usr/bin/xwininfo", "-root"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env,
                ).returncode == 0:
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError("Xvfb did not open its isolated display")
            bus = subprocess.Popen(
                ["/usr/bin/dbus-daemon", "--session", "--nofork", "--nopidfile", "--print-address=1"],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True, env=env,
            )
            if not select.select([bus.stdout], [], [], 5)[0]:
                raise RuntimeError("the private desktop session bus did not start")
            address = bus.stdout.readline().strip()
            if not address.startswith("unix:"):
                raise RuntimeError("the private desktop session bus has no local address")
            env["DBUS_SESSION_BUS_ADDRESS"] = address
            verify_run(run)
            pending = manifest.with_suffix(".pending")
            with pending.open("w", encoding="utf-8") as file:
                json.dump({"env": {key: env[key] for key in ENV_KEYS}}, file)
            pending.replace(manifest)
            tool = subprocess.Popen([sys.executable, __file__, "mcp-driver", run], env=env)
            return wait_with_lease(tool, run)
        finally:
            manifest.unlink(missing_ok=True)
            manifest.with_suffix(".pending").unlink(missing_ok=True)
            for process in (tool, bus, xvfb):
                if process is not None:
                    stop(process)


def launch_app(run, manifest, command):
    data = json.loads(manifest.read_text(encoding="utf-8"))
    env = dict(os.environ)
    env.pop("WAYLAND_DISPLAY", None)
    env.update({key: data["env"][key] for key in ENV_KEYS})
    verify_run(run)
    app = subprocess.Popen(command, env=env, start_new_session=True)
    try:
        while app.poll() is None:
            time.sleep(0.25)
            verify_run(run)
            if not manifest.is_file():
                raise RuntimeError("the Vivo desktop session has ended")
        return app.returncode
    finally:
        stop(app, group=True)


def run_driver(run, manifest):
    env = dict(os.environ)
    declared = json.loads(manifest.read_text(encoding="utf-8"))["env"]
    x11_drag.check_scope(env, declared, [f":{number}" for number in DISPLAYS])
    with subprocess.Popen(
        [DRIVER, "mcp"], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
    ) as driver:
        try:
            x11_drag.relay(
                sys.stdin.buffer, sys.stdout.buffer, driver, Path(XDOTOOL) / "xdotool", env,
                lambda: verify_run(run),
            )
        finally:
            stop(driver)
    return 0


def stop_on_signal(_signum, _frame):
    raise SystemExit(1)


def main():
    os.umask(0o077)
    for name in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(name, stop_on_signal)
    if len(sys.argv) < 3:
        raise RuntimeError("usage: desktop-session.py mcp RUN | app RUN COMMAND [ARG…]")
    mode, run, *args = sys.argv[1:]
    verify_run(run)
    states = DESKTOP / "sessions"
    states.mkdir(mode=0o700, exist_ok=True)
    manifest = states / f"{run}.json"
    if mode == "mcp" and not args:
        with (states / f"{run}.lock").open("a", encoding="utf-8") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            manifest.unlink(missing_ok=True)
            return run_desktop(run, manifest)
    if mode == "app" and args:
        return launch_app(run, manifest, args)
    if mode == "mcp-driver" and not args:
        return run_driver(run, manifest)
    raise RuntimeError("usage: desktop-session.py mcp RUN | app RUN COMMAND [ARG…]")


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError) as error:
        print(f"Vivo computer-use: {error}", file=sys.stderr)
        sys.exit(1)
