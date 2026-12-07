"""Held notes: the aligner ends a word at its last sound it recognises, so a long
sung vowel after it falls into the gap before the next word. extend_holds() moves each word's end
on while the separated vocals keep sounding (dips under 150 ms allowed), up to just before the next
word. It also stops at a fresh onset: backing vocals and ad-libs keep the envelope up, so a level
alone would stretch a word through the next syllable. The extension is at most 4 s, and a line's
last word never reaches into the next line, so a long ad-lib cannot own the following line.

The aligner can also squeeze the next word into the end of the note ("to maaaain-tain" aligned as
"tooooo main-tain"). With the aligner's frame log-probs, a note between two words of one line goes to
the next word instead when it clearly sounds like that word's first vowel rather than this word's last.

min_lengths() then pads words under 50 ms into the free time around them: the aligner's frame grid
leaves some words one frame long or without any time at all, and the player needs something to show.

Run directly to backfill existing lyrics files from the cached vocal stems:
    python holds.py <lyrics dir>
Extends holds in files without a "holds" mark and applies the minimum word length to every file
("minLen": 50; files that already have it are skipped).
"""
import json
import sys
from pathlib import Path

import re

import numpy as np

FRAME_S = 0.02
GAP_S = 0.15
MAX_MS = 4000       # backing vocals/ad-libs keep the envelope up far past a sung note
ONSET_RATIO = 1.8   # a jump this far above the recent low is a new syllable, not a held vowel
ONSET_WINDOW = 8    # ~150 ms running minimum for the onset test (20 ms frames)
ONSET_RISE = 5      # the rise must follow that low within ~100 ms
NEXT_MARGIN = 1.5   # mean log-prob lead the next word's vowel needs to take the note
NEXT_MIN_MS = 400
MIN_WORD_MS = 50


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


def _new_syllable(env: np.ndarray, t: int, start: int, threshold: float) -> bool:
    """True when frame t jumps to >= 1.8x the low of the last ~150 ms, with that low at most
    ~100 ms back. A sustained vowel has no such rise; the next syllable (or backing vocal/ad-lib)
    does, and the rise is where this word's hold must stop."""
    lo = max(start, t - ONSET_WINDOW)
    if t - lo < 3:
        return False
    window = env[lo:t]
    low_at = int(np.argmin(window))
    if (len(window) - low_at) > ONSET_RISE:  # the low is older than 100 ms: not a fresh onset
        return False
    return float(env[t]) >= threshold and float(env[t]) >= ONSET_RATIO * float(window[low_at])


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
        limit = (words[i + 1]["start"] if i + 1 < len(words) else w["end"] + MAX_MS) - 40
        limit = min(limit, w["end"] + MAX_MS)
        li = line_of[id(w)]
        if lines[li]["words"] and lines[li]["words"][-1] is w and li + 1 < len(lines):
            # The line's last word is followed by the gap/next line: an ad-lib here would
            # otherwise run over the next line even though that line's first word starts later.
            nxt_start = lines[li + 1].get("start")
            if nxt_start is not None:
                limit = min(limit, nxt_start - 40)
        frame = int(w["end"] / 1000 / FRAME_S)
        last = t = frame
        while t * FRAME_S * 1000 < limit and t < len(env):
            if _new_syllable(env, t, frame, threshold):
                last = t - 1  # stop at the frame before the rise
                break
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


def min_lengths(lines, min_ms=MIN_WORD_MS) -> int:
    """Makes every word at least min_ms long in place; returns how many words changed.

    A one-frame word is too short to highlight and digits often get no time at all. Take free
    time first (gap before the next word, then gap after the previous word), and only then
    borrow from the longer neighbour while that neighbour keeps its own minimum. Boundaries move
    together, so words never overlap or reorder, and a start never goes below 0.
    """
    words = [w for line in lines for w in line["words"]
             if w.get("start") is not None and w.get("end") is not None]
    touched = set()
    for i, w in enumerate(words):
        start, end = w["start"], w["end"]
        if end - start >= min_ms:
            continue
        prev = words[i - 1] if i > 0 else None
        nxt = words[i + 1] if i + 1 < len(words) else None
        wanted = start + min_ms
        # 1. grow the end into the gap up to the next word's start
        if nxt is None:
            end = max(end, wanted)
        elif nxt["start"] > end:
            end = min(wanted, nxt["start"])
        # 2. grow the start back into the gap after the previous word, never before 0
        if end - start < min_ms:
            floor = max(0, prev["end"]) if prev is not None else 0
            start = min(start, max(floor, end - min_ms))
        # 3. borrow the rest from the longer neighbour, which must stay >= min_ms
        need = min_ms - (end - start)
        if need > 0 and (prev is not None or nxt is not None):
            pair = [n for n in (prev, nxt) if n is not None]
            pair.sort(key=lambda n: n["end"] - n["start"], reverse=True)
            for n in pair:
                take = min(need, max(0, (n["end"] - n["start"]) - min_ms))
                if take <= 0:
                    continue
                if n is nxt:
                    end += take
                    n["start"] += take
                else:
                    start -= take
                    n["end"] -= take
                touched.add(id(n))
                need -= take
                if need <= 0:
                    break
        if (start, end) != (w["start"], w["end"]):
            w["start"], w["end"] = start, end
            touched.add(id(w))
    return len(touched)


