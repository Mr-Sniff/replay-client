#!/usr/bin/env python
"""Run one word-alignment variant over the benchmark songs and write raw word timings.

    ~/opt/wordsync-bench/bin/python tools/wordsync/bench/align_variants.py <variant> [songIds...]

Variants:
  mms-demucs     torchaudio MMS_FA on the Demucs vocals stem (live-tool baseline)
  mms-roformer   torchaudio MMS_FA on the BS-RoFormer vocals stem
  lang-demucs    language-specific wav2vec2 CTC (transformers) on the Demucs stem
  lang-roformer  language-specific wav2vec2 CTC on the RoFormer stem
  qwen-demucs    Qwen3-ForcedAligner-0.6B on the Demucs stem (English songs only)

Lyrics are the Navidrome synced lines (cached by common.load_lyrics), the global line offset
is estimated the same way as align.py (whole-song pass with the variant's own aligner; for
Qwen the lineOffsetMs already stored by mms-demucs, else 0), and lines are aligned in the same
sequential windows. No post-processing (holds/overlaps/min length) is applied: these are raw
alignments, for comparing aligners, not for serving.

Writes ~/.cache/wordsync-bench/out/<variant>/<songId>.json, shape as align.py's doc plus
"variant" and "seconds". Songs whose output exists are skipped (use --force to redo).

Environment:
  WORDSYNC_BENCH=/path   bench cache root (default ~/.cache/wordsync-bench)
  BENCH_CTC_CHUNK_S=30   emission chunk length for the wav2vec2 CTC models
  BENCH_QWEN_DTYPE=float32  override fp16 for the Qwen aligner
"""
import argparse
import gc
import json
import os
import time
import unicodedata

import common

import torch
import torchaudio

import align as live  # live tool module; imported, never edited
from spell_numbers import spell

SR = common.SR
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"

EN_CTC = "facebook/wav2vec2-large-960h-lv60-self"
SV_CTC = "KBLab/wav2vec2-large-voxrex-swedish"
QWEN_MODEL = "Qwen/Qwen3-ForcedAligner-0.6B"
QWEN_LANG = {"en": "English", "sv": "Swedish"}

VARIANTS = {
    "mms-demucs": ("mms", "demucs"),
    "mms-roformer": ("mms", "roformer"),
    "lang-demucs": ("lang", "demucs"),
    "lang-roformer": ("lang", "roformer"),
    "qwen-demucs": ("qwen", "demucs"),
}


def stem_path(stem: str, song_id: str):
    return common.roformer_vocals(song_id) if stem == "roformer" else common.demucs_vocals(song_id)


