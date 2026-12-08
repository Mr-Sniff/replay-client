#!/usr/bin/env python
"""Separate vocals with BS-RoFormer (audio-separator) for the word-sync benchmark.

    ~/opt/wordsync-bench/bin/python tools/wordsync/bench/stems_roformer.py [songIds...]

Run this in the bench venv (audio-separator + CUDA torch). For every song it reads the
original download from the live cache (~/.cache/wordsync/<songId>/source.<ext>), separating
with model_bs_roformer_ep_317_sdr_12.9755.ckpt and writes

    ~/.cache/wordsync-bench/<songId>/roformer_vocals.wav

Songs whose stem already exists are skipped. Seconds per song go to
~/.cache/wordsync-bench/timings/roformer.json. One song is processed at a time and the model
is unloaded at the end; a 4 GB GPU is the target, so batch size 1 and the model's own segment
size are used (both are the API defaults here).

Environment:
  WORDSYNC_BENCH=/path        bench cache root (default ~/.cache/wordsync-bench)
  BENCH_ROFORMER_FP16=0       disable native fp16 (default: fp16 when CUDA is available)
  BENCH_ROFORMER_OVERLAP=N    override the model's window overlap count (speed vs seams)
"""
import argparse
import gc
import json
import logging
import os
import shutil
import sys
import time
from pathlib import Path

import common

MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"


def write_timing(path: Path, song_id: str, entry: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    data = json.loads(path.read_text()) if path.exists() else {}
    data[song_id] = entry
    path.write_text(json.dumps(data, indent=1, sort_keys=True))


def make_separator():
    try:
        import torch
        from audio_separator.separator import Separator
    except ImportError as exc:
        raise SystemExit(
            "audio-separator is not available in this Python: %s\n"
            "Run this script with ~/opt/wordsync-bench/bin/python." % exc
        )

    cuda = torch.cuda.is_available()
    # fp32 by default: on the Pascal (GTX 1050 Ti) fp16 arithmetic is slow and buys little;
    # BENCH_ROFORMER_FP16=1 halves VRAM if fp32 runs out.
    fp16 = cuda and os.environ.get("BENCH_ROFORMER_FP16", "0") == "1"
    mdxc = {"batch_size": 1, "pitch_shift": 0}  # small batch: 4 GB GPU
    overlap = os.environ.get("BENCH_ROFORMER_OVERLAP")
    if overlap:
        mdxc["overlap"] = int(overlap)

    kwargs = dict(
        output_dir=str(common.BENCH),  # replaced per song below
        output_single_stem="Vocals",
        output_format="WAV",
        model_file_dir=str(common.BENCH / "models"),
        mdxc_params=mdxc,
        log_level=logging.INFO,
    )
    if fp16:
        kwargs["use_native_fp16"] = True
    separator = Separator(**kwargs)
    common.log("roformer: loading", MODEL, "(fp16)" if fp16 else "(fp32)")
    separator.load_model(model_filename=MODEL)
    precision = getattr(separator, "effective_precision", None)
    if precision:
        common.log("roformer: effective precision", precision)
    return separator


def find_output(returned, out_dir: Path, dst: Path) -> Path | None:
    """Pick the vocals file among audio-separator's return value, never an instrumental."""
    candidates = []
    for name in returned or []:
        p = Path(name)
        for cand in (p, out_dir / p.name):
            if cand.exists() and cand not in candidates:
                candidates.append(cand)
    for cand in candidates:
        if cand.name == dst.name:
            return cand
    for cand in candidates:
        if "vocal" in cand.name.lower():
            return cand
    for cand in candidates:
        if "instrument" not in cand.name.lower():
            return cand
    if candidates:  # only instrumentals came back
        return None
    vocals = sorted(p for p in out_dir.glob("*.wav") if "vocal" in p.name.lower())
    return vocals[0] if vocals else None


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("song_ids", nargs="*", help="subset of songIds (default: every song in songs.json)")
    ap.add_argument("--force", action="store_true", help="re-separate songs whose stem exists")
    args = ap.parse_args()

    chosen = common.pick_songs(args.song_ids)
    timing_path = common.BENCH / "timings" / "roformer.json"
    separator = None
    done = skipped = failed = 0
    try:
        for song in chosen:
            sid = song["songId"]
            dst = common.roformer_vocals(sid)
            if dst.exists() and not args.force:
                common.log("skip", sid, "- stem exists")
                skipped += 1
                continue
            try:
                src = common.ensure_source(sid)
            except Exception as exc:  # noqa: BLE001 - one missing download must not stop the batch
                common.log("download failed for", sid, ":", str(exc)[:200])
                failed += 1
                continue
            if separator is None:
                separator = make_separator()
            out_dir = dst.parent
            out_dir.mkdir(parents=True, exist_ok=True)
            separator.output_dir = str(out_dir)  # one output dir per song
            # The loaded model keeps its own copy of the output dir from load time; without this
            # every song lands in the bench root under the same name and overwrites the last one.
            if getattr(separator, "model_instance", None) is not None:
                separator.model_instance.output_dir = str(out_dir)
            common.log(f"roformer: separating {song.get('artist')} - {song.get('title')}")
            t0 = time.time()
            try:
                # audio-separator renamed this argument (output_names -> custom_output_names)
                import inspect
                params = inspect.signature(separator.separate).parameters
                keyword = next((k for k in ("custom_output_names", "output_names") if k in params), None)
                if keyword:
                    returned = separator.separate(str(src), **{keyword: {"Vocals": "roformer_vocals"}})
                else:
                    returned = separator.separate(str(src))
                seconds = time.time() - t0
                produced = find_output(returned, out_dir, dst)
                if produced is None:
                    raise RuntimeError(f"no vocals output (returned {returned!r})")
                if produced.resolve() != dst.resolve():
                    if dst.exists():
                        dst.unlink()
                    shutil.move(str(produced), str(dst))
            except Exception as exc:  # noqa: BLE001
                common.log("separation failed for", sid, ":", str(exc)[:300])
                failed += 1
                gc.collect()
                continue
            # Drop anything else the separator wrote next to the stem (e.g. an instrumental).
            for p in out_dir.glob("*.wav"):
                if p.name != dst.name:
                    p.unlink(missing_ok=True)
            write_timing(timing_path, sid, {
                "seconds": round(seconds, 1), "model": MODEL,
                "fp16": bool(getattr(separator, "effective_precision", "") == "native_fp16"),
                "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            })
            common.log(f"roformer: {sid} done in {seconds:.0f}s")
            done += 1
            gc.collect()
            try:
                import torch
                torch.cuda.empty_cache()
            except Exception:  # noqa: BLE001
                pass
    finally:
        if separator is not None:
            del separator
            gc.collect()
            try:
                import torch
                torch.cuda.empty_cache()
            except Exception:  # noqa: BLE001
                pass
    common.log(f"roformer: {done} done, {skipped} skipped, {failed} failed")
    if failed and not done:
        sys.exit(1)


if __name__ == "__main__":
    main()
