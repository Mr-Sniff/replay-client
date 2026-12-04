#!/usr/bin/env python3
"""Embed design/art/*.jpg into a prototype as data URLs.

Replaces the placeholder `const ART = {/*ART_DATA*/};` (or a previous injection) so the HTML
stays self-contained. Usage: python3 design/inject-art.py design/proto-3f.html
"""
import base64
import json
import pathlib
import re
import sys

page = pathlib.Path(sys.argv[1])
art_dir = pathlib.Path(__file__).with_name("art")
data = {
    p.stem: "data:image/jpeg;base64," + base64.b64encode(p.read_bytes()).decode()
    for p in sorted(art_dir.glob("*.jpg"))
}
html = page.read_text()
new, n = re.subn(r"const ART = \{.*?\};", lambda _: "const ART = " + json.dumps(data) + ";", html, count=1, flags=re.S)
if n != 1:
    sys.exit("placeholder `const ART = {...};` not found")
page.write_text(new)
print(f"embedded {len(data)} images into {page} ({len(new) // 1024} KB)")
