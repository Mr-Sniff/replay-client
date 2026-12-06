#!/usr/bin/env python3
"""Word-sync worker: turns Replay Player requests into word-synced lyrics.

    python worker.py

Polls <data>/wordsync/requests/*.json every 10 s (data defaults to the Replay site's data
directory, override with WORDSYNC_DATA). The oldest `queued` request is marked `processing`,
align.py runs with --out <data>/lyrics (where the site serves it from), and the request ends as
`done` or `failed`. Its log lines become the request's `stage`, so the app can show progress.
One song at a time. A request still `processing` at startup was interrupted by a crash and is
re-queued.

Run it from a systemd user unit (wordsync.service) with the venv at ~/opt/wordsync.
"""
import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = Path(os.environ.get("WORDSYNC_DATA", "/mnt/main/dev/music-tracker/app/data"))
REQUESTS = DATA / "wordsync" / "requests"
LYRICS = DATA / "lyrics"
POLL_SECONDS = float(os.environ.get("WORDSYNC_POLL", "10"))
ALIGN = HERE / "align.py"

STAMP = re.compile(r"^\[\d\d:\d\d:\d\d\]\s*")

# align.py log line → stage text for the app. First match wins.
STAGES = [
    ("downloading", "downloading audio"),
    ("demucs: separating", "separating vocals"),
    ("vocals ready", "aligning lyrics"),
    ("aligning", "aligning lyrics"),
    ("whisper: loading", "loading whisper"),
    ("whisper:", "transcribing"),
    ("cross-check", "checking alignment"),
    ("dropped", "filtering lines"),
    ("done:", "finishing"),
]


def log(*args):
    print(f"[{time.strftime('%H:%M:%S')}]", *args, flush=True)


def now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def load(path):
    try:
        doc = json.loads(path.read_text())
        return doc if isinstance(doc, dict) else None
    except (OSError, ValueError):
        return None


def save(path, doc):
    """Atomic write: a temp file in the same directory, then rename over the request."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False))
    os.replace(tmp, path)


def request_paths():
    try:
        return sorted(REQUESTS.glob("*.json"))
    except OSError:
        return []


def requeue_interrupted():
    """A `processing` request at startup means the worker died mid-song; put it back in line."""
    for path in request_paths():
        doc = load(path)
        if not doc or doc.get("status") != "processing":
            continue
        doc["status"] = "queued"
        doc["stage"] = None
        doc["error"] = None
        doc["updatedAt"] = now()
        save(path, doc)
        log(f"re-queued interrupted request {doc.get('songId') or path.stem}")


def next_request():
    queued = []
    for path in request_paths():
        doc = load(path)
        if doc and doc.get("status") == "queued":
            queued.append((doc.get("requestedAt") or "", path.name, path, doc))
    if not queued:
        return None
    queued.sort(key=lambda item: (item[0], item[1]))
    return queued[0][2], queued[0][3]


def stage_for(line):
    text = STAMP.sub("", line).strip()
    for needle, stage in STAGES:
        if needle in text:
            return stage
    return None


def short_error(line):
    text = STAMP.sub("", line).strip()
    return (text or "align.py failed")[:200]


def update(path, doc, **fields):
    doc = dict(doc)
    doc.update(fields)
    doc["updatedAt"] = now()
    save(path, doc)
    return doc


def process(path, request):
    song_id = str(request.get("songId") or path.stem)
    out = LYRICS / f"{song_id}.json"
    if out.exists():
        log(f"{song_id}: already word-synced")
        update(path, request, status="done", stage=None, error=None)
        return

    log(f"{song_id}: starting ({request.get('title') or ''} — {request.get('artist') or ''})")
    request = update(path, request, status="processing", stage="starting", error=None)
    last_line = ""
    stage = "starting"
    env = dict(os.environ, PYTHONUNBUFFERED="1")
    try:
        proc = subprocess.Popen(
            [sys.executable, str(ALIGN), song_id, "--out", str(LYRICS)],
            cwd=str(HERE),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
        try:
            if proc.stdout is None:
                raise RuntimeError("align.py has no output pipe")
            for raw in proc.stdout:
                line = raw.rstrip("\n")
                if not line.strip():
                    continue
                # Progress bars (Demucs/tqdm) are not useful as an error message.
                if "%|" not in line and "it/s]" not in line and "seconds/s]" not in line:
                    last_line = line
                mapped = stage_for(line)
                if mapped and mapped != stage:
                    stage = mapped
                    request = update(path, request, stage=stage)
                    log(f"{song_id}: {stage}")
            code = proc.wait()
        except BaseException:
            proc.terminate()
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            raise
    except Exception as exc:  # noqa: BLE001 - the request records the failure
        log(f"{song_id}: worker error: {exc}")
        update(path, request, status="failed", stage=None, error=short_error(str(exc)))
        return

    if code == 0 and out.exists():
        log(f"{song_id}: done")
        update(path, request, status="done", stage=None, error=None)
        return
    # Killed by a signal: the service was stopped (requeue), or the kernel ran out of memory
    # (requeue a couple of times; a song that keeps doing it is marked failed).
    if code is not None and code < 0:
        kills = int(request.get("kills") or 0) + (0 if STOPPING else 1)
        if STOPPING or kills < 3:
            log(f"{song_id}: interrupted (signal {-code}), back in the queue")
            update(path, request, status="queued", stage=None, error=None, kills=kills)
            return
        update(path, request, status="failed", stage=None, kills=kills,
               error="The server ran out of memory on this song three times.")
        return
    message = short_error(last_line) if last_line else f"align.py exited with code {code}"
    log(f"{song_id}: failed: {message}")
    update(path, request, status="failed", stage=None, error=message)


STOPPING = False


def main():
    REQUESTS.mkdir(parents=True, exist_ok=True)
    log(f"word-sync worker watching {REQUESTS} (out {LYRICS})")
    requeue_interrupted()

    stopping = False

    def stop(signum, _frame):
        global STOPPING
        nonlocal stopping
        stopping = True
        STOPPING = True
        log(f"signal {signum}: stopping after the current song")

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    while not stopping:
        try:
            item = next_request()
        except Exception as exc:  # noqa: BLE001 - keep the service alive
            log(f"scan failed: {exc}")
            item = None
        if item is None:
            time.sleep(POLL_SECONDS)
            continue
        path, request = item
        try:
            process(path, request)
        except Exception as exc:  # noqa: BLE001 - one broken request must not stop the queue
            log(f"request {path.name} failed: {exc}")
            doc = load(path) or request
            update(path, doc, status="failed", stage=None, error=short_error(str(exc)))
    log("worker stopped")


if __name__ == "__main__":
    main()
