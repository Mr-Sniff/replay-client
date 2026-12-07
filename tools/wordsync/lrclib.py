"""LRCLIB lyrics lookup (https://lrclib.net), Python standard library only.

    lyrics = lrclib.fetch(artist, title, album, duration_s)

fetch() returns {"id": int | None, "synced": [{"start": ms, "value": text}] | None,
"plain": str | None}, or None when LRCLIB has nothing usable. An entry marked `instrumental` is
treated as nothing (None): the caller then falls back to Whisper exactly as for a song without
lyrics, and the silent-vocals filter there drops any invented lines.

The parser handles [mm:ss.xx] and [mm:ss.xxx], several timestamps on one line and the [offset:]
tag; other metadata tags ([ar:], [ti:], …) carry no lyrics and are dropped.
"""
import json
import re
import urllib.error
import urllib.parse
import urllib.request

BASE = "https://lrclib.net/api"
UA = "replay-player-wordsync (https://github.com/)"  # no personal data in the request
TIMEOUT = 10
NEAR_S = 3  # a search result must be within this many seconds of the local file

TIME = re.compile(r"\[(\d+):(\d{1,2}(?:\.\d{1,3})?)\]")
ENHANCED = re.compile(r"<\d+:\d{1,2}(?:\.\d{1,3})?>")


def _get(path, params):
    url = f"{BASE}/{path}?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
        return json.load(r)


def parse_lrc(text):
    """LRC text → [{"start": ms, "value": line}], sorted by start; [offset:] applied to all lines."""
    rows, offset = [], 0
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        stamps, pos = [], 0
        while m := TIME.match(line, pos):  # several stamps can precede one text
            stamps.append(m)
            pos = m.end()
        if not stamps:
            om = re.match(r"\[offset:\s*([+-]?\d+)\s*\]", line, re.I)
            if om:
                offset = int(om.group(1))
            continue  # metadata tag: no lyric text
        value = ENHANCED.sub("", line[pos:]).strip()  # drop leftover word-level LRC stamps
        if not value:
            continue
        for m in stamps:
            start = int(round((int(m.group(1)) * 60 + float(m.group(2))) * 1000))
            rows.append((start, value))
    rows = [{"start": start + offset, "value": value} for start, value in rows]
    rows.sort(key=lambda r: r["start"])
    return rows


def _closest(results, duration_s):
    """The search result closest in duration to the local file, preferring one with synced lyrics."""
    if not isinstance(results, list) or not duration_s:
        return None
    near = [r for r in results
            if not r.get("instrumental") and r.get("duration") is not None
            and abs(float(r["duration"]) - float(duration_s)) <= NEAR_S]
    if not near:
        return None
    near.sort(key=lambda r: (0 if r.get("syncedLyrics") else 1,
                             abs(float(r["duration"]) - float(duration_s))))
    return near[0]


def _lyrics(record):
    if not isinstance(record, dict) or record.get("instrumental"):
        return None
    synced = parse_lrc(record.get("syncedLyrics") or "")
    plain = (record.get("plainLyrics") or "").strip() or None
    if not synced and not plain:
        return None
    return {"id": record.get("id"), "synced": synced or None, "plain": plain}


def fetch(artist, title, album, duration_s):
    """Look a song up on LRCLIB; see the module docstring for the result shape."""
    if not artist or not title:
        return None
    try:
        record = _get("get", {"artist_name": artist, "track_name": title,
                              "album_name": album or "", "duration": int(round(duration_s or 0))})
    except urllib.error.HTTPError:
        record = None  # the exact-match endpoint is strict; the search below is the fallback
    except Exception:  # noqa: BLE001 - LRCLIB is a bonus, never a reason to fail the song
        return None
    if isinstance(record, dict):
        return _lyrics(record)
    try:
        results = _get("search", {"artist_name": artist, "track_name": title})
    except Exception:  # noqa: BLE001
        return None
    pick = _closest(results, duration_s)
    return _lyrics(pick) if pick else None
