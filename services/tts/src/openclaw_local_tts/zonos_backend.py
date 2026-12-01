"""Local ZONOS3 Mini synthesis with the shared OpenClaw speech contract."""
from __future__ import annotations

import atexit
import base64
import io
import json
import os
import re
import secrets
import select
import socket
import subprocess
import threading
import time
from collections.abc import Iterable, Iterator
from functools import partial
from http.client import HTTPConnection, HTTPResponse
from pathlib import Path

import numpy as np

from .request_lifecycle import RequestWork
from .types import RenderedPcm
from .voice_catalog import VoiceCatalog


# Doses follow the pinned ZONOS3 steering bundle. Composite moods retain the
# existing labels even where the native model exposes only independent axes.
_MOODS = {
    "angry": {"emotions.angry": 4.0},
    "contemplative": {"emotions.serene": 2.0, "mood.arousal": -1.0},
    "excited": {"emotions.happy": 3.0, "mood.arousal": 2.0},
    "joyful": {"emotions.happy": 4.0},
    "mundane": {"mood.arousal": -1.0},
    "nervous": {"emotions.scared": 5.0, "mood.arousal": 1.0},
    "sad": {"emotions.sad": 5.0},
    "stern": {"mood.valence": -2.0, "delivery.loud": 0.75},
    "surprised": {"mood.arousal": 3.0, "expressive.expressive": 2.0},
    "tender": {"emotions.serene": 3.0, "mood.valence": 1.0},
    "whisper": {"delivery.whisper": 1.5},
}
_EMPHASIS = {"emphasis_nv_nodur.emphasis": 4.0, "mood.arousal": 1.0}
_CONTROLS = frozenset(_EMPHASIS).union(*(set(mood) for mood in _MOODS.values()))
_EXPRESSION = re.compile(r"\[([a-z]+)\]\s*|\(\(\((.*?)\)\)\)")
_LISTENING = re.compile(r"^zonos3-server: listening on http://127\.0\.0\.1:(\d+) ")
_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
_MAX_REFERENCE_BYTES = 16 * 1024 * 1024


class _ResponseReader(io.RawIOBase):
    """Let HTTPResponse parse normally while reading in cancellable intervals."""

    def __init__(self, stream: socket.socket, work: RequestWork):
        super().__init__()
        self._stream = stream.dup()
        self._work = work

    def readable(self) -> bool:
        return True

    def readinto(self, buffer) -> int:
        deadline = time.monotonic() + 45
        while True:
            self._work.checkpoint()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("ZONOS did not respond")
            if select.select([self._stream], [], [], min(remaining, 0.05))[0]:
                return self._stream.recv_into(buffer)

    def close(self) -> None:
        self._stream.close()
        super().close()


class _CancellableResponse(HTTPResponse):
    def __init__(self, stream: socket.socket, *, work: RequestWork, **kwargs):
        self._reader = _ResponseReader(stream, work)
        super().__init__(self, **kwargs)

    def makefile(self, mode: str) -> io.BufferedReader:
        return io.BufferedReader(self._reader)


def _steer_expression(prepared: str) -> dict[str, object]:
    """Translate validated speech markup into non-overlapping Unicode spans."""
    text: list[str] = []
    spans: list[dict[str, object]] = []
    offset = 0
    mood: dict[str, float] = {}

    def append(value: str, controls: dict[str, float]) -> None:
        nonlocal offset
        if not value:
            return
        text.append(value)
        end = offset + len(value)
        if controls:
            if spans and spans[-1]["end"] == offset and spans[-1]["controls"] == controls:
                spans[-1]["end"] = end
            else:
                spans.append({"start": offset, "end": end, "controls": controls})
        offset = end

    consumed = 0
    for match in _EXPRESSION.finditer(prepared):
        append(prepared[consumed:match.start()], mood)
        if match[1]:
            mood = _MOODS[match[1]]
        else:
            emphasized = dict(mood)
            for control, dose in _EMPHASIS.items():
                emphasized[control] = min(4.0, emphasized.get(control, 0.0) + dose)
            append(match[2], emphasized)
        consumed = match.end()
    append(prepared[consumed:], mood)
    value = "".join(text)
    if len(spans) == 1 and spans[0]["start"] == 0 and spans[0]["end"] == len(value):
        return {"text": value, "controls": spans[0]["controls"]}
    return {"text": value, **({"control_spans": spans} if spans else {})}