class CTCAligner:
    """wav2vec2 CTC forced alignment with the same emission()/align() interface as align.Aligner.

    Words are mapped to the model's own vocabulary (both models are uppercase; the Swedish one
    has Å Ä Ö É); characters outside it are dropped and digit runs are spelled by spell_numbers.
    """

    def __init__(self, model_name: str, lang: str):
        from transformers import AutoProcessor, Wav2Vec2ForCTC

        self.model_name = model_name
        self.lang = lang
        common.log("ctc: loading", model_name, "on", DEVICE)
        self.processor = AutoProcessor.from_pretrained(model_name)
        self.model = Wav2Vec2ForCTC.from_pretrained(model_name).to(DEVICE).eval()
        self.vocab = self.processor.tokenizer.get_vocab()
        self.blank = self.processor.tokenizer.pad_token_id
        if self.blank is None:
            self.blank = self.vocab.get("<pad>", 0)
        self.delim = "|"
        if self.delim not in self.vocab:
            raise SystemExit(f"{model_name}: vocabulary has no '|' word delimiter: {sorted(self.vocab)}")
        self.delim_id = self.vocab[self.delim]
        self.chunk_s = int(os.environ.get("BENCH_CTC_CHUNK_S", "30"))

    def _chars(self, display: str) -> str:
        s = spell(display, self.lang).replace("’", "'").replace("‘", "'").replace("`", "'")
        s = unicodedata.normalize("NFC", s).upper()
        return "".join(c for c in s if c in self.vocab and c != self.delim)

    @torch.inference_mode()
    def emission(self, wav: torch.Tensor) -> torch.Tensor:
        """Frame log-probs over the whole window, 30 s at a time so the 4 GB GPU is enough."""
        chunk, outs = SR * self.chunk_s, []
        for start in range(0, wav.shape[1], chunk):
            piece = wav[:, start:start + chunk]
            if piece.shape[1] < 400:
                break
            feats = self.processor.feature_extractor(
                piece[0].cpu().numpy(), sampling_rate=SR, return_tensors="pt"
            ).input_values.to(DEVICE)
            logits = self.model(feats).logits[0].float()
            outs.append(torch.log_softmax(logits, dim=-1).cpu())
        if not outs:
            return torch.zeros(0, len(self.vocab))
        return torch.cat(outs, dim=0)

    @torch.inference_mode()
    def align(self, wav: torch.Tensor, words):
        """words: [(display, romanised)]. Returns [(display, start_s, end_s, score)].

        Words whose romanised form is empty are skipped, exactly like align.Aligner, so that
        align.estimate_offset_global can zip its owner list with the result. Display spelling is
        preferred (it keeps å/ä/ö for the Swedish model); the romanised form is the fallback for
        words whose letters the vocabulary lacks (e.g. ø), so every kept word gets aligned.
        """
        keep = []
        for display, roman in words:
            if not roman:
                continue
            chars = self._chars(display) or self._chars(roman)
            if chars:
                keep.append((display, chars))
        if not keep:
            return []
        em = self.emission(wav)
        if em.shape[0] == 0:
            return []
        frame_s = wav.shape[1] / SR / em.shape[0]

        target, spans = [], []
        for display, chars in keep:
            if target:
                target.append(self.delim_id)
            a = len(target)
            target.extend(self.vocab[c] for c in chars)
            spans.append((a, len(target)))
        if len(target) >= em.shape[0]:  # no room for the blanks this many characters need
            return []

        targets = torch.tensor([target], dtype=torch.int64)
        alignment, scores = torchaudio.functional.forced_align(
            em.unsqueeze(0), targets, blank=self.blank
        )
        token_spans = torchaudio.functional.merge_tokens(
            alignment[0], scores[0], blank=self.blank
        )
        # merge_tokens() reports the vocabulary id in `.token`, not the position in the
        # transcript, but a forced CTC path emits every target token exactly once, in order (a
        # repeated token needs a blank between, which split the spans). So span i belongs to
        # target position i and word groups are plain slices.
        if len(token_spans) != len(target):
            common.log(f"ctc: {len(token_spans)} span(s) for {len(target)} target token(s)")
            return []

        out = []
        for (display, _chars), (a, b) in zip(keep, spans):
            seg = token_spans[a:b]
            if not seg:
                continue
            frames = sum(s.end - s.start for s in seg)
            score = sum(s.score * (s.end - s.start) for s in seg) / frames if frames else 0.0
            out.append((display, seg[0].start * frame_s, seg[-1].end * frame_s, float(score)))
        return out


