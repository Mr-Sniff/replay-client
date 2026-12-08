#!/usr/bin/env python
"""Score the alignment variants and the Whisper judge; write results.md and results.json.

    python tools/wordsync/bench/score.py

Any Python 3 with no extra packages (stdlib only; numpy is not even needed). Reads whatever
~/.cache/wordsync-bench/out/<variant>/<songId>.json files exist, plus the Whisper judge files
in ~/.cache/wordsync-bench/whisper/, and prints tables. Writes:
    tools/wordsync/bench/results.md
    ~/.cache/wordsync-bench/results.json

Metrics per variant/song:
  line MAD     median |d_i - median(d)| in ms, d_i = first aligned word start - original
               (unshifted) Navidrome LRC line start. Low = lines keep their relative timing.
  lines off    share of lines whose d_i is more than 500 ms from the median d.
  whisper mix/vocals
               share of lyric words (3+ romanised letters) for which Whisper heard the same
               romanised word within 0.5 s of the word start, on the mix / Demucs vocals.
  <80 ms       share of aligned words shorter than 80 ms.
  >3 s         share of aligned words longer than 3 s.
  mean conf    mean aligner confidence (MMS/CTC log-prob score; 0 for Qwen, which reports none).
  runtime      alignment seconds recorded by align_variants.py for that song.
"""
import argparse
import json
import statistics
import time

import common

OUT = common.BENCH / "out"
WHISPER = common.BENCH / "whisper"
MD_PATH = common.HERE / "results.md"
JSON_PATH = common.BENCH / "results.json"

METRICS = [
    ("lineMadMs", "Line MAD (ms)", "ms"),
    ("linesOff", "Lines off (>500 ms)", "pct"),
    ("agreeMix", "Whisper mix", "pct"),
    ("agreeVocals", "Whisper vocals", "pct"),
    ("shortShare", "<80 ms", "pct"),
    ("longShare", ">3 s", "pct"),
    ("meanConf", "Mean conf", "conf"),
    ("seconds", "Runtime (s)", "sec"),
]


