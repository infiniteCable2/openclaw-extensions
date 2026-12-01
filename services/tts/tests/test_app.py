from __future__ import annotations

import re
from collections.abc import Iterable, Iterator

import pytest

from openclaw_local_tts.app import create_app
from openclaw_local_tts.types import RenderedPcm


class FakeBackend:
    model_id = "chatterbox"
    default_voice = "example_voice_member"
    voice_ids = frozenset({"example_voice_member", "nova"})
    public_voices = (
        {"id": "example_voice_member", "name": "Example member voice", "locale": "de-DE"},
        {"id": "nova", "name": "Nova"},
    )
    requested_backend = "cuda"
    observed_backend = "cuda"
    sample_rate = 24_000

    def __init__(self) -> None:
        self.calls: list[tuple[str, str]] = []

    def synthesize(self, text: str, *, voice_id: str) -> RenderedPcm:
        self.calls.append((text, voice_id))
        return RenderedPcm(data=b"\x00\x00\x01\x00", sample_rate=24_000)

    def synthesize_segments(
        self,
        texts: Iterable[str],
        *,
        voice_id: str,
    ) -> Iterator[RenderedPcm]:
        for text in texts:
            yield self.synthesize(text, voice_id=voice_id)


class FakeEncoder:
    def __init__(self) -> None:
        self.calls: list[tuple[RenderedPcm, str, int | None]] = []

    def encode(
        self,
        rendered: RenderedPcm,
        *,
        output_format: str,
        sample_rate: int | None,
        checkpoint=lambda: None,
    ) -> bytes:
        self.calls.append((rendered, output_format, sample_rate))
        return f"encoded-{output_format}-{sample_rate}".encode()


@pytest.fixture
def service():
    backend = FakeBackend()
    encoder = FakeEncoder()
    app = create_app(backend, encoder, max_text_characters=100, max_queued_requests=1)
    app.config.update(TESTING=True)
    return app.test_client(), backend, encoder


def test_liveness_and_readiness_are_content_free(service) -> None:
    client, _backend, _encoder = service
    assert client.get("/live").get_json() == {"live": True}
    ready = client.get("/ready")
    assert ready.get_json() == {
        "activeRequests": 0,
        "inFlightRequests": 0,
        "model": "chatterbox",
        "generation": ready.headers["X-OpenClaw-Service-Generation"],
        "observedBackend": "cuda",
        "queueDepth": 0,
        "ready": True,
        "requestedBackend": "cuda",
        "state": "ready",
    }


def test_request_aware_backend_uses_work_and_reports_worker_loss() -> None:
    class RequestBackend(FakeBackend):
        alive = True

        def is_ready(self) -> bool:
            return self.alive

        def synthesize_segments(self, texts, *, voice_id):
            pytest.fail("The request-aware backend must receive its request lifetime")

        def synthesize_request_segments(self, texts, *, voice_id, expressive, work):
            assert expressive is False
            for text in texts:
                work.checkpoint()
                yield self.synthesize(text, voice_id=voice_id)

    backend = RequestBackend()
    client = create_app(backend, FakeEncoder()).test_client()
    assert client.get("/ready").status_code == 200
    response = client.post(
        "/v1/audio/speech",
        json={
            "input": "Hallo",
            "model": backend.model_id,
            "voice": backend.default_voice,
            "response_format": "opus",
        },
    )
    assert response.status_code == 200
    assert backend.calls == [("Hallo", backend.default_voice)]
    backend.alive = False
    unavailable = client.get("/ready")
    assert unavailable.status_code == 503
    assert unavailable.get_json()["state"] == "unavailable"


def test_voice_note_uses_selected_voice_without_reloading_model(service) -> None:
    client, backend, encoder = service
    first = client.post(
        "/v1/audio/speech",
        json={
            "input": "Hallo",
            "model": "chatterbox",
            "voice": "example_voice_member",
            "response_format": "opus",
        },
    )
    second = client.post(
        "/v1/audio/speech",
        json={
            "input": "Guten Tag",
            "model": "chatterbox",
            "voice": "nova",
            "response_format": "opus",
        },
    )
    assert first.status_code == second.status_code == 200
    assert first.content_type == second.content_type == "audio/ogg"
    assert backend.calls == [("Hallo", "example_voice_member"), ("Guten Tag", "nova")]
    assert [call[1:] for call in encoder.calls] == [("opus", None), ("opus", None)]


