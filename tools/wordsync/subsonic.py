"""Tiny Subsonic client for the word-sync experiments. Credentials come from the Replay site's .env."""
import hashlib, json, os, secrets, urllib.parse, urllib.request

ENV = os.environ.get("REPLAY_ENV", "/mnt/main/dev/music-tracker/app/.env")
SERVER = os.environ.get("NAVIDROME_URL", "http://127.0.0.1:30043")


def _creds():
    vals = {}
    for line in open(ENV):
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.strip().split("=", 1)
            vals[k] = v.strip().strip('"').strip("'")
    return vals["NAVIDROME_USER"], vals["NAVIDROME_PASS"]


def url(method, **params):
    user, password = _creds()
    salt = secrets.token_hex(6)
    token = hashlib.md5((password + salt).encode()).hexdigest()
    q = {"u": user, "t": token, "s": salt, "v": "1.16.1", "c": "wordsync", "f": "json", **params}
    return f"{SERVER}/rest/{method}?{urllib.parse.urlencode(q)}"


def call(method, **params):
    with urllib.request.urlopen(url(method, **params), timeout=60) as r:
        body = json.load(r)["subsonic-response"]
    if body.get("status") != "ok":
        raise RuntimeError(body.get("error"))
    return body


def search(query):
    return call("search3", query=query, songCount=10, artistCount=0, albumCount=0).get("searchResult3", {}).get("song", [])


def lyrics(song_id):
    return call("getLyricsBySongId", id=song_id).get("lyricsList", {}).get("structuredLyrics", [])


def download(song_id, path):
    with urllib.request.urlopen(url("download", id=song_id), timeout=300) as r, open(path, "wb") as f:
        while chunk := r.read(1 << 16):
            f.write(chunk)
