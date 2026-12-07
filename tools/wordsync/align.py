"""Word-synced lyrics experiment.

    python align.py <navidrome-song-id> [--lang sv] [--out DIR]

A copy of align.py with these changes:
- lyrics also come from LRCLIB when Navidrome has none (synced > plain),
- synced line times are corrected by one global offset estimated from Whisper before aligning,
  with sequential alignment windows that tolerate overlapping lines,
- digit runs are spelled out for the aligner (which only reads romanised letters),
- words shorter than 50 ms are padded into the free time around them.

1. Downloads the original file from Navidrome.
2. Separates the vocals with Demucs (htdemucs, two stems).
3. Lyrics, by priority:
   - line-synced lyrics (Navidrome, then LRCLIB): each line's words are force-aligned inside that
     line's window;
   - plain lyrics (Navidrome, then LRCLIB): the whole text is force-aligned against the whole song;
   - no lyrics: faster-whisper transcribes the vocals (lines + words).
   Without --lang, Whisper auto-detects the language and the result is stored in the JSON `lang`.
   Alignment uses torchaudio's MMS_FA model (multilingual, romanised text).
4. With synced lines, a cross-check: Whisper's own word timestamps on the vocals are compared with
   the aligned words (share of words Whisper heard within 0.5 s), so results can be judged without
   listening. The same Whisper result is used to correct the line times first.

Writes <out>/<id>.json (Replay word-lyrics format) and <id>.lrc (enhanced LRC, for eyeballing).
"""
import argparse, json, os, re, statistics, subprocess, sys, time, unicodedata
from pathlib import Path

import torch
import torchaudio

import lrclib
import subsonic
from holds import MIN_WORD_MS, envelope, extend_holds, fix_overlaps, min_lengths
from spell_numbers import spell

WORK = Path(os.environ.get("WORDSYNC_WORK", str(Path.home() / ".cache" / "wordsync")))
SR = 16000
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"


def log(*a):
    print(f"[{time.strftime('%H:%M:%S')}]", *a, flush=True)


def romanise(word: str) -> str:
    """MMS_FA understands a-z and the apostrophe; strip accents (å→a, ö→o, é→e)."""
    w = unicodedata.normalize("NFKD", word.lower())
    w = "".join(c for c in w if not unicodedata.combining(c))
    w = w.replace("’", "'").replace("ø", "o").replace("æ", "ae").replace("ß", "ss")
    return re.sub(r"[^a-z']", "", w).strip("'")


def words_of(text: str, lang: str | None = None):
    """Display words and their romanised form; words that romanise to nothing are kept for display.

    Digits are spelled before romanising because the aligner only knows letters: "22" would
    otherwise give it nothing to align and the word would get no timing.
    """
    out = []
    for raw in text.split():
        out.append((raw, romanise(spell(raw, lang))))
    return out


# Demucs keeps the whole song (all stems, float32) in RAM; past ~5 min that alone outgrows the
# worker's 2.8 GB cap and the OOM killer ends the run. Long songs are separated in chunks.
CHUNK_S = 150


def duration_s(src: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(src)],
        check=True, capture_output=True, text=True,
    ).stdout.strip()
    try:
        return float(out)
    except ValueError:
        return 0.0


def demucs(src: Path, out_dir: Path) -> Path:
    subprocess.run(
        [sys.executable, "-m", "demucs", "-n", "htdemucs", "--two-stems", "vocals", "-d", DEVICE,
         "--segment", "7", "-j", "1", "-o", str(out_dir), str(src)],
        check=True,
    )
    return out_dir / "htdemucs" / src.stem / "vocals.wav"


def separate(src: Path, dst_dir: Path) -> Path:
    vocals = dst_dir / "htdemucs" / src.stem / "vocals.wav"
    if vocals.exists():
        return vocals
    length = duration_s(src)
    if length <= CHUNK_S * 1.6:
        log("demucs: separating vocals on", DEVICE)
        return demucs(src, dst_dir)

    chunk_dir = dst_dir / "chunks"
    chunk_dir.mkdir(parents=True, exist_ok=True)
    parts = []
    count = int(length // CHUNK_S) + (1 if length % CHUNK_S > 1 else 0)
    for i in range(count):
        part = chunk_dir / f"part{i:02d}.flac"
        log(f"demucs: separating vocals on {DEVICE}, part {i + 1}/{count}")
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-ss", str(i * CHUNK_S), "-t", str(CHUNK_S), "-i", str(src),
             "-c:a", "flac", str(part)],
            check=True,
        )
        parts.append(demucs(part, chunk_dir))
    listing = chunk_dir / "parts.txt"
    listing.write_text("".join(f"file '{p}'\n" for p in parts))
    vocals.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(listing), "-c", "copy",
         str(vocals)],
        check=True,
    )
    return vocals


