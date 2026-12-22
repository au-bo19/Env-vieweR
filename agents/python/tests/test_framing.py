"""The framing conformance for the Python implementation (protocol/conformance/framing/cases.json)."""

import json
import os
import struct
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, os.path.join(REPO, "agents", "python"))

from varpane_agent.protocol import FrameDecoder, FramingError, encode_frame  # noqa: E402

with open(os.path.join(REPO, "protocol", "conformance", "framing", "cases.json"), encoding="utf-8") as f:
    CASES = json.load(f)

MODES = (("whole", 0), ("bytewise", 1), ("7-byte chunks", 7))


def run(data, size, max_len):
    d = FrameDecoder(max_len)
    frames = []
    try:
        step = size or max(1, len(data))
        for i in range(0, len(data), step):
            frames.extend(d.feed(data[i:i + step]))
        d.end()
    except FramingError as e:
        return frames, e.kind
    return frames, None


class DecodeConformance(unittest.TestCase):
    def test_decode_cases(self):
        for case in CASES["decode"]:
            for mode, size in MODES:
                with self.subTest(case=case["name"], mode=mode):
                    frames, error = run(bytes.fromhex(case["input_hex"]), size, case.get("max_frame_len", CASES["default_max_frame_len"]))
                    self.assertEqual(error, case["expect"].get("error"))
                    self.assertEqual(len(frames), len(case["expect"]["frames"]))
                    for got, want in zip(frames, case["expect"]["frames"]):
                        self.assertEqual(got.header, want["header"])
                        self.assertEqual(bytes(got.payload).hex(), want["payload_hex"])


class EncodeConformance(unittest.TestCase):
    def test_encode_cases(self):
        for case in CASES["encode"]:
            with self.subTest(case=case["name"]):
                payload = bytes.fromhex(case["payload_hex"])
                data = encode_frame(case["header"], payload)
                frame_len, header_len = struct.unpack_from("<II", data)
                self.assertEqual(frame_len, len(data) - 4)
                self.assertEqual(frame_len, 4 + header_len + len(payload))
                if payload:
                    self.assertEqual((8 + header_len) % 8, 0)
                frames, error = run(data, 0, CASES["default_max_frame_len"])
                self.assertIsNone(error)
                self.assertEqual(len(frames), 1)
                self.assertEqual(frames[0].header, case["header"])
                self.assertEqual(bytes(frames[0].payload).hex(), case["payload_hex"])

    def test_payload_parts(self):
        frames, _ = run(encode_frame({"a": 1}, [b"\x01\x02", memoryview(b"\x03")]), 0, 1 << 20)
        self.assertEqual(bytes(frames[0].payload), b"\x01\x02\x03")

    def test_lone_surrogates_become_a_replacement_character(self):
        # Before, one such string made the encoding of the whole frame fail.
        header = {"a": "x\udcff", "b": ["\ud800y", {"c\ud800": 1}], "pair": "\ud83d\ude00", "ok": "é漢😀\\"}
        data = encode_frame(header, b"\x01")
        frames, error = run(data, 0, 1 << 20)
        self.assertIsNone(error)
        self.assertEqual(frames[0].header, {"a": "x\ufffd", "b": ["\ufffdy", {"c\ufffd": 1}], "pair": "😀", "ok": "é漢😀\\"})
        self.assertEqual(bytes(frames[0].payload), b"\x01")

    def test_nan_is_refused(self):
        with self.assertRaises(ValueError):
            encode_frame({"x": float("nan")})


if __name__ == "__main__":
    unittest.main()