class QwenAligner:
    """Qwen3-ForcedAligner wrapper exposing the same align() shape as align.Aligner.

    It has no emission(); callers use estimate_offset_global only with emission-capable aligners,
    so the benchmark takes Qwen's global line offset from the mms-demucs output.
    """

    def __init__(self, lang: str):
        qwen_asr = self._import_package()
        if not hasattr(qwen_asr, "Qwen3ForcedAligner"):
            names = [n for n in dir(qwen_asr) if not n.startswith("_")]
            raise SystemExit(
                "qwen_asr has no Qwen3ForcedAligner; this package version exposes: %s" % ", ".join(names)
            )
        dtype_name = os.environ.get("BENCH_QWEN_DTYPE", "float16")
        dtype = {"float16": torch.float16, "float32": torch.float32}.get(dtype_name, torch.float16)
        device = "cuda:0" if torch.cuda.is_available() else "cpu"
        self.language = QWEN_LANG.get(lang, "English")
        common.log("qwen: loading", QWEN_MODEL, "as", dtype_name, "on", device)
        self.model = qwen_asr.Qwen3ForcedAligner.from_pretrained(
            QWEN_MODEL, dtype=dtype, device_map=device
        )

    @staticmethod
    def _import_package():
        """Import qwen_asr, stubbing a broken nagisa.

        qwen_asr.inference.qwen3_forced_aligner imports `nagisa` (a Japanese tokenizer) at
        module level but only calls it for Japanese text. In some venvs that import kills the
        interpreter (SIGILL from a native dependency), which cannot be caught; probe it in a
        subprocess first and stub it if broken, so English alignment still works.
        """
        import subprocess
        import sys
        import types
        if "nagisa" not in sys.modules:
            probe = subprocess.run([sys.executable, "-c", "import nagisa"], capture_output=True, timeout=120)
            if probe.returncode != 0:
                common.log(f"qwen: nagisa import failed (rc={probe.returncode}); stubbing it "
                           f"(nagisa is only used for Japanese text)")
                sys.modules["nagisa"] = types.ModuleType("nagisa")
        try:
            import qwen_asr
            return qwen_asr
        except ImportError as exc:
            raise SystemExit(
                "qwen-asr is not importable here (%s).\n"
                "Run this variant with ~/opt/wordsync-bench/bin/python and install qwen-asr." % exc
            )
        except Exception as exc:  # noqa: BLE001 - report API/dependency drift clearly
            raise SystemExit("qwen-asr failed to import: %s" % str(exc)[:300])

    @staticmethod
    def _core(text) -> str:
        s = unicodedata.normalize("NFC", str(text)).lower()
        return "".join(c for c in s if c.isalnum())

    @staticmethod
    def _conf(item) -> float:
        for name in ("confidence", "score", "probability", "prob"):
            v = getattr(item, name, None)
            if isinstance(v, (int, float)):
                return float(v)
        return 0.0

    def _group(self, items, displays):
        """Map aligner units (words or characters) to display words. None when lengths disagree."""
        item_core = [self._core(getattr(i, "text", "")) for i in items]
        word_core = [self._core(d) for d in displays]
        if sum(map(len, item_core)) != sum(map(len, word_core)):
            return None
        if "".join(item_core) != "".join(word_core):
            return None
        ranges, pos = [], 0
        for core in item_core:
            ranges.append((pos, pos + len(core)))
            pos += len(core)
        groups, pos = [], 0
        for core in word_core:
            if not core:
                groups.append(None)
                continue
            a, b = pos, pos + len(core)
            idx = [k for k, (x, y) in enumerate(ranges) if x < b and y > a]
            groups.append((idx[0], idx[-1]) if idx else None)
            pos = b
        return groups

    @torch.inference_mode()
    def align(self, wav: torch.Tensor, words):
        displays = [d for d, _ in words if str(d).strip()]
        if not displays:
            return []
        text = " ".join(displays)
        if not any(ch.isalnum() for ch in text):  # punctuation-only line: nothing to align
            return []
        audio = (wav[0].detach().cpu().numpy().astype("float32"), SR)
        try:
            import inspect
            accepts_language = "language" in inspect.signature(self.model.align).parameters
        except (TypeError, ValueError):  # unusual wrapper; assume the documented signature
            accepts_language = True
        if accepts_language:
            result = self.model.align(audio=audio, text=text, language=self.language)
        else:
            common.log("qwen: align() has no language parameter; calling without it")
            result = self.model.align(audio=audio, text=text)
        items = result[0] if result else []
        if not items:
            return []
        if len(items) == len(displays):
            groups = [(i, i) for i in range(len(items))]
        else:
            groups = self._group(items, displays)
            if groups is None:
                shape = [getattr(i, "text", "?") for i in items[:12]]
                common.log(f"qwen: cannot map {len(items)} unit(s) to {len(displays)} word(s): {shape}")
                return []
        out = []
        for display, group in zip(displays, groups):
            if group is None:
                continue
            a, b = group
            seg = items[a:b + 1]
            out.append((
                display,
                float(seg[0].start_time),
                float(seg[-1].end_time),
                sum(self._conf(i) for i in seg) / len(seg),
            ))
        return out


class AlignerPool:
    """Load one aligner at a time; swapping models frees the previous one's GPU memory."""

    def __init__(self):
        self.key = None
        self.aligner = None

    def get(self, kind: str, lang: str):
        key = (kind, lang if kind != "mms" else None)
        if key == self.key:
            return self.aligner
        self.release()
        if kind == "mms":
            self.aligner = live.Aligner()
        elif kind == "lang":
            self.aligner = CTCAligner(EN_CTC if lang == "en" else SV_CTC, lang)
        elif kind == "qwen":
            self.aligner = QwenAligner(lang)
        else:
            raise SystemExit(f"unknown aligner kind: {kind}")
        self.key = key
        return self.aligner

    def release(self):
        if self.aligner is not None:
            del self.aligner
        self.aligner = None
        self.key = None
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()


def align_lines(aligner, wav, shifted_lines, lang: str, duration: float):
    """align.py's per-line sequential window loop, with no post-processing afterwards."""
    result, prev_end = [], 0.0
    for i, line in enumerate(shifted_lines):
        start = line.get("start", 0) / 1000
        nxt = (shifted_lines[i + 1].get("start", 0) / 1000 if i + 1 < len(shifted_lines)
               else min(duration, start + 10))
        a = max(prev_end, start - 0.6, 0.0)
        b = min(duration, nxt + 0.25)
        if b - a < 0.2:
            a, b = max(0.0, start - 1.0), min(duration, start + 2.0)
        aligned = aligner.align(wav[:, int(a * SR):int(b * SR)], live.words_of(line["value"], lang))
        words = [{"text": d, "start": live.ms(a + s), "end": live.ms(a + e),
                  "conf": round(float(sc), 3)} for d, s, e, sc in aligned]
        result.append({"start": line.get("start", 0), "end": live.ms(nxt),
                       "text": line["value"].strip(), "words": words})
        if words:
            prev_end = max(w["end"] for w in words) / 1000
    return result