class ZonosBackend:
    """One native subprocess, using an authenticated ephemeral loopback port."""

    expression_capabilities = {
        "emotions": list(_MOODS),
        "vocalEvents": [],
        "emphasis": True,
        # Whisper uses the declared expression label in the existing wire format.
        "whisper": False,
    }
    sample_rate = 44_100
    requested_backend = observed_backend = "vulkan"

    def __init__(
        self, *, binary: Path, model_path: Path, catalog: VoiceCatalog,
        language: str = "de", model_id: str = "zonos3-mini",
    ) -> None:
        if not binary.is_absolute() or not model_path.is_absolute():
            raise ValueError("ZONOS binary and model directory must be absolute")
        binary = binary.resolve(strict=True)
        model_path = model_path.resolve(strict=True)
        for filename in ("backbone-ptq.gguf", "zac-keep2.gguf", "spk-encoder.gguf", "steer.gguf"):
            if not (model_path / filename).is_file():
                raise ValueError("ZONOS model bundle is incomplete")
        self.model_id = model_id
        self.language = language
        self.default_voice = catalog.default_voice
        self.voice_ids = frozenset(catalog.references)
        self.public_voices = catalog.public_voices
        self._token = secrets.token_urlsafe(32)
        self._session = secrets.token_urlsafe(24)
        self._port = 0
        self._gpu_confirmed = False
        self._started = threading.Event()
        self._voices: dict[str, str] = {}
        self._process = subprocess.Popen(
            [
                str(binary), str(model_path / "backbone-ptq.gguf"),
                "--host", "127.0.0.1", "--port", "0", "--gpu", "--batch", "1",
                "--zac-threads", "1", "--tts-default-voices-dir", "",
            ],
            cwd=model_path,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env={**os.environ, "ZONOS3_ACCESS_TOKEN": self._token},
        )
        try:
            threading.Thread(target=self._read_startup, daemon=True).start()
            if not self._started.wait(120) or not self._port or not self._gpu_confirmed:
                raise RuntimeError("ZONOS did not start on NVIDIA Vulkan")
            capabilities = self._json("/v2/capabilities")
            if not (
                capabilities.get("speaker_audio_upload")
                and capabilities.get("speaker_embedding_dim") == 192
                and language in capabilities.get("text_norm_languages", [])
            ):
                raise RuntimeError("ZONOS is missing the required language or voice encoder")
            if _CONTROLS - self._json("/v2/controls").get("directions", {}).keys():
                raise RuntimeError("ZONOS is missing required expression controls")
            for voice_id, reference in catalog.references.items():
                self._enroll(voice_id, reference)
            self.synthesize("Die Sprachausgabe ist bereit.", voice_id=self.default_voice)
        except BaseException:
            self.close()
            raise
        atexit.register(self.close)

    def _read_startup(self) -> None:
        assert self._process.stderr is not None
        with self._process.stderr as lines:
            for line in lines:
                if line.startswith("zonos3: backend = Vulkan") and "NVIDIA" in line:
                    self._gpu_confirmed = True
                if match := _LISTENING.match(line):
                    self._port = int(match[1])
                    self._started.set()
        self._started.set()

    def close(self) -> None:
        if self._process.poll() is None:
            self._process.terminate()
            try:
                self._process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self._process.kill()
                self._process.wait()

    def is_ready(self) -> bool:
        return self._process.poll() is None

    def _request(
        self, path: str, body: dict[str, object] | None = None, *,
        work: RequestWork | None = None,
    ) -> bytes:
        if self._process.poll() is not None:
            raise RuntimeError("ZONOS inference worker is unavailable")
        connection = HTTPConnection("127.0.0.1", self._port, timeout=45)
        if work is not None:
            work.checkpoint()
            connection.response_class = partial(_CancellableResponse, work=work)
        headers = {
            "Authorization": f"Bearer {self._token}",
            "X-TTS-Session-ID": self._session,
            "Content-Type": "application/json",
        }
        try:
            connection.request(
                "POST" if body is not None else "GET", path,
                body=json.dumps(body).encode("utf-8") if body is not None else None,
                headers=headers,
            )
            with connection.getresponse() as response:
                if response.status != 200:
                    raise RuntimeError(f"ZONOS returned HTTP {response.status}")
                if path == "/v2/generate" and (
                    response.getheader("X-Audio-Format") != "float32"
                    or response.getheader("X-Audio-Channels") != "1"
                    or response.getheader("X-Audio-Sample-Rate") != str(self.sample_rate)
                ):
                    raise RuntimeError("ZONOS returned an invalid audio format")
                payload = response.read(_MAX_RESPONSE_BYTES + 1)
                if len(payload) > _MAX_RESPONSE_BYTES:
                    raise RuntimeError("ZONOS response exceeds its limit")
                if work is not None:
                    work.checkpoint()
                return payload
        except Exception:
            if work is not None:
                work.checkpoint()
            raise
        finally:
            connection.close()

    def _json(self, path: str, body: dict[str, object] | None = None) -> dict:
        document = json.loads(self._request(path, body))
        if not isinstance(document, dict):
            raise RuntimeError("ZONOS returned an invalid object")
        return document

    def _enroll(self, voice_id: str, reference: Path) -> None:
        with reference.open("rb") as stream:
            audio = stream.read(_MAX_REFERENCE_BYTES + 1)
        if not 0 < len(audio) <= _MAX_REFERENCE_BYTES:
            raise ValueError("voice reference size exceeds the ZONOS limit")
        speaker = self._json("/v2/speakers", {
            "speaker_audio_base64": base64.b64encode(audio).decode("ascii"),
        })
        speaker_id = speaker.get("id")
        if not isinstance(speaker_id, str) or not re.fullmatch(r"spk_[0-9a-f]{12}", speaker_id):
            raise RuntimeError("ZONOS returned an invalid voice id")
        # Force enrollment now so the first real turn reuses cached conditioning.
        embedding = self._json(f"/v2/speakers/{speaker_id}/embedding").get("embedding")
        if not isinstance(embedding, list) or len(embedding) != 192:
            raise RuntimeError("ZONOS did not encode the configured voice")
        self._voices[voice_id] = speaker_id

    def synthesize(self, text: str, *, voice_id: str) -> RenderedPcm:
        return self._render({"text": text}, voice_id)

    def synthesize_segments(self, texts: Iterable[str], *, voice_id: str) -> Iterator[RenderedPcm]:
        for text in texts:
            yield self.synthesize(text, voice_id=voice_id)

    def synthesize_expressive_segments(
        self, texts: Iterable[str], *, voice_id: str,
    ) -> Iterator[RenderedPcm]:
        for text in texts:
            yield self._render(_steer_expression(text), voice_id)

    def synthesize_request_segments(
        self, texts: Iterable[str], *, voice_id: str, expressive: bool, work: RequestWork,
    ) -> Iterator[RenderedPcm]:
        for text in texts:
            request = _steer_expression(text) if expressive else {"text": text}
            yield self._render(request, voice_id, work=work)

    def _render(
        self, request: dict[str, object], voice_id: str, *, work: RequestWork | None = None,
    ) -> RenderedPcm:
        # The native streaming endpoint abandons its inference slot on
        # disconnect. The shared service still publishes a whole framed unit.
        payload = self._request("/v2/generate", {
            **request, "format": "pcm", "stream": True, "language": self.language,
            "speaker_mode": "embedding", "speaker_embedding_id": self._voices[voice_id],
        }, work=work)
        if not payload or len(payload) % 4:
            raise RuntimeError("ZONOS returned missing or incomplete audio")
        samples = np.frombuffer(payload, dtype="<f4")
        if not np.isfinite(samples).all():
            raise RuntimeError("ZONOS returned non-finite audio")
        pcm = np.rint(np.clip(samples, -1.0, 1.0) * 32767.0).astype("<i2", copy=False)
        return RenderedPcm(data=pcm.tobytes(), sample_rate=self.sample_rate)
