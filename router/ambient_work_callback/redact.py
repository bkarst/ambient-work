"""Masks secrets before anything is stored (spec § Privacy, security and retention: Redaction).

What counts as a secret is defined once, in packages/redaction/rules.json. The worker loads the same
file (services/worker/src/redact.ts), and both test suites run the vectors beside it.
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class Rule:
    kind: str
    pattern: re.Pattern[str]
    group: int
    literals: tuple[str, ...]
    # Written in lower case and matched against the lowered text.
    lowered: bool
    # Mask only a value that looks generated.
    generated: bool


# Two levels up from this package, in the repository and in the image alike.
_RULES_FILE = Path(__file__).resolve().parents[2] / "packages" / "redaction" / "rules.json"
_DOC = json.loads(_RULES_FILE.read_text(encoding="utf-8"))
_MASK: str = _DOC["mask"]
_MIN_LENGTH: int = _DOC["minLength"]
_MIN_ENTROPY: float = _DOC["minEntropy"]
# ASCII, so that \b means what it means in the worker's JavaScript.
RULES = tuple(
    Rule(r["kind"], re.compile(r["pattern"], re.ASCII), r["group"], tuple(r["literals"]), bool(r.get("lowered")), bool(r.get("generated")))
    for r in _DOC["rules"]
)
_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


def _lowered(text: str) -> str:
    """The text in lower case, at the same length, so offsets in it are offsets in the original."""
    low = text.lower()
    # A handful of non-ASCII letters change length when lowered; str.translate is slow but exact.
    return low if len(low) == len(text) else text.translate(_LOWER)


def _entropy(text: str) -> float:
    """Shannon entropy in bits per character."""
    counts: dict[str, int] = {}
    for ch in text:
        counts[ch] = counts.get(ch, 0) + 1
    return -sum((n / len(text)) * math.log2(n / len(text)) for n in counts.values())


def _looks_generated(value: str) -> bool:
    if value.startswith("[REDACTED:"):
        return False
    has_digit = any("0" <= c <= "9" for c in value)
    has_letter = any("a" <= c.lower() <= "z" for c in value)
    return has_digit and has_letter and _entropy(value) >= _MIN_ENTROPY


def _apply(rule: Rule, text: str) -> tuple[str, int]:
    haystack = _lowered(text) if rule.lowered else text
    for literal in rule.literals:
        if literal in haystack:
            break
    else:
        return text, 0
    pieces: list[str] = []
    last = found = 0
    for match in rule.pattern.finditer(haystack):
        start, end = match.span(rule.group)
        # A name followed by "(" is a function call, not a value.
        if rule.generated and (not _looks_generated(text[start:end]) or text[end : end + 1] == "("):
            continue
        pieces += [text[last:start], _MASK.replace("{kind}", rule.kind)]
        last = end
        found += 1
    return ("".join(pieces + [text[last:]]), found) if found else (text, 0)


def redact_text(text: str) -> tuple[str, int]:
    """Returns the text with secrets masked, and how many were masked."""
    total = 0
    for rule in RULES:
        text, found = _apply(rule, text)
        total += found
    return text, total


def redact(value: Any) -> tuple[Any, int]:
    """Masks secrets in every string of a JSON-like value. Keys are left alone."""
    if isinstance(value, str):
        # Too short to hold a secret worth masking.
        return redact_text(value) if len(value) >= _MIN_LENGTH else (value, 0)
    if isinstance(value, dict):
        total = 0
        out_dict = {}
        for key, item in value.items():
            out_dict[key], n = redact(item)
            total += n
        return out_dict, total
    if isinstance(value, (list, tuple)):
        total = 0
        out_list = []
        for item in value:
            masked, n = redact(item)
            out_list.append(masked)
            total += n
        return out_list, total
    return value, 0
