import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import x11_drag


class DragTest(unittest.TestCase):
    def setUp(self):
        self.args = {"start_x": 10, "start_y": 20, "end_x": 261, "end_y": 282}
        self.env = {"DISPLAY": ":191", "XAUTHORITY": "/tmp/rb-x11-test/Xauthority",
                    "XDG_SESSION_TYPE": "x11"}
        self.xdotool = Path("/test/bin/xdotool")
        self.verify = Mock()
        self.geometry = subprocess.CompletedProcess("xdotool", 0, stdout="1280 720\n")

    def test_press_motion_release(self):
        execute = Mock(side_effect=[self.geometry, None, None])
        x11_drag.drag(self.args, self.xdotool, self.env, self.verify, execute)
        move = execute.call_args_list[1].args[0]
        self.assertEqual(move[1:6], ["mousemove", "10", "20", "mousedown", "1"])
        self.assertEqual(move[-5:], ["mousemove", "261", "282", "sleep", "0.018"])
        self.assertEqual(execute.call_args.args[0], [self.xdotool, "mouseup", "1"])
        self.assertIs(execute.call_args.kwargs["env"], self.env)
        self.verify.assert_called_once()

    def test_mouseup_on_failure_or_shutdown(self):
        for error in (subprocess.CalledProcessError(1, "xdotool"), SystemExit(1)):
            with self.subTest(error=type(error)):
                execute = Mock(side_effect=[self.geometry, error, None])
                with self.assertRaises(type(error)):
                    x11_drag.drag(self.args, self.xdotool, self.env, self.verify, execute)
                self.assertEqual(execute.call_args.args[0], [self.xdotool, "mouseup", "1"])
                self.assertIs(execute.call_args.kwargs["env"], self.env)

    def test_only_reads_geometry_when_coordinates_are_invalid(self):
        for right in (1280, True, 10.1):
            with self.subTest(right=right):
                execute = Mock(return_value=self.geometry)
                with self.assertRaises(ValueError):
                    x11_drag.drag({**self.args, "end_x": right}, self.xdotool, self.env,
                                  self.verify, execute)
                self.assertEqual(execute.call_count, 1)
                self.assertEqual(execute.call_args.args[0], [self.xdotool, "getdisplaygeometry"])

    def test_only_reads_geometry_when_lease_expires(self):
        execute = Mock(return_value=self.geometry)
        self.verify.side_effect = RuntimeError("lease expired")
        with self.assertRaisesRegex(RuntimeError, "lease expired"):
            x11_drag.drag(self.args, self.xdotool, self.env, self.verify, execute)
        self.assertEqual(execute.call_count, 1)
        self.assertEqual(execute.call_args.args[0], [self.xdotool, "getdisplaygeometry"])

    def test_rejects_physical_or_wayland_display_and_other_authority(self):
        for changed in ({"DISPLAY": ":0"}, {"WAYLAND_DISPLAY": "wayland-0"},
                        {"XAUTHORITY": "/tmp/rb-x11-other/Xauthority"}):
            with self.subTest(changed=changed):
                with self.assertRaisesRegex(RuntimeError, "private X11 lease"):
                    x11_drag.check_scope({**self.env, **changed}, self.env, [":191"])

    @unittest.skipUnless(os.name == "posix", "uses Unix authority file ownership")
    def test_authority_must_be_private_and_canonical(self):
        with tempfile.TemporaryDirectory(prefix="rb-x11-", dir="/tmp") as root:
            authority = Path(root) / "Xauthority"
            env = {**self.env, "XAUTHORITY": str(authority)}
            authority.touch(mode=0o600)
            x11_drag.check_scope(env, env, [":191"])
            authority.chmod(0o644)
            with self.assertRaisesRegex(RuntimeError, "X11 authority"):
                x11_drag.check_scope(env, env, [":191"])
            other = authority.with_name("other")
            authority.rename(other)
            other.chmod(0o600)
            authority.symlink_to(other)
            with self.assertRaisesRegex(RuntimeError, "X11 authority"):
                x11_drag.check_scope(env, env, [":191"])

    def test_regular_jsonrpc_is_forwarded_and_only_drag_is_intercepted(self):
        other = [b'{"id":1,"method":"initialize"}',
                 b'{"id":2,"method":"tools/call","params":{"name":"click"}}',
                 b'{"method":"notifications/initialized"}']
        drag = json.dumps({"id": 3, "method": "tools/call",
                           "params": {"name": "drag", "arguments": self.args}}).encode()
        packet = b"\n".join([*other, drag, b""])
        response = b'{"id":1,"result":{}}\n'
        requests, responses = 10, 11
        driver = SimpleNamespace(stdin=io.BytesIO(), stdout=Mock(fileno=Mock(return_value=responses)))
        input_stream = Mock(fileno=Mock(return_value=requests))
        output = io.BytesIO()
        ready = [([fd], [], []) for fd in (requests, responses, requests, responses, responses)]
        with (
            patch.object(x11_drag, "drag") as execute,
            patch.object(x11_drag.select, "select", side_effect=ready),
            patch.object(x11_drag.os, "read",
                         side_effect=[packet[:87], response[:8], packet[87:], response[8:], b""]),
        ):
            x11_drag.relay(input_stream, output, driver,
                           self.xdotool, self.env, self.verify)
        self.assertEqual(driver.stdin.getvalue().splitlines(), other)
        result, forwarded = output.getvalue().splitlines()
        self.assertEqual(forwarded + b"\n", response)
        self.assertEqual(json.loads(result)["id"], 3)
        self.assertEqual(self.verify.call_count, 4)
        execute.assert_called_once_with(self.args, self.xdotool, self.env, self.verify)


if __name__ == "__main__":
    unittest.main()
