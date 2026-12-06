# Word sync worker

Turns **Request word sync** taps from Replay Player into word-timed lyrics. The app writes
`<data>/wordsync/requests/<songId>.json`; `worker.py` picks the oldest `queued` one, runs
`align.py` (Demucs vocals + MMS_FA alignment + Whisper), writes `<data>/lyrics/<songId>.json`
where Replay serves it, and marks the request `done` or `failed`. Progress is written to the
request's `stage` field so Settings can show "Working: separating vocals" and so on.

`<data>` defaults to `/mnt/main/dev/music-tracker/app/data`; override with `WORDSYNC_DATA`.
The worker polls every 10 s, handles one song at a time, and re-queues a request left
`processing` by a crash.

## Install

```sh
python3 -m venv ~/opt/wordsync
~/opt/wordsync/bin/pip install torch torchaudio demucs faster-whisper

mkdir -p ~/.config/systemd/user
cp tools/wordsync/wordsync.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now wordsync.service
```

(From the replay-player repository root. `subsonic.py` reads Navidrome credentials from
`/mnt/main/dev/music-tracker/app/.env`, overridable with `REPLAY_ENV`.)

## Check it

```sh
journalctl --user -u wordsync -f          # stage lines from align.py
systemctl --user status wordsync.service
```

The unit caps the cgroup at 2.8 GB with no swap, runs at `Nice=10` and restarts on failure.
Cgroup memory limits in a user unit need systemd's cgroup delegation (systemd 248+ on a
normal desktop install). Restart with `systemctl --user restart wordsync` after updating the
scripts; the running align.py child is stopped when the unit stops.

Logs (from the worker or align.py) are the source of truth: a failed request keeps the last
log line as its `error`, and the same song can be requested again (Retry in Settings).
