"""Local speech-to-text service: faster-whisper behind an OpenAI-style HTTP endpoint.

    POST /v1/audio/transcriptions   (multipart/form-data, field "file")  ->  {"text": "...", ...}

The assistant starts this process (src/speech/service.ts) and owns its lifetime:
- It listens on 127.0.0.1 only, on a free port, and prints one JSON line with the port once ready.
- Every request needs the token from SPEECH_TOKEN. Localhost alone is not private: any program,
  and any web page in a browser on this computer, can send requests to a local port.
- It exits when its stdin closes, so it can't outlive the assistant, even after a crash.

Audio stays in memory and is never written to disk or logged.
"""

import hmac
import io
import json
import os
import re
import signal
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import av
from faster_whisper import WhisperModel
from faster_whisper.audio import decode_audio

MODEL_DIR = Path(__file__).resolve().parent / "models" / "small"
SAMPLE_RATE = 16_000
MAX_BODY_BYTES = 6 * 1024 * 1024  # the assistant sends at most 5 MB of audio
MAX_SECONDS = int(os.environ.get("SPEECH_MAX_SECONDS", "300"))
LANGUAGE = os.environ.get("SPEECH_LANGUAGE") or None  # None = detect per voice note
THREADS = min(8, os.cpu_count() or 4)
TOKEN = os.environ.get("SPEECH_TOKEN", "")


class BadRequest(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def file_from_multipart(content_type: str, body: bytes) -> bytes:
    """The bytes of the form field named "file"."""
    match = re.search(r'multipart/form-data;.*boundary="?([^";]+)"?', content_type, re.IGNORECASE)
    if not match:
        raise BadRequest(400, "Expected multipart/form-data.")
    delimiter = b"\r\n--" + match.group(1).encode("latin-1")
    # The first delimiter has no line break before it; add one so all of them look the same.
    for part in (b"\r\n" + body).split(delimiter)[1:]:
        headers, separator, content = part.partition(b"\r\n\r\n")
        if separator and re.search(rb'content-disposition:[^\r\n]*[; ]name="file"', headers, re.IGNORECASE):
            return content
    raise BadRequest(400, 'The form has no "file" field.')


def transcribe(model: WhisperModel, audio_bytes: bytes) -> dict:
    try:
        audio = decode_audio(io.BytesIO(audio_bytes), sampling_rate=SAMPLE_RATE)
    except (av.error.FFmpegError, IndexError) as err:  # IndexError: no audio stream
        raise BadRequest(400, "The audio could not be decoded.") from err

    seconds = len(audio) / SAMPLE_RATE
    if seconds > MAX_SECONDS:
        raise BadRequest(413, f"The audio is longer than {MAX_SECONDS} seconds.")
    if seconds == 0:
        return {"text": "", "duration": 0.0, "language": None}

    segments, info = model.transcribe(
        audio,
        language=LANGUAGE,
        beam_size=5,
        # Each 30-second window stands alone: feeding earlier text back in can make Whisper repeat itself.
        condition_on_previous_text=False,
        # Whisper invents text for silence and noise, often confidently. By default that confidence
        # overrides its own no-speech score; None makes the score decide, so such windows are dropped.
        no_speech_threshold=0.6,
        log_prob_threshold=None,
        # No retries at higher temperatures: on a note without words they took 40 seconds.
        temperature=0.0,
    )
    text = " ".join(segment.text.strip() for segment in segments).strip()
    return {"text": text, "duration": round(seconds, 1), "language": info.language}


class Handler(BaseHTTPRequestHandler):
    model: WhisperModel
    timeout = 30  # a stalled client can't block the service

    def do_POST(self) -> None:
        try:
            # Read the body before any refusal: closing with unread data resets the connection,
            # and the client would never see the reason.
            length = self.headers.get("Content-Length", "")
            if not length.isdecimal():
                raise BadRequest(411, "Content-Length is required.")
            if int(length) > MAX_BODY_BYTES:
                raise BadRequest(413, "The audio file is too large.")
            body = self.rfile.read(int(length))
            sent = self.headers.get("Authorization", "").encode("latin-1", "replace")
            if not hmac.compare_digest(sent, f"Bearer {TOKEN}".encode()):
                raise BadRequest(401, "Missing or wrong token.")
            if self.path != "/v1/audio/transcriptions":
                raise BadRequest(404, "Not found.")
            self.reply(200, transcribe(self.model, file_from_multipart(self.headers.get("Content-Type", ""), body)))
        except BadRequest as err:
            self.reply(err.status, {"error": {"message": str(err)}})
        except Exception as err:  # keep serving; the details go to the assistant's terminal
            print(f"{type(err).__name__}: {err}", file=sys.stderr, flush=True)
            self.reply(500, {"error": {"message": "Transcription failed."}})

    def reply(self, status: int, payload: dict) -> None:
        data = json.dumps(payload).encode()
        self.close_connection = True  # the body may not have been read
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args) -> None:
        pass


def exit_with_parent() -> None:
    while sys.stdin.buffer.read(1024):
        pass
    os._exit(0)


def main() -> None:
    if not TOKEN:
        sys.exit("SPEECH_TOKEN is not set. The assistant starts this service; see src/speech/service.ts.")
    # Ctrl+C in the terminal reaches this process too. The assistant decides when we stop.
    signal.signal(signal.SIGINT, signal.SIG_IGN)

    Handler.model = WhisperModel(
        str(MODEL_DIR), device="cpu", compute_type="int8", cpu_threads=THREADS, local_files_only=True
    )
    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=exit_with_parent, daemon=True).start()
    print(json.dumps({"port": server.server_address[1]}), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