def test_voice_catalog_is_public_but_contains_no_reference_paths(service) -> None:
    client, _backend, _encoder = service
    response = client.get("/v1/voices")

    assert response.status_code == 200
    assert response.get_json() == {
        "object": "list",
        "model": "chatterbox",
        "default_voice": "example_voice_member",
        "data": [
            {"id": "example_voice_member", "name": "Example member voice", "locale": "de-DE"},
            {"id": "nova", "name": "Nova"},
        ],
    }
    assert "path" not in response.get_data(as_text=True).lower()


def test_telephony_requests_fixed_rate_pcm(service) -> None:
    client, _backend, encoder = service
    response = client.post(
        "/v1/audio/speech",
        json={
            "input": "Guten Tag",
            "model": "chatterbox",
            "voice": "example_voice_member",
            "response_format": "pcm",
            "sample_rate": 16000,
        },
    )
    assert response.status_code == 200
    assert response.content_type == "application/octet-stream"
    assert encoder.calls[0][1:] == ("pcm", 16000)


def test_telephony_stream_yields_ordered_segments_before_the_request_finishes() -> None:
    class StreamingEncoder(FakeEncoder):
        def encode(
            self,
            rendered: RenderedPcm,
            *,
            output_format: str,
            sample_rate: int | None,
            checkpoint=lambda: None,
        ) -> bytes:
            self.calls.append((rendered, output_format, sample_rate))
            return rendered.data

    backend = FakeBackend()
    encoder = StreamingEncoder()
    app = create_app(backend, encoder, max_text_characters=1000)
    app.config.update(TESTING=True)
    text = " ".join(
        [
            "Der erste Abschnitt enthält genügend Wörter für ein frühes Sprachsegment.",
            "Der zweite Abschnitt folgt danach und darf den ersten nicht verzögern.",
            "Ein dritter Abschnitt bestätigt die korrekte Reihenfolge der Ausgabe.",
            "Zum Abschluss bleibt auch die konfigurierte Stimme über alle Segmente gleich.",
        ]
    )

    response = app.test_client().post(
        "/v1/audio/speech/stream",
        json={
            "input": text,
            "model": "chatterbox",
            "voice": "nova",
            "response_format": "pcm",
            "sample_rate": 16000,
        },
        buffered=False,
    )
    iterator = iter(response.response)
    first_frame = next(iterator)

    assert response.status_code == 200
    assert response.content_type == "application/vnd.openclaw.pcm-stream"
    assert response.headers["X-OpenClaw-Audio-Sample-Rate"] == "16000"
    assert len(backend.calls) == 1
    assert int.from_bytes(first_frame[:4], "big") == len(first_frame) - 4
    remaining = list(iterator)
    assert remaining[-1] == b"\x00\x00\x00\x00"
    assert len(backend.calls) > 1
    assert {voice for _text, voice in backend.calls} == {"nova"}
    assert len(encoder.calls) == len(backend.calls)


def test_telephony_stream_rejects_non_pcm_without_starting_inference(service) -> None:
    client, backend, _encoder = service
    response = client.post(
        "/v1/audio/speech/stream",
        json={
            "input": "Guten Tag",
            "model": "chatterbox",
            "voice": "example_voice_member",
            "response_format": "opus",
        },
    )

    assert response.status_code == 400
    assert response.get_json()["error"]["code"] == "invalid_request"
    assert backend.calls == []


