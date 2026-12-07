"""Held notes: the aligner ends a word at its last sound it recognises, so a long sung vowel after it
falls into the gap before the next word. extend_holds() moves each word's end on while the separated
vocals keep sounding (dips under 150 ms allowed), up to just before the next word.

Run directly to backfill existing lyrics files from the cached vocal stems:
    python holds.py <lyrics dir>       (skips files already marked "holds": 1)
"""
import json
import sys
from pathlib import Path

import numpy as np

FRAME_S = 0.02
GAP_S = 0.15
MAX_MS = 8000


def envelope(samples: np.ndarray, sr: int) -> np.ndarray:
    hop = int(FRAME_S * sr)
    k = len(samples) // hop
    return np.sqrt((samples[: k * hop].reshape(k, hop) ** 2).mean(1))


def extend_holds(lines, env: np.ndarray) -> int:
    """Lengthens word ends in place; returns how many words changed."""
    words = [w for line in lines for w in line["words"] if w.get("end") is not None]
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
        if end > w["end"] + 100:
            w["end"] = end
            changed += 1
    return changed


def main():
    import soundfile as sf
    cache = Path.home() / ".cache" / "wordsync"
    for path in sorted(Path(sys.argv[1]).glob("*.json")):
        doc = json.loads(path.read_text())
        vocals = cache / str(doc.get("songId")) / "htdemucs" / "source" / "vocals.wav"
        if doc.get("holds") or not vocals.exists():
            continue
        samples, sr = sf.read(str(vocals), dtype="float32")
        if samples.ndim > 1:
            samples = samples.mean(1)
        changed = extend_holds(doc["lines"], envelope(samples, sr))
        doc["holds"] = 1
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=1))
        tmp.replace(path)
        print(f"{changed:4d} words  {doc.get('artist')} - {doc.get('title')}", flush=True)


if __name__ == "__main__":
    main()
