from __future__ import annotations

import struct
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from openclaw_local_tts.expression import prepare_expression_segments
from openclaw_local_tts.request_lifecycle import RequestWork, ServiceError
from openclaw_local_tts.speech_segments import SpeechSegment
from openclaw_local_tts.zonos_backend import ZonosBackend, _steer_expression


def test_maps_prepared_segments_to_native_unicode_expression_controls():
    text = "Hör zu. Glück ist schön."
    plan = {
        "emotion": "whisper",
        "parts": [
            {"text": "Hör zu. "},
            {"text": "Glück", "emotion": "joyful", "emphasis": True},
            {"text": " ist schön."},
        ],
    }
    prepared = [SpeechSegment("Hör zu.", 180), SpeechSegment("Glück ist schön.", 0)]
    segments = prepare_expression_segments(
        text, plan, ZonosBackend.expression_capabilities, prepared_segments=prepared,
    )
    assert [entry.pause_after_ms for entry in segments] == [180, 0]
    assert _steer_expression(segments[0].text) == {
        "text": "Hör zu.", "controls": {"delivery.whisper": 1.5},
    }
    assert _steer_expression(segments[1].text) == {
        "text": "Glück ist schön.",
        "control_spans": [
            {"start": 0, "end": 5, "controls": {
                "emotions.happy": 4.0, "emphasis_nv_nodur.emphasis": 4.0, "mood.arousal": 1.0,
            }},
            {"start": 5, "end": 16, "controls": {"emotions.happy": 4.0}},
        ],
    }


def test_synthesis_uses_cached_voice_and_converts_native_float_audio(monkeypatch):
    backend = object.__new__(ZonosBackend)
    backend.language = "de"
    backend._voices = {"voice_a": "cached"}
    requests = []

    def respond(path, body, *, work):
        requests.append((path, body, work))
        return struct.pack("<3f", -1.0, 0.0, 1.0)

    monkeypatch.setattr(backend, "_request", respond)
    rendered = next(backend.synthesize_expressive_segments(["[sad] Hör zu."], voice_id="voice_a"))
    assert rendered.sample_rate == 44_100
    assert struct.unpack("<3h", rendered.data) == (-32767, 0, 32767)
    assert requests == [("/v2/generate", {
        "text": "Hör zu.", "controls": {"emotions.sad": 5.0},
        "language": "de", "format": "pcm", "stream": True,
        "speaker_mode": "embedding", "speaker_embedding_id": "cached",
    }, None)]


def test_enrollment_uses_the_pinned_native_speaker_id_format(monkeypatch, tmp_path):
    backend = object.__new__(ZonosBackend)
    backend._voices = {}
    reference = tmp_path / "voice.wav"
    reference.write_bytes(b"reference")
    calls = []

    def respond(path, body=None):
        calls.append((path, body))
        return {"id": "spk_a123456789bc"} if body else {"embedding": [0.0] * 192}

    monkeypatch.setattr(backend, "_json", respond)
    backend._enroll("example", reference)
    assert backend._voices == {"example": "spk_a123456789bc"}
    assert calls[1] == ("/v2/speakers/spk_a123456789bc/embedding", None)


def test_whisper_continues_across_sentences_and_combines_with_word_emphasis():
    text = "Hör genau zu. Das bleibt leise."
    segments = prepare_expression_segments(
        text,
        {"emotion": "whisper", "parts": [
            {"text": "Hör "}, {"text": "genau", "emphasis": True},
            {"text": " zu. Das bleibt leise."},
        ]},
        ZonosBackend.expression_capabilities,
        prepared_segments=[SpeechSegment("Hör genau zu.", 180), SpeechSegment("Das bleibt leise.", 0)],
    )
    first, second = [_steer_expression(segment.text) for segment in segments]
    assert first["text"] == "Hör genau zu."
    assert first["control_spans"][1] == {
        "start": 4, "end": 9,
        "controls": {
            "delivery.whisper": 1.5, "emphasis_nv_nodur.emphasis": 4.0, "mood.arousal": 1.0,
        },
    }
    assert second == {"text": "Das bleibt leise.", "controls": {"delivery.whisper": 1.5}}


def test_request_disconnects_when_cancelled_while_waiting_for_native_audio():
    started = threading.Event()
    release = threading.Event()

    class NativeHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200)
            self.send_header("X-Audio-Format", "float32")
            self.send_header("X-Audio-Channels", "1")
            self.send_header("X-Audio-Sample-Rate", "44100")
            self.send_header("Content-Length", "4")
            self.end_headers()
            started.set()
            release.wait(3)

    server = ThreadingHTTPServer(("127.0.0.1", 0), NativeHandler)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    backend = object.__new__(ZonosBackend)
    backend._process = SimpleNamespace(poll=lambda: None)
    backend._port = server.server_port
    backend._token = "example"
    backend._session = "example"
    work = RequestWork("example", time.monotonic() + 5)

    def cancel_after_headers():
        started.wait(2)
        work.cancelled.set()

    cancellation = threading.Thread(target=cancel_after_headers)
    cancellation.start()
    now = time.monotonic()
    try:
        with pytest.raises(ServiceError, match="cancelled"):
            backend._request("/v2/generate", {}, work=work)
        assert started.is_set()
        assert time.monotonic() - now < 1.5
    finally:
        release.set()
        server.shutdown()
        server.server_close()
        cancellation.join()
        thread.join()