@pytest.mark.parametrize(
    ("body", "code"),
    [
        ({}, "invalid_request"),
        (
            {
                "input": "text",
                "model": "wrong",
                "voice": "example_voice_member",
                "response_format": "opus",
            },
            "model_unavailable",
        ),
        (
            {
                "input": "text",
                "model": "chatterbox",
                "voice": "unknown",
                "response_format": "opus",
            },
            "invalid_request",
        ),
        (
            {
                "input": "text",
                "model": "chatterbox",
                "voice": "example_voice_member",
                "response_format": "mp3",
            },
            "invalid_request",
        ),
        (
            {
                "input": "text",
                "model": "chatterbox",
                "voice": "example_voice_member",
                "response_format": "pcm",
                "sample_rate": 44100,
            },
            "invalid_request",
        ),
        (
            {
                "input": "text",
                "model": "chatterbox",
                "voice": "example_voice_member",
                "response_format": "opus",
                "unexpected": True,
            },
            "invalid_request",
        ),
    ],
)
def test_invalid_requests_fail_closed(service, body, code) -> None:
    client, backend, _encoder = service
    response = client.post("/v1/audio/speech", json=body)
    assert response.status_code == 400
    assert response.get_json()["error"]["code"] == code
    assert backend.calls == []


def test_text_limit_is_enforced_before_synthesis(service) -> None:
    client, backend, _encoder = service
    response = client.post(
        "/v1/audio/speech",
        json={
            "input": "x" * 101,
            "model": "chatterbox",
            "voice": "example_voice_member",
            "response_format": "wav",
        },
    )
    assert response.status_code == 400
    assert response.get_json()["error"]["code"] == "invalid_request"
    assert backend.calls == []


def test_long_speech_is_segmented_in_order_and_encoded_once() -> None:
    backend = FakeBackend()
    encoder = FakeEncoder()
    app = create_app(backend, encoder, max_text_characters=1000)
    app.config.update(TESTING=True)
    client = app.test_client()
    text = " ".join(
        [
            "Der erste Abschnitt beschreibt den Anfang einer längeren Sprachausgabe ausführlich.",
            "Danach folgt ein zweiter Satz mit weiteren nützlichen Einzelheiten für den Hörer.",
            "Zum Abschluss stellt ein dritter Satz sicher, dass kein Inhalt verloren geht.",
        ]
    )

    response = client.post(
        "/v1/audio/speech",
        json={
            "input": text,
            "model": "chatterbox",
            "voice": "nova",
            "response_format": "opus",
        },
    )

    assert response.status_code == 200
    assert len(backend.calls) > 1
    assert {voice for _chunk, voice in backend.calls} == {"nova"}
    source_words = re.findall(r"\b\w+\b", text, flags=re.UNICODE)
    rendered_words = [
        word
        for chunk, _voice in backend.calls
        for word in re.findall(r"\b\w+\b", chunk, flags=re.UNICODE)
    ]
    assert rendered_words == source_words
    assert len(encoder.calls) == 1


def test_failed_segment_never_returns_partial_audio() -> None:
    class FailingBackend(FakeBackend):
        def synthesize(self, text: str, *, voice_id: str) -> RenderedPcm:
            if self.calls:
                raise RuntimeError("synthetic segment failure")
            return super().synthesize(text, voice_id=voice_id)

    backend = FailingBackend()
    encoder = FakeEncoder()
    app = create_app(backend, encoder, max_text_characters=1000)
    app.config.update(TESTING=True)
    response = app.test_client().post(
        "/v1/audio/speech",
        json={
            "input": " ".join(f"Wort{index}." for index in range(50)),
            "model": "chatterbox",
            "voice": "nova",
            "response_format": "opus",
        },
    )

    assert response.status_code == 500
    assert response.get_json()["error"]["code"] == "inference_failed"
    assert encoder.calls == []


def test_unstarted_stream_close_releases_admission_and_retires_request():
    from uuid import uuid4
    backend = FakeBackend()
    app = create_app(backend, FakeEncoder(), max_queued_requests=0)
    identifier = str(uuid4())
    body = {"input": "Hallo", "model": "chatterbox", "voice": "nova", "response_format": "pcm"}
    with app.test_request_context(
        "/v1/audio/speech/stream", method="POST", json=body,
        headers={"X-OpenClaw-Request-Id": identifier},
    ):
        response = app.full_dispatch_request()
        assert response.status_code == 200
        assert backend.calls == []
        status = app.test_client().get("/status").get_json()
        assert status["activeRequests"] == 0
        assert status["inFlightRequests"] == 1
        response.close()
        response.close()
    assert app.test_client().get("/status").get_json()["activeRequests"] == 0
    assert app.test_client().post(
        "/v1/audio/speech", json=body, headers={"X-OpenClaw-Request-Id": identifier},
    ).status_code == 409
    assert app.test_client().post("/v1/audio/speech", json=body).status_code == 200


