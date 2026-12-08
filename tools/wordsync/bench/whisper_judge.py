#!/usr/bin/env python
"""Whisper judge: transcribe the original mix and the Demucs vocals for every song.

    ~/opt/wordsync/bin/python tools/wordsync/bench/whisper_judge.py [songIds...]

Run this in the live venv (faster-whisper large-v3-turbo). Parameters match
align.whisper_words: word_timestamps, VAD, beam 5, no cross-segment conditioning, int8 on the
GPU. Both transcripts are written with their words and the WER against the known lyrics:

    ~/.cache/wordsync-bench/whisper/<songId>.mix.json
    ~/.cache/wordsync-bench/whisper/<songId>.vocals.json

Each file is skipped when it already exists (use --force to redo). The vocals file is skipped
with a warning when the Demucs stem has not been made yet.
"""
import argparse
import gc
import json
import time

import common

import torch

import align as live  # live tool: load_16k and DEVICE/conventions

DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
MODEL = "large-v3-turbo"


def write_json(path, doc):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc, ensure_ascii=False, indent=1))


def transcribe(model, audio, lang):
    """Word-timed transcript; same decoding settings as align.whisper_words."""
    segments, info = model.transcribe(
        audio, language=lang, word_timestamps=True, vad_filter=True,
        beam_size=5, condition_on_previous_text=False,
    )
    words = []
    for seg in segments:
        for w in seg.words or []:
            text = w.word.strip()
            if text:
                words.append({"text": text, "start": round(w.start, 3),
                              "end": round(w.end, 3), "prob": round(float(w.probability), 3)})
    return words, info.language


def run_part(model, song, part, audio_path, ref_text, force):
    sid = song["songId"]
    out_path = common.BENCH / "whisper" / f"{sid}.{part}.json"
    if out_path.exists() and not force:
        common.log("skip", f"{sid}.{part}", "- exists")
        return "skipped"
    if not audio_path.exists():
        common.log("skip", f"{sid}.{part}", f"- missing {audio_path}")
        return "missing"
    wav = live.load_16k(audio_path)
    audio = wav[0].numpy()
    del wav
    common.log(f"whisper: {sid}.{part} ({len(audio) / common.SR / 60:.1f} min)")
    t0 = time.time()
    words, detected = transcribe(model, audio, song["lang"])
    seconds = time.time() - t0
    text = " ".join(w["text"] for w in words)
    doc = {
        "v": 1, "songId": sid, "part": part, "lang": song["lang"], "detectedLang": detected,
        "model": f"faster-whisper {MODEL} int8", "source": str(audio_path),
        "seconds": round(seconds, 1),
        "wer": common.wer(ref_text, text),
        "words": words, "text": text,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    write_json(out_path, doc)
    common.log(f"whisper: {sid}.{part} done: {len(words)} words, "
               f"WER {doc['wer'] if doc['wer'] is None else round(doc['wer'], 3)}, {seconds:.0f}s")
    del audio
    return "done"


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("song_ids", nargs="*", help="subset of songIds (default: every song in songs.json)")
    ap.add_argument("--force", action="store_true", help="redo files that exist")
    args = ap.parse_args()

    chosen = common.pick_songs(args.song_ids)
    from faster_whisper import WhisperModel
    common.log("whisper: loading", MODEL, "on", DEVICE)
    model = WhisperModel(MODEL, device=DEVICE, compute_type="int8")
    counts = {}
    try:
        for song in chosen:
            sid = song["songId"]
            ref = common.reference_text(sid)
            if not ref.strip():
                common.log("skip", sid, "- no lyrics to score against")
                counts["no-lyrics"] = counts.get("no-lyrics", 0) + 1
                continue
            try:
                src = common.ensure_source(sid)
            except Exception as exc:  # noqa: BLE001 - one bad download must not stop the batch
                common.log("download failed for", sid, ":", str(exc)[:200])
                counts["failed"] = counts.get("failed", 0) + 1
                continue
            jobs = [("mix", src), ("vocals", common.demucs_vocals(sid))]
            for part, path in jobs:
                try:
                    status = run_part(model, song, part, path, ref, args.force)
                except Exception as exc:  # noqa: BLE001
                    common.log(f"whisper: {sid}.{part} FAILED: {str(exc)[:300]}")
                    status = "failed"
                counts[status] = counts.get(status, 0) + 1
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
    finally:
        del model
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    common.log("whisper:", counts)


if __name__ == "__main__":
    main()