def load_json(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def whisper_pools(song_id):
    """{part: {romanised word: [start_s]}} plus which judge files exist at all."""
    pools, present = {}, {}
    for part in ("mix", "vocals"):
        doc = load_json(WHISPER / f"{song_id}.{part}.json")
        present[part] = doc is not None
        pool = {}
        if doc:
            for w in doc.get("words", []):
                r = common.romanise(w.get("text", ""))
                if len(r) >= 3:
                    pool.setdefault(r, []).append(float(w.get("start", 0)))
        pools[part] = pool
    return pools, present


def original_lines(song_id):
    try:
        return common.load_lyrics(song_id)["synced"]
    except Exception:  # noqa: BLE001 - scoring must work offline once align_variants cached them
        return []


def song_metrics(doc, lrc_lines, pools, present):
    lines = doc.get("lines", [])
    words = [w for line in lines for w in line.get("words", [])]

    deltas = []
    for i, line in enumerate(lines):
        if i >= len(lrc_lines) or not line.get("words"):
            continue
        deltas.append(line["words"][0]["start"] / 1000 - lrc_lines[i]["start"] / 1000)
    if deltas:
        med = statistics.median(deltas)
        line_mad = statistics.median([abs(d - med) for d in deltas]) * 1000
        lines_off = sum(1 for d in deltas if abs(d - med) > 0.5) / len(deltas)
    else:
        line_mad = lines_off = None

    checked = 0
    hits = {"mix": 0, "vocals": 0}
    for w in words:
        r = common.romanise(w.get("text", ""))
        if len(r) < 3:
            continue
        checked += 1
        start = w["start"] / 1000
        for part in ("mix", "vocals"):
            times = pools[part].get(r, [])
            if any(abs(t - start) <= 0.5 for t in times):
                hits[part] += 1

    durs = [(w["end"] - w["start"]) / 1000 for w in words]

    def agree(part):
        return (hits[part] / checked) if (checked and present[part]) else None

    return {
        "lineMadMs": line_mad,
        "linesOff": lines_off,
        "agreeMix": agree("mix"),
        "agreeVocals": agree("vocals"),
        "shortShare": (sum(1 for d in durs if d < 0.08) / len(durs)) if durs else None,
        "longShare": (sum(1 for d in durs if d > 3.0) / len(durs)) if durs else None,
        "meanConf": statistics.mean(w["conf"] for w in words) if words else None,
        "seconds": doc.get("seconds"),
        "lines": len(lines),
        "words": len(words),
        "lineOffsetMs": doc.get("lineOffsetMs"),
    }


def mean_of(rows, key):
    vals = [r[key] for r in rows if r.get(key) is not None]
    return statistics.mean(vals) if vals else None


def summarise(rows):
    out = {"songs": len(rows)}
    for key, _label, _kind in METRICS:
        out[key] = mean_of(rows, key)
    return out


def fmt(value, kind):
    if value is None:
        return "—"
    if kind == "pct":
        return f"{value * 100:.1f}%"
    if kind == "ms":
        return f"{value:.0f}"
    if kind == "conf":
        return f"{value:.3f}"
    if kind == "sec":
        return f"{value:.0f}"
    return str(value)


def table(headers, rows):
    lines = ["| " + " | ".join(headers) + " |",
             "|" + "|".join("---" for _ in headers) + "|"]
    lines += ["| " + " | ".join(str(c) for c in row) + " |" for row in rows]
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--variants", nargs="*", help="limit to these variant directories")
    ap.add_argument("--no-write", action="store_true", help="print only, do not write results files")
    args = ap.parse_args()

    songs = common.songs()
    order = {s["songId"]: i for i, s in enumerate(songs)}

    if not OUT.is_dir():
        raise SystemExit(f"no variant outputs in {OUT}; run align_variants.py first")
    variants = sorted(p.name for p in OUT.iterdir() if p.is_dir())
    if args.variants:
        variants = [v for v in variants if v in set(args.variants)]
    if not variants:
        raise SystemExit("no variant outputs matched")

    rows = []
    whisper_rows = {}
    for song in songs:
        sid = song["songId"]
        pools, present = whisper_pools(sid)
        lrc = original_lines(sid)
        wmix = load_json(WHISPER / f"{sid}.mix.json")
        wvoc = load_json(WHISPER / f"{sid}.vocals.json")
        whisper_rows[sid] = {
            "mixWer": wmix.get("wer") if wmix else None,
            "vocalsWer": wvoc.get("wer") if wvoc else None,
            "mixWords": len(wmix.get("words", [])) if wmix else None,
            "vocalsWords": len(wvoc.get("words", [])) if wvoc else None,
        }
        for variant in variants:
            doc = load_json(OUT / variant / f"{sid}.json")
            if not doc:
                continue
            m = song_metrics(doc, lrc, pools, present)
            m.update({"variant": variant, "songId": sid, "lang": song["lang"],
                      "title": song.get("title"), "artist": song.get("artist")})
            rows.append(m)

    summaries = {}
    for variant in variants:
        vrows = [r for r in rows if r["variant"] == variant]
        summaries[variant] = {
            "all": summarise(vrows),
            "en": summarise([r for r in vrows if r["lang"] == "en"]),
            "sv": summarise([r for r in vrows if r["lang"] == "sv"]),
        }

    groups = {"all": songs, "en": [s for s in songs if s["lang"] == "en"],
              "sv": [s for s in songs if s["lang"] == "sv"]}
    whisper_summary = {}
    for group, members in groups.items():
        ids = {s["songId"] for s in members}
        mix = [whisper_rows[i]["mixWer"] for i in ids if whisper_rows.get(i, {}).get("mixWer") is not None]
        voc = [whisper_rows[i]["vocalsWer"] for i in ids if whisper_rows.get(i, {}).get("vocalsWer") is not None]
        whisper_summary[group] = {
            "mixWer": statistics.mean(mix) if mix else None,
            "vocalsWer": statistics.mean(voc) if voc else None,
            "mixSongs": len(mix), "vocalsSongs": len(voc),
        }

    # --- print -----------------------------------------------------------------
    headers = ["Variant", "Songs"] + [label for _k, label, _t in METRICS]
    for group in ("all", "en", "sv"):
        print(f"\n### Variant summary: {group} songs\n")
        body = []
        for variant in variants:
            s = summaries[variant][group]
            body.append([variant, s["songs"]] + [fmt(s[k], t) for k, _l, t in METRICS])
        print(table(headers, body))

    print("\n### Per song\n")
    body = []
    for r in sorted(rows, key=lambda r: (variants.index(r["variant"]), order.get(r["songId"], 999))):
        body.append([r["variant"], f"{r['artist']} - {r['title']}", r["lang"]]
                    + [fmt(r[k], t) for k, _l, t in METRICS])
    print(table(["Variant", "Song", "Lang"] + [label for _k, label, _t in METRICS], body))

    print("\n### Whisper WER against the known lyrics\n")
    body = []
    for song in songs:
        sid = song["songId"]
        w = whisper_rows.get(sid, {})
        body.append([f"{song.get('artist')} - {song.get('title')}", song["lang"],
                     fmt(w.get("mixWer"), "pct"), fmt(w.get("vocalsWer"), "pct"),
                     w.get("mixWords") if w.get("mixWords") is not None else "—",
                     w.get("vocalsWords") if w.get("vocalsWords") is not None else "—"])
    for group in ("all", "en", "sv"):
        w = whisper_summary[group]
        body.append([f"**average ({group})**", group,
                     fmt(w["mixWer"], "pct"), fmt(w["vocalsWer"], "pct"), "", ""])
    print(table(["Song", "Lang", "Mix WER", "Vocals WER", "Mix words", "Vocals words"], body))

    if args.no_write:
        return

    # --- results.md ------------------------------------------------------------
    md = ["# Word-sync aligner benchmark", "",
          f"Generated {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} by "
          f"`tools/wordsync/bench/score.py`. Raw alignments, no holds/overlap/min-length "
          f"post-processing.", "",
          "Metrics are means per variant. Line MAD = median |line shift - median shift|; "
          "lines off = share of lines more than 500 ms from the median; Whisper = share of "
          "words of 3+ letters Whisper heard within 0.5 s; <80 ms / >3 s = share of words with "
          "implausible durations.", ""]
    for group, title in (("all", "All songs"), ("en", "English songs"), ("sv", "Swedish songs")):
        md += [f"## {title}", ""]
        body = []
        for variant in variants:
            s = summaries[variant][group]
            body.append([variant, s["songs"]] + [fmt(s[k], t) for k, _l, t in METRICS])
        md += [table(headers, body), ""]
    md += ["## Per song", ""]
    body = []
    for r in sorted(rows, key=lambda r: (variants.index(r["variant"]), order.get(r["songId"], 999))):
        body.append([r["variant"], f"{r['artist']} - {r['title']}", r["lang"]]
                    + [fmt(r[k], t) for k, _l, t in METRICS])
    md += [table(["Variant", "Song", "Lang"] + [label for _k, label, _t in METRICS], body), ""]
    md += ["## Whisper WER against the known lyrics", ""]
    body = []
    for song in songs:
        sid = song["songId"]
        w = whisper_rows.get(sid, {})
        body.append([f"{song.get('artist')} - {song.get('title')}", song["lang"],
                     fmt(w.get("mixWer"), "pct"), fmt(w.get("vocalsWer"), "pct"),
                     w.get("mixWords") if w.get("mixWords") is not None else "—",
                     w.get("vocalsWords") if w.get("vocalsWords") is not None else "—"])
    for group in ("all", "en", "sv"):
        w = whisper_summary[group]
        body.append([f"**average ({group})**", group,
                     fmt(w["mixWer"], "pct"), fmt(w["vocalsWer"], "pct"), "", ""])
    md += [table(["Song", "Lang", "Mix WER", "Vocals WER", "Mix words", "Vocals words"], body), ""]
    MD_PATH.write_text("\n".join(md))
    print(f"\nwrote {MD_PATH}")

    # --- results.json ----------------------------------------------------------
    doc = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "variants": summaries,
        "whisper": whisper_summary,
        "whisperPerSong": whisper_rows,
        "perSong": rows,
        "songs": {s["songId"]: s for s in songs},
    }
    JSON_PATH.parent.mkdir(parents=True, exist_ok=True)
    JSON_PATH.write_text(json.dumps(doc, ensure_ascii=False, indent=1))
    print(f"wrote {JSON_PATH}")


if __name__ == "__main__":
    main()
