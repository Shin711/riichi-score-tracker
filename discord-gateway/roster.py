"""Signup roster text. Online events are not capped."""

from __future__ import annotations

import re

_CAPACITY = re.compile(
    r"\b(?:"
    r"cap(?:ped)? at"
    r"|capacity(?: of)?"
    r"|limit(?:ed)?(?: to| of)?"
    r"|max(?:imum)?(?: of)?"
    r")\s*:?\s*(\d+)\b",
    re.IGNORECASE,
)
_ONLINE = re.compile(r"\bonline\b", re.IGNORECASE)


def is_online_event(name: str, location: str | None) -> bool:
    return bool(_ONLINE.search(name or "") or _ONLINE.search(location or ""))


def capacity_for(
    name: str, location: str | None, description: str | None, default: int
) -> int | None:
    """Seat cap for a limited event. Online events are unlimited."""
    if is_online_event(name, location):
        return None
    match = _CAPACITY.search(description or "")
    if match:
        return max(1, int(match.group(1)))
    return default


def roster_lines(signups: list[dict], start: int) -> str:
    if not signups:
        return "—"
    rendered = []
    for index, row in enumerate(signups):
        note = "" if row["ordered"] else " (order unknown)"
        rendered.append(f"{start + index}. <@{row['id']}>{note}")
    text = "\n".join(rendered)
    if len(text) <= 1000:
        return text
    return text[:1000] + "\n…"


def roster_summary(capacity: int | None) -> str:
    if capacity is None:
        return "Places follow Interested taps this bot received."
    return f"Capacity {capacity}. Places follow Interested taps this bot received."


def roster_fields(signups: list[dict], capacity: int | None) -> list[tuple[str, str]]:
    if capacity is None:
        return [("Interested", roster_lines(signups, 1))]
    return [
        ("Confirmed", roster_lines(signups[:capacity], 1)),
        ("Waitlist", roster_lines(signups[capacity:], capacity + 1)),
    ]