def load_16k(path: Path) -> torch.Tensor:
    wav, sr = torchaudio.load(str(path))
    wav = wav.mean(0, keepdim=True)
    if sr != SR:
        wav = torchaudio.functional.resample(wav, sr, SR)
    return wav


class Aligner:
    def __init__(self):
        bundle = torchaudio.pipelines.MMS_FA
        self.model = self._load_lean(bundle)
        self.tokenizer = bundle.get_tokenizer()
        self.aligner = bundle.get_aligner()

    @staticmethod
    def _load_lean(bundle):
        """bundle.get_model() holds two 1.2 GB copies in RAM; build on the meta device and assign
        memory-mapped weights instead, then move straight to the GPU."""
        from torchaudio.pipelines._wav2vec2 import utils
        bundle.get_model.__func__  # (keeps the public API as the reference)
        path = Path(torch.hub.get_dir()) / "checkpoints" / "model.pt"
        if not path.exists():
            torch.hub.load_state_dict_from_url(bundle._path)
        state = torch.load(str(path), mmap=True, weights_only=True, map_location="cpu")
        if bundle._remove_aux_axis:
            utils._remove_aux_axes(state, bundle._remove_aux_axis)
        with torch.device("meta"):
            model = utils._get_model(bundle._model_type, bundle._params)
        model.load_state_dict(state, assign=True)
        model = model.to(DEVICE)
        del state
        model = utils._extend_model(model, normalize_waveform=bundle._normalize_waveform,
                                    apply_log_softmax=True, append_star=True)
        return model.to(DEVICE).eval()

    @torch.inference_mode()
    def emission(self, wav: torch.Tensor) -> torch.Tensor:
        """Frame log-probs, computed in 30 s chunks so long songs fit in 4 GB."""
        chunk, outs = SR * 30, []
        for start in range(0, wav.shape[1], chunk):
            piece = wav[:, start:start + chunk]
            if piece.shape[1] < 400:
                break
            em, _ = self.model(piece.to(DEVICE))
            outs.append(em[0].cpu())
        return torch.cat(outs, 0)

    def align(self, wav: torch.Tensor, words):
        """words: [(display, romanised)]. Returns [(display, start_s, end_s, score)] for the window."""
        keep = [(d, r) for d, r in words if r]
        if not keep:
            return []
        em = self.emission(wav)
        frame_s = wav.shape[1] / SR / em.shape[0]
        tokens = self.tokenizer([r for _, r in keep])
        if sum(len(t) for t in tokens) >= em.shape[0]:
            return []
        spans = self.aligner(em, tokens)
        out = []
        for (display, _), span in zip(keep, spans):
            start = span[0].start * frame_s
            end = span[-1].end * frame_s
            score = sum(s.score * len(s) for s in span) / sum(len(s) for s in span)
            out.append((display, start, end, score))
        return out


def whisper_words(audio_16k, lang):
    from faster_whisper import WhisperModel
    log("whisper: loading large-v3-turbo")
    model = WhisperModel("large-v3-turbo", device=DEVICE, compute_type="int8" if DEVICE == "cuda" else "int8")
    segments, info = model.transcribe(audio_16k, language=lang, word_timestamps=True, vad_filter=True,
                                      beam_size=5, condition_on_previous_text=False)
    lines = []
    for seg in segments:
        words = [(w.word.strip(), w.start, w.end, w.probability) for w in (seg.words or []) if w.word.strip()]
        if words:
            lines.append({"start": seg.start, "end": seg.end, "text": seg.text.strip(), "words": words})
    log(f"whisper: {len(lines)} lines, language {info.language} ({info.language_probability:.2f})")
    del model
    return lines, info.language


