"""Shared paths, song list, lyrics cache and text helpers for the word-sync benchmark.

Stdlib only (no torch): score.py runs in any environment and imports this.

Roots:
  live cache   ~/.cache/wordsync/<songId>/           (Demucs stems, original audio)
  bench cache  ~/.cache/wordsync-bench/<songId>/     (RoFormer stem and other bench stems)
               ~/.cache/wordsync-bench/out/<variant>/<songId>.json
               ~/.cache/wordsync-bench/whisper/<songId>.<mix|vocals>.json
               ~/.cache/wordsync-bench/lyrics/<songId>.json
               ~/.cache/wordsync-bench/results.json

Override the roots with WORDSYNC_WORK and WORDSYNC_BENCH.
"""
import json
import os
import re
import sys
import time
import unicodedata
from pathlib import Path

HERE = Path(__file__).resolve().parent          # tools/wordsync/bench
TOOL = HERE.parent                              # tools/wordsync
if str(TOOL) not in sys.path:
    sys.path.insert(0, str(TOOL))

WORK = Path(os.environ.get("WORDSYNC_WORK", str(Path.home() / ".cache" / "wordsync")))
BENCH = Path(os.environ.get("WORDSYNC_BENCH", str(Path.home() / ".cache" / "wordsync-bench")))

SR = 16000


def log(*a):
    print(f"[{time.strftime('%H:%M:%S')}]", *a, flush=True)


# --- song list -------------------------------------------------------------

def songs():
    return json.loads((HERE / "songs.json").read_text())


def songs_by_id():
    return {s["songId"]: s for s in songs()}


def pick_songs(ids=None):
    """All songs, or the ones named on the command line, in the list's order."""
    all_songs = songs()
    if not ids:
        return all_songs
    wanted = set(ids)
    chosen = [s for s in all_songs if s["songId"] in wanted]
    missing = wanted - {s["songId"] for s in chosen}
    if missing:
        raise SystemExit(f"unknown songId(s): {', '.join(sorted(missing))}")
    return chosen


# --- audio paths -----------------------------------------------------------

def source_file(song_id) -> Path | None:
    """The original download in the live cache, whatever its extension."""
    found = sorted((WORK / song_id).glob("source.*"))
    return found[0] if found else None


def demucs_vocals(song_id) -> Path:
    """Demucs vocals stem written by align.py/align_variants (source.<ext> -> htdemucs/source)."""
    return WORK / song_id / "htdemucs" / "source" / "vocals.wav"


def roformer_vocals(song_id) -> Path:
    return BENCH / song_id / "roformer_vocals.wav"


def ensure_source(song_id) -> Path:
    """Return the original audio, downloading it from Navidrome on first use."""
    src = source_file(song_id)
    if src:
        return src
    import subsonic
    song = subsonic.call("getSong", id=song_id)["song"]
    dst = WORK / song_id / f"source.{song.get('suffix', 'audio')}"
    dst.parent.mkdir(parents=True, exist_ok=True)
    log(f"downloading {song.get('artist')} - {song.get('title')}")
    subsonic.download(song_id, dst)
    return dst


# --- lyrics ----------------------------------------------------------------

def _lyrics_path(song_id) -> Path:
    return BENCH / "lyrics" / f"{song_id}.json"


def load_lyrics(song_id, refresh=False):
    """Synced Navidrome lyric lines (ms start + text), cached on first fetch.

    Returns {"songId", "synced": [{"start": ms, "value": text}], "plain": str | None}.
    Empty-text lines are dropped, exactly like align.py does before aligning.
    """
    path = _lyrics_path(song_id)
    if path.exists() and not refresh:
        return json.loads(path.read_text())
    import subsonic
    structured = subsonic.lyrics(song_id)
    synced = next((l for l in structured if l.get("synced")), None)
    plain = next((l for l in structured if not l.get("synced")), None)
    lines = [
        {"start": int(l.get("start", 0)), "value": str(l.get("value", "")).strip()}
        for l in (synced or {}).get("line", [])
        if str(l.get("value", "")).strip()
    ]
    body = "\n".join(str(l.get("value", "")) for l in (plain or {}).get("line", [])).strip()
    doc = {"songId": song_id, "synced": lines, "plain": body or None,
           "fetchedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc, ensure_ascii=False, indent=1))
    log(f"lyrics: {len(lines)} synced line(s) cached for {song_id}")
    return doc


def reference_text(song_id):
    """Plain concatenation of the lyrics, for Whisper WER: synced lines if any, else plain."""
    doc = load_lyrics(song_id)
    if doc["synced"]:
        return " ".join(l["value"] for l in doc["synced"])
    return doc.get("plain") or ""


# --- text helpers (kept dependency-free for score.py) ----------------------

def romanise(word: str) -> str:
    """Same normalisation as align.romanise: MMS_FA-style a-z + apostrophe."""
    w = unicodedata.normalize("NFKD", str(word).lower())
    w = "".join(c for c in w if not unicodedata.combining(c))
    w = w.replace("’", "'").replace("ø", "o").replace("æ", "ae").replace("ß", "ss")
    return re.sub(r"[^a-z']", "", w).strip("'")


def normalise_text(text: str) -> str:
    """Lowercase, strip punctuation and apostrophes, collapse whitespace (for WER)."""
    t = unicodedata.normalize("NFC", str(text).lower())
    for dash in ("–", "—", "−"):
        t = t.replace(dash, " ")
    t = t.replace("’", "'").replace("‘", "'").replace("`", "'")
    t = t.replace("'", "")
    t = re.sub(r"[^\w\s]", " ", t, flags=re.UNICODE)
    return re.sub(r"\s+", " ", t).strip()


def wer(ref: str, hyp: str):
    """Word-level edit distance / reference words. None for an empty reference."""
    r = normalise_text(ref).split()
    h = normalise_text(hyp).split()
    if not r:
        return None
    prev = list(range(len(h) + 1))
    for i, rw in enumerate(r, 1):
        cur = [i] + [0] * len(h)
        for j, hw in enumerate(h, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (rw != hw))
        prev = cur
    return prev[-1] / len(r)
