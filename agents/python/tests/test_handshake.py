"""A live handshake against the real TypeScript IPC server (test/support/handshake-server.ts)."""

import json
import os
import shutil
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, os.path.join(REPO, "agents", "python"))

from varpane_agent.protocol import (  # noqa: E402
    PROTOCOL_VERSION, Connection, ConnectionClosed, HandshakeRejected, handshake, make_hello,
)

NODE = shutil.which("node")


@unittest.skipIf(NODE is None, "node is not on PATH")
class LiveHandshake(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = subprocess.Popen(
            [NODE, os.path.join(REPO, "test", "support", "handshake-server.ts")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=REPO, text=True, encoding="utf-8",
        )
        line = json.loads(cls.server.stdout.readline())
        assert line["event"] == "listening", line
        cls.ipc, cls.token = line["ipc"], line["token"]

    @classmethod
    def tearDownClass(cls):
        cls.server.stdin.close()
        try:
            cls.server.wait(timeout=10)
        except subprocess.TimeoutExpired:
            cls.server.kill()
        cls.server.stdout.close()

    def next_event(self, name):
        while True:
            line = self.server.stdout.readline()
            if not line:
                self.fail(f"server exited before {name}")
            ev = json.loads(line)
            if ev["event"] == name:
                return ev

    def test_welcome_then_request_response(self):
        with Connection(self.ipc) as conn:
            welcome = handshake(conn, make_hello(self.token, "repl", "Python test", frontend="unittest"))
            self.assertEqual(welcome["type"], "welcome")
            self.assertEqual(welcome["protocol"], PROTOCOL_VERSION)
            session = self.next_event("session")
            self.assertEqual(session["session_id"], welcome["session_id"])
            self.assertTrue(session["hello_valid"], session["hello_errors"])
            # The server sends list_variables. Reply to it.
            req = conn.recv().header
            self.assertEqual((req["type"], req["method"]), ("request", "list_variables"))
            conn.send({"type": "event", "method": "idle", "params": {"generation": 1, "exec_count": 1}})
            conn.send({"type": "response", "id": req["id"], "result": {
                "generation": 1, "busy": False, "full": True, "removed": [],
                "vars": [{"name": "x", "path": [{"name": "x"}], "type_name": "int", "kind": "scalar",
                          "summary": "1", "has_children": False, "viewable": False}],
            }})
            self.assertTrue(self.next_event("agent_event")["valid"])
            resp = self.next_event("response")
            self.assertTrue(resp["ok"], resp)

    def test_wrong_token_closes(self):
        with Connection(self.ipc) as conn:
            with self.assertRaises(ConnectionClosed):
                handshake(conn, make_hello("0" * 32, "repl", "bad token"))

    def test_unsupported_protocol_is_rejected(self):
        with Connection(self.ipc) as conn:
            with self.assertRaises(HandshakeRejected) as cm:
                handshake(conn, make_hello(self.token, "repl", "future", protocol=99))
            self.assertEqual(cm.exception.reject["supported"], [1, 1])


if __name__ == "__main__":
    unittest.main()