def estimate_offset_global(aligner, wav, lines, lang):
    """One shift (seconds) from aligning every lyric word over the whole song in a single pass.

    Returns (offset, lines_used); lines_used is 0 when the lines disagree (spread of 0.6 s or more)
    or fewer than 6 lines could be placed, so the caller keeps the LRC times or tries Whisper.
    """
    flat, owner = [], []
    for li, line in enumerate(lines):
        for w in words_of(str(line.get("value", "")), lang):
            flat.append(w)
            owner.append(li)
    try:
        aligned = aligner.align(wav, flat)
    except Exception as exc:  # out of memory on a very long song: skip the global pass
        log("global alignment failed:", str(exc)[:120])
        return 0.0, 0
    keep_owner = [o for (d, r), o in zip(flat, owner) if r]
    first = {}
    for (d, s, e, sc), o in zip(aligned, keep_owner):
        first.setdefault(o, s)
    deltas = [first[li] - lines[li].get("start", 0) / 1000 for li in first]
    if len(deltas) < 6:
        return 0.0, 0
    med = statistics.median(deltas)
    spread = statistics.median([abs(d - med) for d in deltas])
    if spread >= 0.6:
        log(f"global alignment: lines disagree (median {med:+.2f} s, spread {spread:.2f} s)")
        return 0.0, 0
    return max(-8.0, min(8.0, med)), len(deltas)


def estimate_offset(lines, heard, lang=None):
    """One global shift in seconds between the lyrics' line times and Whisper's word times.

    A line matches on its first (or, failing that, second) word of 3+ letters that Whisper heard
    within ±4 s of the line start; later words sit at an unknown place in the line, so their delta
    would only add noise. The median is trusted only when enough lines agree on it, so a cover, a
    live version or a wrong language leaves the LRC times alone. Returns (offset, match_count).
    """
    pool = {}
    for line in heard:
        for word, s, _, _ in line["words"]:
            r = romanise(word)
            if len(r) >= 3:
                pool.setdefault(r, []).append(s)
    deltas = []
    for line in lines:
        start = line.get("start", 0) / 1000
        eligible = [r for _, r in words_of(str(line.get("value", "")), lang) if len(r) >= 3]
        for r in eligible[:2]:
            near = [s for s in pool.get(r, []) if abs(s - start) <= 4]
            if near:
                # The word's position inside the line is assumed 0; true for the first word.
                deltas.append(min(near, key=lambda s: abs(s - start)) - start)
                break
    if len(deltas) < 6:
        return 0.0, len(deltas)
    med = statistics.median(deltas)
    spread = statistics.median([abs(d - med) for d in deltas])
    if spread >= 0.6:
        return 0.0, len(deltas)
    return max(-5.0, min(5.0, med)), len(deltas)


def ms(s):
    return int(round(s * 1000))


