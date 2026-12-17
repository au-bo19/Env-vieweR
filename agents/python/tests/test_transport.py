"""Transport: an overlapped pipe (Windows) or a Unix socket. Writes never wait behind a read."""

import os
import sys
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

from fake_extension import FakeExtension  # noqa: E402
from varpane_agent.protocol import Connection, ConnectionClosed, make_hello, handshake  # noqa: E402


class TransportTest(unittest.TestCase):
    def setUp(self):
        self.ext = FakeExtension()

    def tearDown(self):
        self.ext.close()

    def test_write_while_a_read_is_pending(self):
        conn = Connection(self.ext.path)
        handshake(conn, make_hello(self.ext.token, "repl", "t"))
        s = self.ext.next_session()
        got = []
        t = threading.Thread(target=lambda: got.append(conn.recv()), daemon=True)
        t.start()
        time.sleep(0.2)  # the reader now waits in a read
        times = []
        for i in range(20):
            t0 = time.perf_counter()
            conn.send({"type": "event", "method": "idle", "params": {"generation": i}})
            times.append((time.perf_counter() - t0) * 1000)
        s.wait_event("idle", 20)
        self.assertLess(max(times), 50, f"writes waited behind the read: {times}")
        # The read that waits still completes when data arrives.
        s.send_request("list_variables", {})
        t.join(5)
        self.assertEqual(got[0].header["method"], "list_variables")
        conn.close()

    def test_close_wakes_a_pending_read(self):
        conn = Connection(self.ext.path)
        handshake(conn, make_hello(self.ext.token, "repl", "t"))
        errors = []

        def reader():
            try:
                conn.recv()
            except ConnectionClosed as e:
                errors.append(e)

        t = threading.Thread(target=reader, daemon=True)
        t.start()
        time.sleep(0.1)
        t0 = time.perf_counter()
        conn.close()
        t.join(2)
        self.assertFalse(t.is_alive())
        self.assertLess(time.perf_counter() - t0, 1.0)
        self.assertEqual(len(errors), 1)

    def test_server_close_ends_recv(self):
        conn = Connection(self.ext.path)
        handshake(conn, make_hello(self.ext.token, "repl", "t"))
        s = self.ext.next_session()
        s.close()
        with self.assertRaises(ConnectionClosed):
            conn.recv()
        with self.assertRaises(ConnectionClosed):
            for _ in range(100):  # the pipe can accept one or two writes before it reports the close
                conn.send({"type": "event", "method": "idle", "params": {"generation": 1}})
                time.sleep(0.01)

    def test_large_frames_both_ways(self):
        conn = Connection(self.ext.path)
        handshake(conn, make_hello(self.ext.token, "repl", "t"))
        s = self.ext.next_session()
        payload = os.urandom(8 * 1024 * 1024)
        conn.send({"type": "response", "id": 1, "result": {}}, payload)
        f = s.wait_response(1)
        self.assertEqual(bytes(f.payload), payload)


if __name__ == "__main__":
    unittest.main()
