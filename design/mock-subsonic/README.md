# Mock Subsonic + browser QA

A throwaway Navidrome/Subsonic server and a Playwright click-through used to test the web UI
without a phone. It lives under `design/` so it is never part of the app bundle.

```bash
# terminal 1 — mock server on :4599 (covers from design/art, generated WAV tones, CORS)
node design/mock-subsonic/server.mjs

# terminal 2 — the app
cd app && npm run dev -- --port 5175

# terminal 3 — click through everything in headless Chromium
cd design/mock-subsonic && npm install       # playwright-core only, outside app/package.json
node qa.mjs
```

Login with server `http://127.0.0.1:4599`, user `demo`, any password.

`qa.mjs` prints its pass/fail list to stdout (pipe it to a file if you like), saves screenshots of
failed steps under `/tmp/opencode/qa-shots/`, the browser console to `/tmp/opencode/qa-console.txt`
and the in-app diagnostics to `/tmp/opencode/diagnostics.txt`.
