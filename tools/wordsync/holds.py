"""Held notes: the aligner ends a word at its last sound it recognises, so a long sung vowel after it
falls into the gap before the next word. extend_holds() moves each word's end on while the separated
vocals keep sounding (dips under 150 ms allowed), up to just before the next word.

The aligner can also squeeze the next word into the end of the note ("to maaaain-tain" aligned as
"tooooo main-tain"). With the aligner's frame log-probs, a note between two words of one line goes to
the next word instead when it clearly sounds like that word's first vowel rather than this word's last.

Run directly to backfill existing lyrics files from the cached vocal stems:
    python holds.py <lyrics dir>       (skips files that already have a "holds" mark)
"""
import json
import sys
from pathlib import Path

import re

import numpy as np

FRAME_S = 0.02
GAP_S = 0.15
MAX_MS = 8000
NEXT_MARGIN = 1.5   # mean log-prob lead the next word's vowel needs to take the note
NEXT_MIN_MS = 400


def _vowels(romanised: str, last: bool) -> str:
    groups = re.findall(r"[aeiouy]+", romanised)
    if not groups:
        return romanised[-1:] if last else romanised[:1]
    return groups[-1] if last else groups[0]


def _sounds_like_next(a, b, start_ms, end_ms, emission, romanise, tokenize) -> bool:
    em, frame_s = emission
    seg = em[int(start_ms / 1000 / frame_s): int(end_ms / 1000 / frame_s)]
    ra, rb = romanise(a["text"]), romanise(b["text"])
    if len(seg) == 0 or not ra or not rb:
        return False
    ta = tokenize([_vowels(ra, True)])[0]
    tb = tokenize([_vowels(rb, False)])[0]
    score_a = float(seg[:, ta].max(1).values.mean())
    score_b = float(seg[:, tb].max(1).values.mean())
    return score_b - score_a >= NEXT_MARGIN


def envelope(samples: np.ndarray, sr: int) -> np.ndarray:
    hop = int(FRAME_S * sr)
    k = len(samples) // hop
    return np.sqrt((samples[: k * hop].reshape(k, hop) ** 2).mean(1))


def extend_holds(lines, env: np.ndarray, emission=None, romanise=None, tokenize=None) -> int:
    """Lengthens word ends in place (or moves the next word's start back, see above); returns how
    many words changed. emission is (frame log-probs tensor, seconds per frame)."""
    words = [w for line in lines for w in line["words"] if w.get("end") is not None]
    line_of = {id(w): li for li, line in enumerate(lines) for w in line["words"]}
    spans = [env[int(w["start"] / 1000 / FRAME_S): int(w["end"] / 1000 / FRAME_S) + 1] for w in words]
    spans = [s for s in spans if len(s)]
    if not spans:
        return 0
    threshold = 0.2 * float(np.median(np.concatenate(spans)))
    changed = 0
    for i, w in enumerate(words):
        limit = (words[i + 1]["start"] if i + 1 < len(words) else w["end"] + 4000) - 40
        limit = min(limit, w["end"] + MAX_MS)
        frame = int(w["end"] / 1000 / FRAME_S)
        last = t = frame
        while t * FRAME_S * 1000 < limit and t < len(env):
            if env[t] >= threshold:
                last = t
            elif (t - last) * FRAME_S > GAP_S:
                break
            t += 1
        end = min(int((last + 1) * FRAME_S * 1000), limit)
        if end <= w["end"] + 100:
            continue
        nxt = words[i + 1] if i + 1 < len(words) else None
        if (emission is not None and nxt is not None and line_of[id(nxt)] == line_of[id(w)]
                and end - w["end"] >= NEXT_MIN_MS
                and _sounds_like_next(w, nxt, w["end"], end, emission, romanise, tokenize)):
            nxt["start"] = w["end"] + 20
        else:
            w["end"] = end
        changed += 1
    return changed


def main():
    from align import Aligner, SR, WORK, load_16k, romanise
    aligner = None
    for path in sorted(Path(sys.argv[1]).glob("*.json")):
        doc = json.loads(path.read_text())
        vocals = WORK / str(doc.get("songId")) / "htdemucs" / "source" / "vocals.wav"
        if doc.get("holds") or not vocals.exists():
            continue
        wav = load_16k(vocals)
        emission = None
        if doc.get("source") != "whisper":
            aligner = aligner or Aligner()
            em = aligner.emission(wav)
            emission = (em, wav.shape[1] / SR / em.shape[0])
        changed = extend_holds(doc["lines"], envelope(wav[0].numpy(), SR), emission, romanise,
                               aligner.tokenizer if aligner else None)
        doc["holds"] = 2
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=1))
        tmp.replace(path)
        print(f"{changed:4d} words  {doc.get('artist')} - {doc.get('title')}", flush=True)


if __name__ == "__main__":
    main()