def test_cancelled_tts_stops_before_next_segment():
    from uuid import uuid4
    identifier = str(uuid4())
    class CancellingBackend(FakeBackend):
        def synthesize(self, text, *, voice_id):
            rendered = super().synthesize(text, voice_id=voice_id)
            app.test_client().post(f"/v1/requests/{identifier}/cancel")
            return rendered
    backend = CancellingBackend()
    app = create_app(backend, FakeEncoder(), max_text_characters=1000)
    response = app.test_client().post(
        "/v1/audio/speech", headers={"X-OpenClaw-Request-Id": identifier},
        json={"input": "Langer Beispielsatz mit mehreren Wörtern für einen eigenen Abschnitt. " * 8,
              "model": "chatterbox", "voice": "nova", "response_format": "pcm"},
    )
    assert response.status_code == 409
    assert response.get_json()["error"]["code"] == "cancelled"
    assert len(backend.calls) == 1
    assert app.test_client().get("/status").get_json()["activeRequests"] == 0


def test_precancelled_tts_request_never_runs(service):
    from uuid import uuid4
    client, backend, _ = service
    identifier = str(uuid4())
    assert client.post(f"/v1/requests/{identifier}/cancel").status_code == 204
    response = client.post(
        "/v1/audio/speech", headers={"X-OpenClaw-Request-Id": identifier},
        json={"input": "Hallo", "model": "chatterbox", "voice": "nova", "response_format": "pcm"},
    )
    assert response.status_code == 409
    assert backend.calls == []


@pytest.mark.parametrize("endpoint", ["/v1/audio/speech", "/v1/audio/speech/stream"])
def test_prepared_plan_requires_current_worker_and_does_not_rechunk(endpoint):
    class PcmEncoder(FakeEncoder):
        def encode(self, rendered, **_kwargs):
            return rendered.data
    backend = FakeBackend()
    client = create_app(backend, PcmEncoder()).test_client()
    capabilities = client.get("/v1/capabilities")
    body = {"input": "Erster Satz. Zweiter Satz.", "model": "chatterbox", "voice": "nova",
            "response_format": "pcm", "segmentation": {"schema_version": 1, "segments": [
                {"text": "Erster Satz.", "pauseMs": 180}, {"text": "Zweiter Satz.", "pauseMs": 0},
            ]}}
    assert capabilities.get_json()["segmentation"]["profile"]["targetWords"] == 32
    for generation in (None, "obsolete-worker"):
        response = client.post(endpoint, json=body, headers={
            "X-OpenClaw-Service-Generation": generation,
        } if generation else {})
        assert response.status_code == 409
    assert backend.calls == []
    result = client.post(endpoint, json=body, headers={
        "X-OpenClaw-Service-Generation": capabilities.get_json()["generation"],
    })
    assert result.status_code == 200
    assert result.data
    assert backend.calls == [("Erster Satz.", "nova"), ("Zweiter Satz.", "nova")]