def to_lrc(lines):
    def t(s):
        return f"{int(s // 60):02d}:{s % 60:05.2f}"
    out = []
    for line in lines:
        parts = [f"[{t(line['start'] / 1000)}]"]
        for w in line["words"]:
            parts.append(f"<{t(w['start'] / 1000)}>{w['text']}")
        out.append(" ".join(parts))
    return "\n".join(out) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("song_id")
    ap.add_argument("--lang", default=None, help="Whisper language for transcription/cross-check (en, sv…)")
    ap.add_argument("--out", default=str(WORK / "out"))
    ap.add_argument("--no-check", action="store_true")
    args = ap.parse_args()

    song = subsonic.call("getSong", id=args.song_id)["song"]
    title = f"{song.get('artist')} - {song.get('title')}"
    log("song:", title)
    work = WORK / args.song_id
    work.mkdir(parents=True, exist_ok=True)
    src = work / f"source.{song.get('suffix', 'audio')}"
    if not src.exists():
        log("downloading")
        subsonic.download(args.song_id, src)
    t0 = time.time()
    vocals = separate(src, work)
    log(f"vocals ready ({time.time() - t0:.0f}s)")

    structured = subsonic.lyrics(args.song_id)
    nav_synced = next((l for l in structured if l.get("synced")), None)
    nav_plain = next((l for l in structured if not l.get("synced")), None)
    wav = load_16k(vocals)
    duration = wav.shape[1] / SR

    # Ask LRCLIB only when Navidrome has no synced lyrics; synced Navidrome lyrics come from the
    # user's own library, so they always win.
    lr = None
    if not nav_synced:
        log("lyrics: no synced lyrics in Navidrome, asking LRCLIB")
        lr = lrclib.fetch(song.get("artist"), song.get("title"), song.get("album"),
                          song.get("duration") or duration)

    # Both sources give synced lines as [{"start": ms, "value": text}].
    nav_lines = [l for l in (nav_synced["line"] if nav_synced else []) if str(l.get("value", "")).strip()]
    lr_lines = [l for l in ((lr or {}).get("synced") or []) if str(l.get("value", "")).strip()]
    synced_lines, plain_text, source = None, None, None
    if nav_lines:
        source, synced_lines = "navidrome-synced", nav_lines
    elif lr_lines:
        source, synced_lines = "lrclib-synced", lr_lines
    elif nav_plain:
        source = "navidrome-plain"
        plain_text = "\n".join(str(l.get("value", "")) for l in nav_plain["line"])
    elif (lr or {}).get("plain"):
        source, plain_text = "lrclib-plain", lr["plain"]

    result_lines, line_offset = [], 0.0
    emission = tokenize = None
    heard = detected_lang = None  # Whisper's words; also feeds the cross-check below

    if synced_lines and not args.no_check:
        # Whisper runs before the synced alignment: its word times give the global offset between
        # the lyric times and the audio, and the same result serves as the cross-check (only once).
        heard, detected_lang = whisper_words(wav[0].numpy(), args.lang)

    if synced_lines or plain_text:
        aligner = Aligner()
        if synced_lines:
            # Line times can be off (a whole line late in some LRC files). Align the full lyrics
            # over the whole song once: that keeps the order of repeated lines ("Oh, oh" x4), which
            # Whisper word matching cannot, and its line starts give the shift. Whisper matches are
            # the fallback when the global pass does not agree with itself.
            line_offset, offset_matches = estimate_offset_global(aligner, wav, synced_lines,
                                                                 args.lang or detected_lang)
            how = "global alignment"
            if offset_matches == 0 and heard is not None:
                line_offset, offset_matches = estimate_offset(synced_lines, heard, args.lang or detected_lang)
                how = "whisper"
            log(f"line offset {line_offset * 1000:+.0f} ms from {offset_matches} line(s) ({how})")
            synced_lines = [dict(l, start=max(0, l.get("start", 0) + ms(line_offset))) for l in synced_lines]
            log(f"aligning {len(synced_lines)} synced lines ({source})")
            prev_end = 0.0  # where the previous line's last aligned word ended
            for i, line in enumerate(synced_lines):
                start = line.get("start", 0) / 1000
                nxt = (synced_lines[i + 1].get("start", 0) / 1000 if i + 1 < len(synced_lines)
                       else min(duration, start + 10))
                # Sequential windows: start after the previous line's words. A window running far past
                # the next line's start lets the aligner spread a line into the next one and the
                # error then carries down the song, so keep that margin small.
                a = max(prev_end, start - 0.6, 0.0)
                b = min(duration, nxt + 0.25)
                if b - a < 0.2:  # degenerate window (bad previous line); use this line's own span
                    a, b = max(0.0, start - 1.0), min(duration, start + 2.0)
                aligned = aligner.align(wav[:, int(a * SR):int(b * SR)],
                                        words_of(line["value"], args.lang or detected_lang))
                words = [{"text": d, "start": ms(a + s), "end": ms(a + e), "conf": round(float(sc), 3)}
                         for d, s, e, sc in aligned]
                result_lines.append({"start": line.get("start", 0), "end": ms(nxt), "text": line["value"].strip(), "words": words})
                if words:
                    prev_end = max(w["end"] for w in words) / 1000
        else:
            texts = [t.strip() for t in plain_text.split("\n") if t.strip()]
            flat, owner = [], []
            for li, text in enumerate(texts):
                for w in words_of(text, args.lang or detected_lang):
                    flat.append(w)
                    owner.append(li)
            log(f"aligning {len(flat)} plain words over the whole song")
            aligned = aligner.align(wav, flat)
            keep_owner = [o for (d, r), o in zip(flat, owner) if r]
            for li, text in enumerate(texts):
                words = [{"text": d, "start": ms(s), "end": ms(e), "conf": round(float(sc), 3)}
                         for (d, s, e, sc), o in zip(aligned, keep_owner) if o == li]
                if words:
                    result_lines.append({"start": words[0]["start"], "end": words[-1]["end"], "text": text, "words": words})
        em = aligner.emission(wav)
        emission = (em, wav.shape[1] / SR / em.shape[0])
        tokenize = aligner.tokenizer
        del aligner
        torch.cuda.empty_cache()

    check = None
    if not result_lines:
        if heard is None:  # synced lyrics had none to align, or there were no lyrics at all
            heard, detected_lang = whisper_words(wav[0].numpy(), args.lang)
        source = "whisper"
        # Whisper invents lines over instrumentals ("thanks for watching"); keep only lines where
        # the separated vocals actually carry sound.
        def rms(a, b):
            seg = wav[0, int(a * SR):int(b * SR)]
            return float(seg.pow(2).mean().sqrt()) if seg.numel() else 0.0
        levels = [rms(l["start"], l["end"]) for l in heard]
        ref = sorted(levels)[len(levels) // 2] if levels else 0
        def plausible(l, v):
            span = l["end"] - l["start"]
            sparse = span > 25 and len(l["words"]) / span < 0.35  # a few words smeared over humming
            return v >= 0.2 * ref and not sparse
        kept = [l for l, v in zip(heard, levels) if plausible(l, v)]
        if len(kept) < len(heard):
            log(f"dropped {len(heard) - len(kept)} line(s) over silent vocals:",
                [l["text"][:40] for l, v in zip(heard, levels) if not plausible(l, v)])
        heard = kept
        for line in heard:
            result_lines.append({
                "start": ms(line["start"]), "end": ms(line["end"]), "text": line["text"],
                "words": [{"text": w, "start": ms(s), "end": ms(e), "conf": round(float(p), 3)} for w, s, e, p in line["words"]],
            })
    elif not args.no_check:
        if heard is None:  # plain lyrics: Whisper has not run yet
            heard, detected_lang = whisper_words(wav[0].numpy(), args.lang)
        # Cross-check: did Whisper hear the same word within 0.5 s of where it was aligned?
        pool = [(romanise(w), s) for line in heard for w, s, _, _ in line["words"]]
        total = hits = 0
        offsets = []
        for line in result_lines:
            for w in line["words"]:
                r = romanise(w["text"])
                if len(r) < 3:
                    continue
                total += 1
                near = [abs(s - w["start"] / 1000) for pr, s in pool if pr == r and abs(s - w["start"] / 1000) < 3]
                if near and min(near) <= 0.5:
                    hits += 1
                    offsets.append(min(near))
        check = {"wordsChecked": total, "agree": hits, "agreeShare": round(hits / total, 3) if total else None,
                 "medianOffsetMs": ms(sorted(offsets)[len(offsets) // 2]) if offsets else None,
                 "whisperWords": len(pool)}
        log("cross-check:", check)

    held = extend_holds(result_lines, envelope(wav[0].numpy(), SR), emission, romanise, tokenize)
    log(f"held notes: lengthened {held} word(s)")
    trimmed = fix_overlaps(result_lines)
    log(f"overlaps: trimmed {trimmed} timing glitch(es)")
    padded = min_lengths(result_lines)
    log(f"short words: lengthened {padded} word(s) to {MIN_WORD_MS} ms")
    confs = [w["conf"] for l in result_lines for w in l["words"]]
    doc = {
        "v": 1, "songId": args.song_id, "title": song.get("title"), "artist": song.get("artist"),
        "source": source, "lang": args.lang or detected_lang, "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "model": "htdemucs + torchaudio MMS_FA" + (" + faster-whisper large-v3-turbo" if source == "whisper" or check else ""),
        "holds": 2, "minLen": 50, "overlaps": 4, "check": check, "lineOffsetMs": ms(line_offset),
        "meanConf": round(sum(confs) / len(confs), 3) if confs else None,
        "lines": result_lines,
    }
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / f"{args.song_id}.json").write_text(json.dumps(doc, ensure_ascii=False, indent=1))
    (out / f"{args.song_id}.lrc").write_text(to_lrc(result_lines))
    log(f"done: {len(result_lines)} lines, {len(confs)} words, mean conf {doc['meanConf']}, {time.time() - t0:.0f}s total")


if __name__ == "__main__":
    main()
