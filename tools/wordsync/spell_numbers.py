"""Spell numbers for the aligner: it works on romanised letters, so digit runs ("22", "1999", "5")
match no sound and get no timing. spell() turns them into words in English (default) or Swedish.

English convention: 4-digit numbers 1100-2099 are read as years, the way people say them:
"nineteen ninety-nine", "nineteen oh five", "two thousand five", "twenty twenty-five".
"""
import re

_EN_UNITS = ("zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine")
_EN_TEENS = ("ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen",
             "eighteen", "nineteen")
_EN_TENS = ("", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety")

_SV_UNITS = ("noll", "ett", "två", "tre", "fyra", "fem", "sex", "sju", "åtta", "nio")
_SV_TEENS = ("tio", "elva", "tolv", "tretton", "fjorton", "femton", "sexton", "sjutton", "arton",
             "nitton")
_SV_TENS = ("", "", "tjugo", "trettio", "fyrtio", "femtio", "sextio", "sjuttio", "åttio", "nittio")


def _below_100(n: int, units, teens, tens, sep: str = "-") -> str:
    if n < 10:
        return units[n]
    if n < 20:
        return teens[n - 10]
    t, u = divmod(n, 10)
    return tens[t] + (f"{sep}{units[u]}" if u else "")


def _en_cardinal(n: int) -> str:
    if n < 100:
        return _below_100(n, _EN_UNITS, _EN_TEENS, _EN_TENS)
    if n < 1000:
        h, rest = divmod(n, 100)
        return f"{_EN_UNITS[h]} hundred" + (f" {_en_cardinal(rest)}" if rest else "")
    th, rest = divmod(n, 1000)
    return f"{_EN_UNITS[th]} thousand" + (f" {_en_cardinal(rest)}" if rest else "")


def _en_year(n: int) -> str:
    """Years 1100-2099 as spoken English (see the module docstring)."""
    if n < 2000:
        first, last = divmod(n, 100)
        head = _below_100(first, _EN_UNITS, _EN_TEENS, _EN_TENS)
        if last == 0:
            return f"{head} hundred"
        if last < 10:
            return f"{head} oh {_EN_UNITS[last]}"
        return f"{head} {_below_100(last, _EN_UNITS, _EN_TEENS, _EN_TENS)}"
    if n < 2010:
        return "two thousand" + (f" {_EN_UNITS[n - 2000]}" if n > 2000 else "")
    return f"twenty {_below_100(n - 2000, _EN_UNITS, _EN_TEENS, _EN_TENS)}"


def _sv_cardinal(n: int) -> str:
    if n < 100:
        return _below_100(n, _SV_UNITS, _SV_TEENS, _SV_TENS, "")
    if n < 1000:
        h, rest = divmod(n, 100)
        return ("" if h == 1 else _SV_UNITS[h]) + "hundra" + (_sv_cardinal(rest) if rest else "")
    if 1100 <= n < 2000:
        # Swedish reads 19xx as "nittonhundranittionio" even as a cardinal.
        first, last = divmod(n, 100)
        return (_below_100(first, _SV_UNITS, _SV_TEENS, _SV_TENS, "") + "hundra"
                + (_sv_cardinal(last) if last else ""))
    th, rest = divmod(n, 1000)
    head = "ettusen" if th == 1 else _SV_UNITS[th] + "tusen"
    return head + (_sv_cardinal(rest) if rest else "")


def _number(run: str, lang: str | None) -> str:
    """A digit run as words. Leading zeros (phone numbers, 007) and runs over 9999 are read
    digit by digit; that still gives the aligner something to time."""
    units = _SV_UNITS if lang == "sv" else _EN_UNITS
    if (len(run) > 1 and run[0] == "0") or int(run) > 9999:
        return " ".join(units[int(d)] for d in run)
    n = int(run)
    if lang == "sv":
        return _sv_cardinal(n)
    if 1100 <= n <= 2099 and len(run) == 4:
        return _en_year(n)
    return _en_cardinal(n)


def spell(token: str, lang: str | None = None) -> str:
    """Replace each digit run in token with words; non-numeric parts stay, joined by spaces so
    the aligner sees them as separate words ("1st" -> "one st"). Only the romanised form of a
    word is spelled; the display text keeps its digits."""
    parts, last = [], 0
    for m in re.finditer(r"\d+", token):
        if m.start() > last:
            parts.append(token[last:m.start()])
        parts.append(_number(m.group(), lang))
        last = m.end()
    if last < len(token):
        parts.append(token[last:])
    return " ".join(p for p in parts if p)
