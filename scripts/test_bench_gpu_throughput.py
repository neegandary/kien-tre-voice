#!/usr/bin/env python3
"""Unit tests for response validation in scripts/bench_gpu_throughput.py (Issue #7)."""

from __future__ import annotations

import contextlib
import http.server
import io
import os
import struct
import sys
import threading
import unittest
import wave

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import bench_gpu_throughput as bench  # noqa: E402


def make_wav_bytes(
    sample_rate: int = 48000,
    channels: int = 1,
    sampwidth: int = 2,
    frames: int = 24000,
) -> bytes:
    """Create a valid uncompressed PCM WAV payload of the requested frame count."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(sampwidth)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x00\x00" * frames * channels if sampwidth == 2 else b"\x00" * frames * channels * sampwidth)
    return buf.getvalue()


def make_streaming_wav_bytes(
    sample_rate: int = 48000,
    channels: int = 1,
    sampwidth: int = 2,
    body: bytes = b"",
) -> bytes:
    """Create a WAV payload with 0xFFFFFFFF data chunk length."""
    byte_rate = sample_rate * channels * sampwidth
    block_align = channels * sampwidth
    hdr = bytearray(44)
    hdr[0:4] = b"RIFF"
    hdr[4:8] = struct.pack("<I", 0xFFFFFFFF)
    hdr[8:12] = b"WAVE"
    hdr[12:16] = b"fmt "
    hdr[16:20] = struct.pack("<I", 16)
    hdr[20:22] = struct.pack("<H", 1)
    hdr[22:24] = struct.pack("<H", channels)
    hdr[24:28] = struct.pack("<I", sample_rate)
    hdr[28:32] = struct.pack("<I", byte_rate)
    hdr[32:34] = struct.pack("<H", block_align)
    hdr[34:36] = struct.pack("<H", sampwidth * 8)
    hdr[36:40] = b"data"
    hdr[40:44] = struct.pack("<I", 0xFFFFFFFF)
    return bytes(hdr) + body


class _MockServer:
    """Context manager running a ThreadingHTTPServer with programmable responses."""

    def __init__(self, handler_fn):
        outer = self

        class _Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self):
                if self.path == "/health":
                    body = b'{"status":"ok","sample_rate":48000}'
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def do_POST(self):
                content_len = int(self.headers.get("Content-Length") or "0")
                if content_len > 0:
                    self.rfile.read(content_len)
                handler_fn(self)

            def log_message(self, format, *args):  # noqa: A002
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        outer._ref = self

    def __enter__(self) -> _MockServer:
        self.thread.start()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


def _send_bytes(handler, status: int, content_type: str | None, body: bytes, content_length: int | str | None = None):
    handler.send_response(status)
    if content_type is not None:
        handler.send_header("Content-Type", content_type)
    cl = len(body) if content_length is None else content_length
    handler.send_header("Content-Length", str(cl))
    handler.send_header("Connection", "close")
    handler.end_headers()
    handler.wfile.write(body)
    handler.wfile.flush()


class TestWavDurationSeconds(unittest.TestCase):
    def test_valid_half_second_wav(self):
        wav = make_wav_bytes(sample_rate=48000, channels=1, sampwidth=2, frames=24000)
        self.assertEqual(len(wav), 48044)
        self.assertEqual(bench.wav_duration_seconds(wav), (0.5, 48000, 1, 2))

    def test_issue7_truncated_wav_1044_bytes_rejected(self):
        wav = make_wav_bytes(sample_rate=48000, channels=1, sampwidth=2, frames=24000)
        truncated = wav[:1044]
        with self.assertRaisesRegex(ValueError, "Truncated WAV"):
            bench.wav_duration_seconds(truncated)

    def test_off_by_one_truncated_wav_rejected(self):
        wav = make_wav_bytes(sample_rate=48000, channels=1, sampwidth=2, frames=24000)
        with self.assertRaisesRegex(ValueError, "Truncated WAV"):
            bench.wav_duration_seconds(wav[:-1])

    def test_zero_frame_wav_rejected(self):
        wav = make_wav_bytes(sample_rate=48000, channels=1, sampwidth=2, frames=0)
        self.assertEqual(len(wav), 44)
        with self.assertRaisesRegex(ValueError, "0 audio frames"):
            bench.wav_duration_seconds(wav)

    def test_streaming_unknown_data_size_rejected(self):
        wav = make_streaming_wav_bytes(sample_rate=48000, channels=1, sampwidth=2, body=b"\x00" * 1000)
        with self.assertRaisesRegex(ValueError, "Truncated WAV"):
            bench.wav_duration_seconds(wav)

    def test_html_bytes_rejected(self):
        with self.assertRaises(wave.Error):
            bench.wav_duration_seconds(b"<html>" + b"a" * 47994)


class TestPostSpeechBatchValidation(unittest.TestCase):
    def test_valid_wav_response(self):
        wav = make_wav_bytes(sample_rate=48000, channels=1, sampwidth=2, frames=24000)
        with _MockServer(lambda h: _send_bytes(h, 200, "audio/wav", wav)) as srv:
            res = bench.post_speech_batch(srv.base_url, None, {"input": "hi"}, timeout=5.0)
        self.assertAlmostEqual(res["audio_secs"], 0.5, places=6)
        self.assertEqual(res["wav_bytes"], 48044)
        self.assertEqual(res["sample_rate"], 48000)

    def test_truncated_wav_with_matching_content_length_rejected(self):
        wav = make_wav_bytes(sample_rate=48000, channels=1, sampwidth=2, frames=24000)[:1044]
        with _MockServer(lambda h: _send_bytes(h, 200, "audio/wav", wav, content_length=len(wav))) as srv:
            with self.assertRaisesRegex(RuntimeError, "Truncated WAV"):
                bench.post_speech_batch(srv.base_url, None, {"input": "hi"}, timeout=5.0)

    def test_html_content_type_rejected(self):
        body = b"<html>" + b"x" * 47994
        with _MockServer(lambda h: _send_bytes(h, 200, "text/html; charset=utf-8", body)) as srv:
            with self.assertRaisesRegex(RuntimeError, "Content-Type"):
                bench.post_speech_batch(srv.base_url, None, {"input": "hi"}, timeout=5.0)

    def test_content_length_mismatch_rejected(self):
        wav = make_wav_bytes(sample_rate=48000, channels=1, sampwidth=2, frames=24000)[:1044]

        def handler(h):
            h.send_response(200)
            h.send_header("Content-Type", "audio/wav")
            h.send_header("Content-Length", "48044")
            h.send_header("Connection", "close")
            h.end_headers()
            h.wfile.write(wav)
            h.wfile.flush()

        with _MockServer(handler) as srv:
            with self.assertRaises(Exception):
                bench.post_speech_batch(srv.base_url, None, {"input": "hi"}, timeout=5.0)


class TestStreamValidation(unittest.TestCase):
    def _run_one_stream(self, handler_fn, default_sr: int = 48000) -> dict:
        with _MockServer(handler_fn) as srv:
            barrier = threading.Barrier(1)
            return bench._stream_worker(
                idx=0,
                scheme="http",
                host="127.0.0.1",
                port=srv.port,
                path="/v1/audio/speech",
                api_key=None,
                payload_bytes=b'{"input":"hi","response_format":"pcm","stream":true}',
                default_sr=default_sr,
                timeout=5.0,
                barrier=barrier,
            )

    def test_issue7_html_48000_bytes_rejected(self):
        body = b"x" * 48000
        with _MockServer(lambda h: _send_bytes(h, 200, "text/html", body)) as srv:
            with contextlib.redirect_stdout(io.StringIO()):
                res = bench.run_stream(srv.base_url, None, "hai_dang", ccu=2, default_sr=48000, seed=1, timeout=5.0)
        self.assertEqual(res["ok_count"], 0)
        self.assertEqual(res["http_error_count"], 2)
        self.assertEqual(res["total_audio_secs"], 0.0)
        self.assertEqual(res["aggregate_x_realtime"], 0.0)
        for worker in res["workers"]:
            self.assertFalse(worker["ok"])
            self.assertTrue(worker["http_error"])
            self.assertEqual(worker["audio_secs"], 0.0)

    def test_issue7_main_exit_code_nonzero_for_html_stream(self):
        body = b"x" * 48000
        with _MockServer(lambda h: _send_bytes(h, 200, "text/html", body)) as srv:
            with contextlib.redirect_stdout(io.StringIO()):
                rc = bench.main(["--url", srv.base_url, "--ccu", "2", "--scenarios", "stream"])
        self.assertEqual(rc, 1)

    def test_missing_content_type_and_json_rejected(self):
        body = b"\x00" * 48000
        for ct in (None, "application/json", "application/json; charset=utf-8"):
            with self.subTest(content_type=ct):
                res = self._run_one_stream(lambda h, c=ct: _send_bytes(h, 200, c, body))
                self.assertFalse(res["ok"])
                self.assertTrue(res["http_error"])
                self.assertEqual(res["audio_secs"], 0.0)

    def test_valid_pcm_48khz_accepted(self):
        ct = "audio/pcm; rate=48000; encoding=signed-int; bits=16; channels=1"
        body = b"\x00" * 48000
        res = self._run_one_stream(lambda h: _send_bytes(h, 200, ct, body))
        self.assertTrue(res["ok"])
        self.assertFalse(res["http_error"])
        self.assertFalse(res["truncated"])
        self.assertEqual(res["sample_rate"], 48000)
        self.assertAlmostEqual(res["audio_secs"], 0.5, places=6)

    def test_valid_pcm_24khz_accepted(self):
        ct = "audio/pcm; rate=24000; bits=16; channels=1"
        body = b"\x00" * 24000
        res = self._run_one_stream(lambda h: _send_bytes(h, 200, ct, body), default_sr=48000)
        self.assertTrue(res["ok"])
        self.assertEqual(res["sample_rate"], 24000)
        self.assertAlmostEqual(res["audio_secs"], 0.5, places=6)

    def test_odd_pcm_byte_count_rejected_as_truncated(self):
        ct = "audio/pcm; rate=48000; encoding=signed-int; bits=16; channels=1"
        body = b"\x00" * 48001
        res = self._run_one_stream(lambda h: _send_bytes(h, 200, ct, body))
        self.assertFalse(res["ok"])
        self.assertTrue(res["truncated"])
        self.assertIn("misaligned", res["error"])

    def test_invalid_pcm_bits_rejected(self):
        ct = "audio/pcm; rate=48000; bits=0; channels=1"
        body = b"\x00" * 48000
        res = self._run_one_stream(lambda h: _send_bytes(h, 200, ct, body))
        self.assertFalse(res["ok"])
        self.assertTrue(res["http_error"])
        self.assertIn("bits", res["error"])


if __name__ == "__main__":
    unittest.main()
