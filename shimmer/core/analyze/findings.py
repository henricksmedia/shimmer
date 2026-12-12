"""What Analyze reports, card by card: findings(source) -> [Finding].

Each finding is {card, value, unit, detail, level, amount} (docs/API.md
§3), keyed by a "What do you hear?" card (shimmer.core.catalog). `level` is
"some" or "a lot" where the detector grades it; `amount` is the Amount
(0-1) Analyze recommends for the card's fix, or None.

What reports:

- **Fixed tones:** the whole-file scan the notch uses. The notch removes
  96 % of a fixed tone.
- **Loudness:** how far the song sits under the chosen Loudness target.
- **Lack of air, Low-mid build-up:** the song's tone against the tone
  target (analyze/detectors.py).
- **Vocal grain, Sibilance, Harshness:** slow_findings(), run after the
  upload in their own job (POST /api/detect).

Every other card reports nothing until its detector passes its own tests.
A card that cannot measure its fault stays quiet rather than guess: the old
detector recommended cleaning finished masters (PITFALLS "A metric that
cannot fail").
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Sequence

from .. import catalog
from ..audio import meters
from ..repair.notch import plan_from_lines
from . import detectors
from .tones import scan_fixed_lines

LOUDNESS_REPORT_DB = 1.0       # under the target by less than this: no finding

# Plain-English "Worth a quick listen" thresholds: catches mild whole-song or
# chorus-only AI quirks without auto-arming fixes on clean studio masters.
HINT_SHIMMER_WHOLE, HINT_SHIMMER_PEAK = 0.08, 0.22
HINT_SHEEN_WHOLE, HINT_SHEEN_PEAK = 0.06, 0.10
HINT_PHASINESS_WHOLE, HINT_PHASINESS_PEAK = 0.09, 0.14
HINT_GRAIN_WHOLE_DB, HINT_GRAIN_PEAK_DB = 1.9, 2.2
HINT_SIBILANCE_WHOLE, HINT_SIBILANCE_PEAK = 0.05, 0.11
HINT_HARSHNESS_WHOLE, HINT_HARSHNESS_PEAK = 0.035, 0.09
HINT_MUD_DB = 1.2


@dataclass(frozen=True)
class Finding:
    card: str
    value: float
    unit: str
    detail: str
    level: str = ""
    amount: Optional[float] = None
    at_s: Optional[float] = None


def findings(source, loudness_target: str = catalog.DEFAULT_LOUDNESS) -> List[Finding]:
    """What this song has, as findings for the cards. Measures only."""
    out: List[Finding] = []
    for n in plan_from_lines(scan_fixed_lines(source.audio, source.sr), source.sr).notches:
        out.append(Finding(
            "tones", round(n.hz, 1), "Hz",
            f"A steady tone at {n.hz / 1000.0:.2f} kHz, {n.excess_db:.0f} dB above "
            f"its surroundings for most of the song", amount=1.0))

    target = catalog.loudness_target(loudness_target)
    lufs = meters.loudness(source.audio, source.sr)
    if math.isfinite(lufs) and target.lufs - lufs >= LOUDNESS_REPORT_DB:
        under = target.lufs - lufs
        level = f"{target.lufs:g}".replace("-", "−")   # a real minus sign, as on screen
        out.append(Finding(
            "loudness", round(under, 1), "dB",
            f"{under:.1f} dB quieter than {target.label} ({level} LUFS)"))

    air = detectors.air(source)
    if air is not None and air.level:
        out.append(Finding(
            "air", air.value, air.unit,
            f"The top end (8-16 kHz) sits {air.value:.1f} dB under the tone target",
            level=air.level))
    mud = detectors.lowmid(source)
    if mud.level:
        out.append(Finding(
            "mud", mud.value, mud.unit,
            f"The low mids (200-500 Hz) sit {mud.value:.1f} dB over the tone target",
            level=mud.level, amount=detectors.amount("mud", mud.level)))
    return out


def _peak_time(source, card: str) -> Optional[float]:
    if card == "shimmer":
        return detectors.shimmer_profile(source)[2]
    if card == "sheen":
        return detectors.sheen_profile(source)[2]
    if card == "phasiness":
        return detectors.phasiness_profile(source)[2]
    if card == "grain":
        return detectors.grain_peak(source)[1]
    if card in ("sibilance", "harshness"):
        return detectors.acting_peak(source, card)[1]
    return None


def slow_findings(source, step=None) -> List[Finding]:
    """The findings of the slow detectors (analyze/detectors.py SLOW), which
    the screen asks for after the upload, as their own job."""
    readings = detectors.slow(source, step)
    out: List[Finding] = []
    for card, _fn, text in detectors.SLOW:
        r = readings[card]
        if r.level:
            out.append(Finding(card, r.value, r.unit, text.format(v=r.value),
                               level=r.level, amount=detectors.amount(card, r.level),
                               at_s=_peak_time(source, card)))
    return out


def listen_hints(source, already_found: Optional[Sequence[str]] = None) -> List[Dict[str, Any]]:
    """Plain-English "Worth a quick listen" suggestions for mild or chorus-only
    AI quirks that did not cross the auto-arm threshold.

    Reuses the cached profiles computed by slow_findings(), never auto-arms a
    fix on export, and carries zero technical jargon (no dB/Hz/% numbers) so
    the listener can jump to the exact moment and let their ears decide."""
    skip = set(already_found or ())
    hints: List[Dict[str, Any]] = []

    def add(card: str, headline: str, at_s: Optional[float], try_amount: float) -> None:
        if card in skip:
            return
        hints.append({
            "card": card,
            "label": catalog.card(card).label,
            "headline": headline,
            "at_s": round(float(at_s), 1) if at_s is not None else None,
            "try_amount": round(float(try_amount), 2),
        })

    sheen_whole, sheen_peak, sheen_at = detectors.sheen_profile(source)
    if "shimmer" not in skip:
        m_whole, m_peak, m_at = detectors.shimmer_profile(source)
        # Surface Shimmer (1-4.5 kHz) when mid-band shimmer itself shows up OR
        # when high-band AI sheen is strong (mid-band wash commonly accompanies it),
        # while staying silent on clean commercial masters.
        if m_peak >= HINT_SHIMMER_PEAK or m_whole >= HINT_SHIMMER_WHOLE:
            add("shimmer", "Metallic midrange wash behind vocals and instruments", m_at, 0.70)
        elif sheen_whole >= detectors.SHEEN_SOME or sheen_peak >= 0.25:
            add("shimmer", "Metallic midrange wash often rides under high sheen", sheen_at, 0.70)

    if "sheen" not in skip:
        if sheen_peak >= HINT_SHEEN_PEAK or sheen_whole >= HINT_SHEEN_WHOLE:
            add("sheen", "Glassy metallic sheen in the highs", sheen_at, 0.40)

    if "phasiness" not in skip:
        p_whole, p_peak, p_at = detectors.phasiness_profile(source)
        if p_peak >= HINT_PHASINESS_PEAK or p_whole >= HINT_PHASINESS_WHOLE:
            add("phasiness", "Swirly, phasey reverb tails", p_at, 0.40)

    if "grain" not in skip:
        g_whole = detectors.grain_db(detectors.grain_windows(source))
        g_peak, g_at = detectors.grain_peak(source)
        if g_peak >= HINT_GRAIN_PEAK_DB or (g_whole is not None and g_whole >= HINT_GRAIN_WHOLE_DB):
            add("grain", "Vocals sound a little fuzzy", g_at, 0.40)

    if "sibilance" not in skip:
        sib_whole = detectors.acting_share(source, "sibilance")
        sib_peak, sib_at = detectors.acting_peak(source, "sibilance")
        if sib_peak >= HINT_SIBILANCE_PEAK or sib_whole >= HINT_SIBILANCE_WHOLE:
            add("sibilance", "Sharp 's' sounds on vocals", sib_at, 0.45)

    if "harshness" not in skip:
        h_whole = detectors.acting_share(source, "harshness")
        h_peak, h_at = detectors.acting_peak(source, "harshness")
        if h_peak >= HINT_HARSHNESS_PEAK or h_whole >= HINT_HARSHNESS_WHOLE:
            add("harshness", "Upper mids get a bit sharp", h_at, 0.45)

    if "mud" not in skip:
        mud = detectors.lowmid(source)
        if not mud.level and mud.value >= HINT_MUD_DB:
            add("mud", "Low mids sound slightly thick", None, 0.40)

    return hints[:4]