def test_slow_stream_consumer_does_not_retain_the_inference_worker():
    import threading

    class PcmEncoder(FakeEncoder):
        def encode(self, rendered, **_kwargs):
            return rendered.data

    backend = FakeBackend()
    app = create_app(backend, PcmEncoder(), max_text_characters=1000, max_queued_requests=1)
    text = "Dieser längere Beispielsatz enthält ausreichend Wörter für einen eigenen Abschnitt. " * 8
    body = {"input": text, "model": "chatterbox", "voice": "nova", "response_format": "pcm"}
    first = app.test_client().post("/v1/audio/speech/stream", json=body, buffered=False)
    assert len(backend.calls) == 1
    finished = threading.Event()
    result = []

    def other_request():
        try:
            response = app.test_client().post("/v1/audio/speech", json={
                **body, "input": "Andere Unterhaltung.", "voice": "example_voice_member",
            })
            result.append(response.status_code)
        finally:
            finished.set()

    thread = threading.Thread(target=other_request, daemon=True)
    thread.start()
    try:
        # Do not consume/close the first response to make the second one progress.
        assert finished.wait(timeout=2)
        assert result == [200]
        assert [voice for _text, voice in backend.calls] == ["nova", "example_voice_member"]
        assert first.data[-4:] == b"\0\0\0\0"
        assert all(voice == "nova" for _text, voice in backend.calls[2:])
    finally:
        first.close()
        thread.join(timeout=2)
    assert not thread.is_alive()
    assert app.test_client().get("/status").get_json()["activeRequests"] == 0


def test_open_streams_remain_capacity_bounded_until_close():
    app = create_app(FakeBackend(), FakeEncoder(), max_queued_requests=1)
    body = {"input": "Hallo", "model": "chatterbox", "voice": "nova", "response_format": "pcm"}
    responses = []
    try:
        for _ in range(2):
            with app.test_request_context("/v1/audio/speech/stream", method="POST", json=body):
                responses.append(app.full_dispatch_request())
                assert responses[-1].status_code == 200
        rejected = app.test_client().post("/v1/audio/speech", json=body)
        assert rejected.status_code == 429
        assert rejected.get_json()["error"]["code"] == "overloaded"
    finally:
        for response in responses:
            response.close()
    assert app.test_client().get("/status").get_json()["activeRequests"] == 0
    assert app.test_client().post("/v1/audio/speech", json=body).status_code == 200


def test_cancelled_paused_stream_never_synthesizes_its_next_unit():
    from uuid import uuid4

    class PcmEncoder(FakeEncoder):
        def encode(self, rendered, **_kwargs):
            return rendered.data

    identifier = str(uuid4())
    backend = FakeBackend()
    app = create_app(backend, PcmEncoder(), max_text_characters=1000)
    client = app.test_client()
    body = {"input": "Dieser Beispielsatz bildet einen längeren eigenständigen Abschnitt. " * 8,
            "model": "chatterbox", "voice": "nova", "response_format": "pcm"}
    response = client.post("/v1/audio/speech/stream", json=body, buffered=False,
                           headers={"X-OpenClaw-Request-Id": identifier})
    assert len(backend.calls) == 1
    assert client.post(f"/v1/requests/{identifier}/cancel").status_code == 204
    try:
        with pytest.raises(RuntimeError, match="streaming inference failed"):
            _ = response.data
    finally:
        response.close()
    assert len(backend.calls) == 1
    assert client.get("/status").get_json()["activeRequests"] == 0
    assert client.post("/v1/audio/speech", json={**body, "input": "Neue Anfrage."}).status_code == 200


def test_eager_backend_factory_iterator_and_cleanup_share_compute_ownership():
    phases = []

    def record(phase):
        status = app.test_client().get("/status").get_json()
        assert status["activeRequests"] == 1
        assert status["inFlightRequests"] == 1
        phases.append(phase)

    class Backend(FakeBackend):
        def synthesize_segments(self, texts, *, voice_id):
            record("factory")
            source = iter(texts)

            class Rendered:
                def __iter__(self):
                    record("iter")
                    return self

                def __next__(self):
                    record("next")
                    next(source)
                    return RenderedPcm(b"\0\0", 24_000)

                def close(self):
                    record("close")

            return Rendered()

    app = create_app(Backend(), FakeEncoder())
    response = app.test_client().post("/v1/audio/speech", json={
        "input": "Hallo.", "model": "chatterbox", "voice": "nova", "response_format": "pcm",
    })
    assert response.status_code == 200
    assert phases == ["factory", "iter", "next", "next", "close"]
    status = app.test_client().get("/status").get_json()
    assert status["activeRequests"] == status["inFlightRequests"] == 0
