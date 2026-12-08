# Word-sync aligner benchmark

Compares word-alignment variants for the Replay word-synced lyrics pipeline on a fixed set of
20 songs (`songs.json`). Everything here is measurement only: it imports the live tool
(`../align.py`, `../holds.py`, `../subsonic.py`, `../spell_numbers.py`) but never edits it and
never applies its post-processing (`extend_holds`, `fix_overlaps`, `min_lengths`), so aligners
are compared on raw output.

Two Python environments:

* `~/opt/wordsync/bin/python` — the live tool's venv: torch, torchaudio, faster-whisper, demucs.
* `~/opt/wordsync-bench/bin/python` — bench venv: torch/torchaudio (cu124), audio-separator,
  `qwen-asr`, transformers.

The GPU is a 4 GB GTX 1050 Ti (no bf16, so fp16/fp32 only) with 8 GB RAM: run one script at a
time, one song at a time. All results live under `~/.cache/wordsync-bench/`:

```
< songId >/roformer_vocals.wav        BS-RoFormer vocals stem
out/<variant>/<songId>.json           raw aligned lines, align.py doc shape + seconds
whisper/<songId>.<mix|vocals>.json    Whisper words + WER against the lyrics
lyrics/<songId>.json                  cached Navidrome synced/plain lyrics
timings/roformer.json                 separation seconds per song
results.json                          score.py output
```

## Run order

From the repository root. `mms-demucs` must come before `qwen-demucs`: the Qwen variant reuses
the MMS baseline's global line offset (its own model cannot estimate one).

```sh
# 1. RoFormer vocals stems (bench venv; downloads the model on first run)
~/opt/wordsync-bench/bin/python tools/wordsync/bench/stems_roformer.py

# 2. Baselines first, then the other variants (bench venv). Add songIds to limit a run.
~/opt/wordsync-bench/bin/python tools/wordsync/bench/align_variants.py mms-demucs
~/opt/wordsync-bench/bin/python tools/wordsync/bench/align_variants.py mms-roformer
~/opt/wordsync-bench/bin/python tools/wordsync/bench/align_variants.py lang-demucs
~/opt/wordsync-bench/bin/python tools/wordsync/bench/align_variants.py lang-roformer
~/opt/wordsync-bench/bin/python tools/wordsync/bench/align_variants.py qwen-demucs

# 3. Whisper judge on the mix and the Demucs stem (live venv)
~/opt/wordsync/bin/python tools/wordsync/bench/whisper_judge.py

# 4. Score everything (any Python 3, no packages needed)
python3 tools/wordsync/bench/score.py
```

`score.py` prints the tables and writes `tools/wordsync/bench/results.md` (commit that) and
`~/.cache/wordsync-bench/results.json` (full data, including per-song metrics).

The stem, alignment and Whisper steps skip work that already exists; pass `--force` to redo.
`score.py` always recomputes from the cached files. Every script accepts an optional list of
`songId`s (from `songs.json`) to process a subset, e.g.

```sh
~/opt/wordsync-bench/bin/python tools/wordsync/bench/align_variants.py lang-demucs QzyMC62WgBhtqgtGK9Uvgz
```

## Variants

| variant | aligner | stem |
| --- | --- | --- |
| `mms-demucs` | torchaudio `MMS_FA` (baseline, as in align.py) | Demucs htdemucs |
| `mms-roformer` | torchaudio `MMS_FA` | BS-RoFormer |
| `lang-demucs` | wav2vec2 CTC: `facebook/wav2vec2-large-960h-lv60-self` (en), `KBLab/wav2vec2-large-voxrex-swedish` (sv) | Demucs |
| `lang-roformer` | same CTC models | BS-RoFormer |
| `qwen-demucs` | `Qwen/Qwen3-ForcedAligner-0.6B` (English songs only) | Demucs |

The CTC aligner (`CTCAligner` in `align_variants.py`) exposes the same `emission()`/`align()`
interface as `align.Aligner`, so the live tool's `estimate_offset_global` works unchanged and
the line loop is align.py's sequential-window loop verbatim, with the aligner pluggable.
Emissions are 30 s chunks of log-softmaxed CTC output; lyric words are mapped to the model
vocabulary (uppercase for both models; the Swedish one has Å Ä Ö É), unknown characters are
dropped, and digit runs are spelled with `spell_numbers.spell` first. Word spans come from
`torchaudio.functional.forced_align` + `merge_tokens`, with `|` between words.

Qwen has no emission and no Swedish, so `qwen-demucs` only runs on `lang == "en"` songs and
takes `lineOffsetMs` from `out/mms-demucs/<songId>.json` (0 with a warning if the baseline has
not run). It is called per line window like the others. `qwen-asr` imports `nagisa` (a Japanese
tokenizer) at module level even though English never uses it; if that import crashes the
interpreter (it does in the current bench venv: SIGILL), the script probes it in a subprocess
and stubs it, logging that it did. If any other part of the `qwen-asr` API differs, the script
prints what the package exposes and stops with a clear message.

## Metrics (`score.py`)

* **Line MAD (ms)** — for each aligned line, `d_i` = first word start − the *original*,
  unshifted Navidrome LRC line start. Reported as `median |d_i − median(d)|`; lower means line
  timings moved consistently (the global offset itself is removed by the median).
* **Lines off (>500 ms)** — share of lines whose `d_i` is more than 500 ms from the median `d`.
  High means individual lines drifted relative to the rest of the song.
* **Whisper mix / Whisper vocals** — share of lyric words with 3+ romanised letters for which
  the Whisper judge heard the same romanised word within 0.5 s of the aligned word start, on the
  original mix and on the Demucs vocals respectively.
* **<80 ms** — share of aligned words shorter than 80 ms (implausibly short).
* **>3 s** — share of aligned words longer than 3 s (implausibly long).
* **Mean conf** — mean aligner score (MMS/CTC log-probability; Qwen reports no confidence, so
  its value is 0).
* **Runtime (s)** — alignment seconds per song, model loading excluded.

The Whisper WER table is separate: WER of each transcript against the known lyrics text
(synced Navidrome lines joined, else plain lyrics), normalised by lowercasing, removing
punctuation/apostrophes and collapsing whitespace. It shows how much cleaner the separated
vocals are than the mix for transcription, which is the premise of stem-based alignment.

## Environment knobs

| variable | default | effect |
| --- | --- | --- |
| `WORDSYNC_BENCH` | `~/.cache/wordsync-bench` | bench cache/results root |
| `WORDSYNC_WORK` | `~/.cache/wordsync` | live cache (original audio, Demucs stems) |
| `BENCH_ROFORMER_FP16` | `0` | `1` enables native fp16 RoFormer inference (half the VRAM, slower on Pascal) |
| `BENCH_ROFORMER_OVERLAP` | model default | RoFormer window overlap count (lower = faster) |
| `BENCH_CTC_CHUNK_S` | `30` | wav2vec2 emission chunk length (lower if the GPU OOMs) |
| `BENCH_QWEN_DTYPE` | `float16` | Qwen aligner dtype (`float32` if fp16 misbehaves) |

Notes:

* The RoFormer model is downloaded to `~/.cache/wordsync-bench/models/` (not `/tmp`).
* Between models each script frees CUDA memory; run variants as separate processes so only one
  model is resident. If the GPU OOMs, lower `BENCH_CTC_CHUNK_S` or `BENCH_ROFORMER_OVERLAP`.
* `whisper_judge.py` skips the vocals part of a song if its Demucs stem does not exist yet
  (run the live tool or `align.py` for it); scoring treats missing judge data as "—".