REAL_OVERLAP_MS = 1000
REAL_OVERLAP_CONF = 0.3
PAREN_OVERLAP_MS = 800


def _parenthesised(text: str) -> bool:
    t = text.strip()
    return t.startswith("(") and t.endswith(")")


def fix_overlaps(lines) -> int:
    """Trims timing glitches where a word starts before the previous one ended; returns the count.

    Lines are aligned separately, so a line's first word can start a little before the previous
    line's last word ends. Inside one line that is always a glitch. Across lines it is kept when it
    looks like a real second voice: a parenthesised line (backing vocals), or an overlap of at least
    1 s between two confident words. Fast rap lines routinely overlap by 0.3-0.6 s at the seams
    without any second voice, so smaller overlaps are trimmed. The app shows those as two voices.
    """
    fixed = 0
    prev = None
    prev_line = None
    for line in lines:
        for w in line["words"]:
            if w.get("start") is None or w.get("end") is None:
                continue
            if prev is not None and w["start"] < prev["end"]:
                overlap = prev["end"] - w["start"]
                across = prev_line is not line
                # Even backing-vocal lines only count when the overlap is long enough to read as
                # a second voice; shorter ones are seams between consecutive lines.
                real = across and (
                    ((_parenthesised(line.get("text", "")) or _parenthesised(prev_line.get("text", "")))
                     and overlap >= PAREN_OVERLAP_MS)
                    or (overlap >= REAL_OVERLAP_MS and (prev.get("conf") or 0) >= REAL_OVERLAP_CONF
                        and (w.get("conf") or 0) >= REAL_OVERLAP_CONF))
                if not real:
                    # End the earlier word where the next starts (keeping its minimum); if the next
                    # word started even before that (aligner put it out of order), move it after
                    # the earlier word and keep at least the minimum length.
                    prev["end"] = max(prev["start"] + MIN_WORD_MS, w["start"])
                    if w["start"] < prev["end"]:
                        w["start"] = prev["end"]
                        w["end"] = max(w["end"], w["start"] + MIN_WORD_MS)
                    fixed += 1
            prev, prev_line = w, line
    return fixed


def main():
    from align import Aligner, SR, WORK, load_16k, romanise
    aligner = None
    for path in sorted(Path(sys.argv[1]).glob("*.json")):
        doc = json.loads(path.read_text())
        if doc.get("minLen") == MIN_WORD_MS and doc.get("overlaps") == 4:  # already cleaned
            continue
        vocals = WORK / str(doc.get("songId")) / "htdemucs" / "source" / "vocals.wav"
        held = 0
        if not doc.get("holds") and vocals.exists():
            wav = load_16k(vocals)
            emission = None
            if doc.get("source") != "whisper":
                aligner = aligner or Aligner()
                em = aligner.emission(wav)
                emission = (em, wav.shape[1] / SR / em.shape[0])
            held = extend_holds(doc["lines"], envelope(wav[0].numpy(), SR), emission, romanise,
                                aligner.tokenizer if aligner else None)
            doc["holds"] = 2
        # The minimum length is a timeline fix only, so it also runs for files that already
        # have their holds; no audio is needed for it.
        trimmed = fix_overlaps(doc["lines"])
        padded = min_lengths(doc["lines"])
        doc["minLen"] = MIN_WORD_MS
        doc["overlaps"] = 4
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=1))
        tmp.replace(path)
        print(f"{held:4d} held, {padded:4d} padded, {trimmed:4d} trimmed  {doc.get('artist')} - {doc.get('title')}",
              flush=True)


if __name__ == "__main__":
    main()