def qwen_offset_ms(song_id: str) -> int:
    baseline = common.BENCH / "out" / "mms-demucs" / f"{song_id}.json"
    if not baseline.exists():
        common.log(f"qwen: no baseline offset ({baseline.name}); using 0 ms")
        return 0
    return int(json.loads(baseline.read_text()).get("lineOffsetMs") or 0)


def run_song(variant, kind, stem, song, pool, force=False):
    sid = song["songId"]
    lang = song["lang"]
    out_path = common.BENCH / "out" / variant / f"{sid}.json"
    if out_path.exists() and not force:
        common.log("skip", sid, "- output exists")
        return "skipped"
    if kind == "qwen" and lang != "en":
        common.log("skip", sid, "- Qwen aligner has no Swedish")
        return "skipped"

    wav_path = stem_path(stem, sid)
    if not wav_path.exists():
        common.log("skip", sid, f"- missing stem {wav_path}")
        return "missing"
    lyrics = common.load_lyrics(sid)
    lines = lyrics["synced"]
    if not lines:
        common.log("skip", sid, "- no synced Navidrome lyrics")
        return "skipped"

    wav = live.load_16k(wav_path)
    duration = wav.shape[1] / SR
    try:
        aligner = pool.get(kind, lang)  # excluded from the per-song runtime below
    except Exception as exc:  # noqa: BLE001 - without the model no song can run; fail the batch
        raise SystemExit(f"could not load the {kind} aligner for {lang}: {str(exc)[:400]}")
    t0 = time.time()

    if kind == "qwen":
        offset = qwen_offset_ms(sid) / 1000
    else:
        offset, matches = live.estimate_offset_global(aligner, wav, lines, lang)
        common.log(f"offset {offset * 1000:+.0f} ms from {matches} line(s)")
    shifted = [dict(l, start=max(0, l.get("start", 0) + live.ms(offset))) for l in lines]

    common.log(f"{variant}: aligning {len(shifted)} lines ({lang})")
    result_lines = align_lines(aligner, wav, shifted, lang, duration)
    seconds = time.time() - t0

    confs = [w["conf"] for l in result_lines for w in l["words"]]
    model = {
        "mms": f"torchaudio MMS_FA on the {stem} stem",
        "lang": f"{EN_CTC if lang == 'en' else SV_CTC} + torchaudio CTC forced_align, {stem} stem",
        "qwen": f"{QWEN_MODEL} on the {stem} stem",
    }[kind]
    doc = {
        "v": 1, "songId": sid, "title": song.get("title"), "artist": song.get("artist"),
        "variant": variant, "source": "navidrome-synced", "lang": lang,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "model": model, "lineOffsetMs": live.ms(offset),
        "meanConf": round(sum(confs) / len(confs), 3) if confs else None,
        "seconds": round(seconds, 1),
        "lines": result_lines,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(doc, ensure_ascii=False, indent=1))
    common.log(f"{variant}: {sid} done: {len(result_lines)} lines, {len(confs)} words, "
               f"mean conf {doc['meanConf']}, {seconds:.0f}s")
    del wav
    return "done"


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("variant", choices=sorted(VARIANTS))
    ap.add_argument("song_ids", nargs="*", help="subset of songIds (default: every song in songs.json)")
    ap.add_argument("--force", action="store_true", help="redo songs whose output exists")
    args = ap.parse_args()

    kind, stem = VARIANTS[args.variant]
    chosen = common.pick_songs(args.song_ids)
    if kind == "lang":  # group by language so the two CTC models load once each
        chosen = sorted(chosen, key=lambda s: s["lang"])
    pool = AlignerPool()
    counts = {}
    try:
        for song in chosen:
            try:
                status = run_song(args.variant, kind, stem, song, pool, args.force)
            except Exception as exc:  # noqa: BLE001 - keep going; one bad song must not stop the batch
                common.log(f"{args.variant}: {song['songId']} FAILED: {str(exc)[:300]}")
                status = "failed"
                if "out of memory" in str(exc).lower():
                    pool.release()
            counts[status] = counts.get(status, 0) + 1
    finally:
        pool.release()
    common.log(f"{args.variant}: {counts}")


if __name__ == "__main__":
    main()
