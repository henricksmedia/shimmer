"""render(source, settings, window=None): the one sound path.

Every tab calls this: the Master tab's export and its live preview, Batch,
album mode and Remix. The old app had six copies of load, clean, master and
save, and its preview differed from its export in 13 ways
(docs/ARCHITECTURE.md §5). Here the preview is the same render on a window,
so it matches the export by construction.

The order, each stage at its place in the chain:

  1. Output rate. Resample for the chosen format first (the release copy is
     44.1 kHz), so the limiter's ceiling holds at the rate that is written.
  2. Fixes. One tool per card that is on (_FIX_TOOLS): the de-click first,
     since a click would ring on through a notch; then the Fixed tones
     notch; then the spectral de-noise, the voice de-noise, the de-esser
     and the dynamic EQ.
     A tool whose plan reads the whole song slowly (SLOW_PLAN) says how far
     it has got, once per song; prepare() does that work ahead of a preview.
  2b. With mastering on, the tone curve, worked out once from the whole raw
     song and applied after the fixes. Settings.tone_target picks it:
     Standard (the default) makes a broad move toward a finished master's
     tone (tone.standard_curve); Built-in is 1.1.1's curve, ported
     bit-exact; with a reference track, the curve moves the song toward the
     reference (tone.match_curve).
  3. The user EQ, and with mastering on the 25 Hz low-cut.
  3b. Standard only: the chain online mastering services run
     (master.standard): multiband compressor, glue compressor, saturation,
     mono bass and width. Its gains are worked out once from the whole
     song.
  4. Level: with mastering on, one static loudness gain, the peak shaper
     and the true-peak limiter; with it off and "preserve volume" on, one
     gain back to the song's own level. Either gain is always worked out
     from the whole song.

Around render(), the Master tab's export (shimmer/api/render.py) cuts the
edges you placed in Trim before it, and adds your fades after it, so the
limiter can't flatten them. export() then adds dither and writes the file.

A window renders only its span, plus a lead-in and a tail. The filters,
the notches and the limiter then settle exactly as they do in a full
render.
"""
from __future__ import annotations

import dataclasses
import math
import os
import threading
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

from . import catalog
from .analyze import tone_plan as _planner
from .analyze.comb import analyze_comb
from .analyze.percussion import percussive_share
from .analyze.track import REF_FREQS
from .analyze.tones import estimate_cutoff_hz, scan_fixed_lines
from .audio import eq as user_eq
from .audio import filters, io, meters
from .master import limiter, loudness, standard, tone
from .progress import Progress
from .repair import comb as comb_repair
from .repair import declick, deesser, dynamic_eq, mid_shimmer, notch, phasiness, sheen, vocal_grain
from .settings import EqBand, Settings

LEAD_IN_S = 1.0            # filters and the limiter's release settle in this
TAIL_S = 0.5               # zero-phase filters and the limiter's lookahead
LOW_CUT_HZ = 25.0
_CACHE_LIMIT = 16

# "Preserve volume" (mastering off), as 1.1.1 did it: match the song's own
# RMS, never louder than a 0.999 peak allows, within 4x either way.
_PRESERVE_PEAK = 0.999
_PRESERVE_MAX_SCALE = 4.0

# Cards whose fix is part of mastering, not a cleaning tool.
_MASTERING_TOOLS = ("tone_target", "loudness_target")

# The fixes after the notch, in the order they run: (card, tool module).
# Each module has plan(audio, sr), worked out once from the whole song and
# kept with it; apply(x, sr, plan, amount, offset), which returns x itself
# when it changes nothing; and summary(plan, amount) for the report.
_FIX_TOOLS: Tuple[Tuple[str, Any], ...] = (
    ("clicks", declick),
    ("shimmer", mid_shimmer),
    ("sheen", sheen),
    ("grain", vocal_grain),
    ("sibilance", deesser),
    ("harshness", dynamic_eq.HARSHNESS),
    ("mud", dynamic_eq.MUD),
    ("phasiness", phasiness),
)
BUILT_CARDS = tuple(card for card, _ in _FIX_TOOLS)
# These run before the notch: a click would ring on through a notch filter.
_BEFORE_NOTCH = ("clicks",)


@dataclass(eq=False)
class Source:
    """A song, loaded once. It keeps what render() works out about the whole
    song (the audio at other rates, the tones found, the loudness before
    mastering), so a preview window does not redo it."""
    audio: np.ndarray                      # float32, (samples, channels)
    sr: int
    path: Optional[str] = None
    _cache: Dict[Any, Any] = field(default_factory=dict, repr=False)
    # Work in progress, by key: two threads asking for the same thing at once
    # (a preview and an export, or the prepare job) work it out once.
    _busy: Dict[Any, Any] = field(default_factory=dict, repr=False)
    _latest: Dict[str, Tuple[Any, Any]] = field(default_factory=dict, repr=False)
    _lock: Any = field(default_factory=threading.Lock, repr=False)

    @classmethod
    def from_array(cls, x: np.ndarray, sr: int, path: Optional[str] = None) -> "Source":
        a = np.asarray(x, dtype=np.float32)
        if a.ndim == 1:
            a = a[:, None]
        return cls(a, int(sr), os.path.abspath(os.fspath(path)) if path else None)

    @classmethod
    def load(cls, path) -> "Source":
        x, sr = io.load(path)
        return cls(x, sr, os.path.abspath(os.fspath(path)))

    @property
    def duration_s(self) -> float:
        return self.audio.shape[0] / self.sr

    def at_rate(self, sr: int) -> np.ndarray:
        if int(sr) == self.sr:
            return self.audio
        return self._remember(("rate", int(sr)),
                              lambda: io.resample(self.audio, self.sr, sr)[0].astype(np.float32))

    def _remember(self, key: Any, make) -> Any:
        """The value for key, worked out by make() the first time. A thread
        that asks while another is still working it out waits for that one
        rather than doing the work again. If that one fails or is cancelled,
        the next to ask works it out itself."""
        while True:
            with self._lock:
                if key in self._cache:
                    return self._cache[key]
                busy = self._busy.get(key)
                if busy is None:
                    busy = self._busy[key] = threading.Event()
                    break
            busy.wait()
        try:
            value = make()
            with self._lock:
                if len(self._cache) >= _CACHE_LIMIT:
                    self._cache.pop(next(iter(self._cache)))
                self._cache[key] = value
            return value
        finally:
            with self._lock:
                self._busy.pop(key, None)
            busy.set()

    def _remember_latest(self, slot: str, key: Any, make) -> Any:
        """Single-slot memo per `slot` (overwritten on key change so big
        whole-song audio buffers never accumulate in RAM)."""
        busy_key = ("_latest", slot, key)
        while True:
            with self._lock:
                cur = self._latest.get(slot)
                if cur is not None and cur[0] == key:
                    return cur[1]
                busy = self._busy.get(busy_key)
                if busy is None:
                    busy = self._busy[busy_key] = threading.Event()
                    break
            busy.wait()
        try:
            value = make()
            with self._lock:
                self._latest[slot] = (key, value)
            return value
        finally:
            with self._lock:
                self._busy.pop(busy_key, None)
            busy.set()


@dataclass
class Rendered:
    audio: np.ndarray                      # float32, (samples, channels)
    sr: int
    report: Dict[str, Any]
    settings: Settings
    source_path: Optional[str] = None      # export() refuses to write over it
    removed: Optional[np.ndarray] = None   # what the fixes took out, when asked for


def _stage(progress: Optional[Progress], key: str, label: str, detail: str = "") -> None:
    if progress is not None:
        progress.stage(key, label, detail)


def _frac(progress: Optional[Progress], value: float) -> None:
    if progress is not None:
        progress.fraction(max(0.0, min(1.0, float(value))))


def _tones_plan(source: Source, sr: int, s: Settings,
                notches: Optional[Sequence[notch.Notch]]) -> List[notch.Notch]:
    """The notches this render applies. The Fixed tones card's amount scales
    each notch's depth; "auto" applies them at full depth when the card has
    not been set. `notches` overrides the scan (the screen's own list)."""
    a = _tones_amount(s)
    if a <= 0.0:
        return []
    if notches is None:
        notches = source._remember(
            ("tones_plan", sr),
            lambda: notch.plan_from_lines(scan_fixed_lines(source.at_rate(sr), sr), sr).notches)
    return [dataclasses.replace(n, depth_db=n.depth_db * a) for n in notches]


def _tones_amount(s: Settings) -> float:
    """How deep the Fixed tones notches go, 0-1; 0 when none apply."""
    amount = s.fixes.get("tones")
    if amount is None:
        return 1.0 if s.auto else 0.0
    return max(0.0, float(amount))


def _comb_plan(
    source: Source,
    sr: int,
    s: Settings,
    notch_plan: Sequence[notch.Notch] = (),
) -> Optional[comb_repair.Plan]:
    """The whole-song surgical spectral comb plan, or None when disabled or
    auto-bypassed (no verified periodic vocoder comb found)."""
    if not s.comb_clean:
        return None
    base = source._remember(
        ("comb_plan", sr),
        lambda: comb_repair.plan(source.at_rate(sr), sr),
    )
    if not base.enabled or base.analysis is None:
        return None
    floors = tuple(
        (round(float(n.hz), 2), round(float(n.depth_db), 2), round(float(n.bw_hz), 2))
        for n in (notch_plan or ())
    )
    if not floors:
        return base
    comb_hz = [t.hz for t in base.analysis.mid_teeth] + [t.hz for t in base.analysis.side_teeth]
    overlapping = tuple(f for f in floors if any(abs(f[0] - chz) <= 18.0 for chz in comb_hz))
    if not overlapping:
        return base
    p = source._remember(
        ("comb_plan", sr, overlapping),
        lambda: comb_repair.plan(source.at_rate(sr), sr, analysis=base.analysis, notch_floors=overlapping),
    )
    return p if p.enabled else None


def _tools(source: Source, sr: int, s: Settings,
           progress: Optional[Progress] = None) -> List[Tuple[str, Any, Any, float]]:
    """The fixes after the notch this render applies, in chain order:
    (card, module, its whole-song plan, amount)."""
    out = []
    for card, mod in _FIX_TOOLS:
        amount = float(s.fixes.get(card, 0.0))
        if amount > 0.0:
            out.append((card, mod, _plan(source, sr, card, mod, progress, _mode(s, card)),
                        amount))
    return out


def _mode(s: Settings, card: str) -> Optional[str]:
    """How this card's fix works in these settings (catalog.Card.modes)."""
    return catalog.card_mode(card, s.fix_modes.get(card))


def _plan_key(card: str, sr: int, mode: Optional[str]) -> Tuple:
    """A plan's cache key. A card's default mode keeps the plain key."""
    return (card, "plan", sr) if mode in (None, catalog.card_mode(card)) else (
        card, "plan", sr, mode)


def _is_slow_plan(mod: Any, mode: Optional[str]) -> bool:
    """Whether `mod` in `mode` must read the whole song in a slow prepare job."""
    slow_modes = getattr(mod, "SLOW_PLAN_MODES", None)
    if slow_modes is not None:
        return mode in slow_modes
    return bool(getattr(mod, "SLOW_PLAN", False))


def _plan(source: Source, sr: int, card: str, mod: Any,
          progress: Optional[Progress] = None, mode: Optional[str] = None) -> Any:
    """A tool's whole-song plan, worked out once per song, rate and mode. A
    slow one (SLOW_PLAN / SLOW_PLAN_MODES) says how far it has got under Fixes,
    and stops there if the run is cancelled. A mode in the tool's STEM_MODES
    gets the song's vocal first (_vocal_stem)."""
    key = _plan_key(card, sr, mode)
    pass_mode = bool(getattr(mod, "PASS_MODE", False))
    if not _is_slow_plan(mod, mode):
        if pass_mode:
            return source._remember(key, lambda: mod.plan(source.at_rate(sr), sr, mode=mode))
        return source._remember(key, lambda: mod.plan(source.at_rate(sr), sr))
    c = catalog.card(card)
    label = f"{c.label}: {catalog.TOOL_LABELS.get(c.tool or '', card)}"

    def step(f: float) -> None:
        frac = max(0.0, min(1.0, float(f)))
        _frac(progress, 0.12 + 0.46 * frac)
        _stage(progress, "fixes", label, f"reading the whole song once, {frac:.0%}")

    def make() -> Any:
        if mode in getattr(mod, "STEM_MODES", ()):
            vocal, why = _vocal_stem(source, sr, progress, label)
            if vocal is None:
                return mod.plan(source.at_rate(sr), sr, step=step, note=why)
            return mod.plan(source.at_rate(sr), sr, step=step, vocal=vocal)
        if pass_mode:
            return mod.plan(source.at_rate(sr), sr, step=step, mode=mode)
        return mod.plan(source.at_rate(sr), sr, step=step)
    return source._remember(key, make)


# How the engine gets a song's vocal, for a fix mode that needs it (a
# tool's STEM_MODES). The engine carries no splitter of its own: the app
# hands one in at start-up (set_vocal_splitter; shimmer/api/render.py uses
# the Remix tab's). It is called as splitter(path, sr, report) and returns
# (vocal or None, why not); report(detail) says how far it has got.
_VOCAL_SPLITTER: Optional[Any] = None


def set_vocal_splitter(splitter: Optional[Any]) -> None:
    global _VOCAL_SPLITTER
    _VOCAL_SPLITTER = splitter


def _vocal_stem(source: Source, sr: int, progress: Optional[Progress],
                label: str) -> Tuple[Optional[np.ndarray], str]:
    """The song's vocal at `sr` and the song's length, or (None, why not)."""
    path = source.path
    if not path or not os.path.isfile(path):
        return None, "the song has no file on disk to split"
    if _VOCAL_SPLITTER is None:
        return None, "the Remix splitter is not installed"
    try:
        vocal, why = _VOCAL_SPLITTER(
            path, sr, lambda detail: _stage(progress, "fixes", label,
                                            f"splitting out the vocal: {detail}"))
    except Exception as e:  # noqa: BLE001 - a failed split falls back, and says why
        if progress is not None:
            progress.check()
        return None, f"the split failed ({type(e).__name__})"
    if vocal is None:
        return None, why or "the split has no vocal"
    vocal = np.asarray(vocal, dtype=np.float32)
    vocal = vocal[:, None] if vocal.ndim == 1 else vocal
    n = source.at_rate(sr).shape[0]
    out = np.zeros((n, vocal.shape[1]), dtype=np.float32)
    out[:min(n, vocal.shape[0])] = vocal[:n]
    return out, ""


def plans_pending(source: Source, settings: Optional[Settings] = None) -> List[str]:
    """The cards on in these settings whose fix still has to read the whole
    song first: a slow plan (SLOW_PLAN / SLOW_PLAN_MODES) not yet worked out
    for this song. It never does the work."""
    s = settings if settings is not None else Settings()
    sr = catalog.output_format(s.format).rate_for(source.sr)
    return [card for card, mod in _FIX_TOOLS
            if float(s.fixes.get(card, 0.0)) > 0.0 and _is_slow_plan(mod, _mode(s, card))
            and _plan_key(card, sr, _mode(s, card)) not in source._cache]


def prepare(source: Source, settings: Optional[Settings] = None,
            progress: Optional[Progress] = None) -> None:
    """Do now the whole-song work the slow fixes need, saying how far it has
    got, so the previews after it are quick. The screen runs this as its own
    job the first time a card like Shimmer is on for a song. Cancel stops it
    and keeps nothing half done."""
    s = settings if settings is not None else Settings()
    sr = catalog.output_format(s.format).rate_for(source.sr)
    pending = plans_pending(source, s)
    for card, mod in _FIX_TOOLS:
        if card in pending:
            _plan(source, sr, card, mod, progress, _mode(s, card))


def _tools_key(s: Settings) -> Tuple:
    return tuple((card, float(s.fixes[card]), _mode(s, card)) for card in BUILT_CARDS
                 if s.fixes.get(card, 0.0) > 0.0)


def _fix(x: np.ndarray, sr: int, plan: List[notch.Notch],
         tools: Sequence[Tuple[str, Any, Any, float]] = (), offset: int = 0,
         comb_plan: Optional[comb_repair.Plan] = None) -> np.ndarray:
    """The fixes: de-click, Fixed tones notch, surgical spectral comb cleaner
    (when a verified periodic comb is present), then each other tool. Returns
    `x` itself when nothing applies, so a bypass render is bit-exact.

    When both Fixed tones notches and AI Vocoder Shield are active, notches
    whose frequency is already covered by the comb cleaner (+/- 18 Hz) are
    yielded to the linear-phase Mid/Side comb FIR so no pitch is cut twice."""
    y = x
    for card, mod, p, amount in tools:
        if card in _BEFORE_NOTCH:
            y = mod.apply(y, sr, p, amount, offset)
    eff_plan = plan
    if plan and comb_plan is not None and comb_plan.enabled and comb_plan.analysis is not None:
        comb_hz = [t.hz for t in comb_plan.analysis.mid_teeth] + [t.hz for t in comb_plan.analysis.side_teeth]
        if comb_hz:
            eff_plan = [n for n in plan if all(abs(n.hz - chz) > 18.0 for chz in comb_hz)]
    y = notch.apply(y, sr, eff_plan) if eff_plan else y
    if comb_plan is not None and comb_plan.enabled:
        y = comb_repair.apply(y, sr, comb_plan, 1.0, offset)
    for card, mod, p, amount in tools:
        if card not in _BEFORE_NOTCH:
            y = mod.apply(y, sr, p, amount, offset)
    return y


def _reference(reference: Optional[Source]) -> Optional[Tuple[Tuple[float, ...], Optional[float]]]:
    """A reference track's tone shape and bandwidth cutoff, worked out once
    and kept with it. Plain values, so they can be part of a cache key."""
    if reference is None:
        return None

    def make():
        x = reference.audio
        return (tuple(float(v) for v in tone.reference_shape(x, reference.sr)),
                estimate_cutoff_hz(x, reference.sr).get("cutoff_hz"))
    return reference._remember(("reference_shape",), make)


def tone_mode(s: Settings, reference: Optional[Source] = None) -> str:
    """How mastering shapes this song: "reference" when render() has a
    reference track, else "builtin" or "standard" (Settings.tone_target;
    "reference" with no track falls back to the default)."""
    if reference is not None:
        return "reference"
    if s.tone_target == "builtin":
        return "builtin"
    return "standard"


def _tone_guard_key(s: Settings) -> Tuple[float, float, float, float]:
    """Cleanup amounts that restrain Tone EQ boosts in overlapping bands."""
    return (
        round(float(s.fixes.get("shimmer", 0.0)), 3),
        round(float(s.fixes.get("sheen", 0.0)), 3),
        round(float(s.fixes.get("harshness", 0.0)), 3),
        round(float(s.fixes.get("sibilance", 0.0)), 3),
    )


def _tone_key(s: Settings, reference: Optional[Source]) -> Tuple:
    """What the tone curve, and the chain after it, depend on besides the
    song."""
    ref = _reference(reference)
    gk = _tone_guard_key(s)
    if ref is None:
        if tone_mode(s) == "standard":
            return ("standard", s.intensity, s.tilt, gk)
        return (s.intensity, s.tilt, gk)
    return ("match", s.match_amount, s.tilt, ref, gk)


def _tone_curve(source: Source, sr: int, s: Settings,
                reference: Optional[Source] = None) -> List[float]:
    """The mastering tone curve for this song, from the whole raw song, or
    [] when mastering is off or the curve is flat. With a reference track,
    the curve moves toward it; without one, toward 1.1.1's target (Built-in)
    or the Standard tone EQ. Restrained in bands where Cleanup is active so
    Tone EQ never puts back shimmer/sheen/harshness/sibilance just removed."""
    if not s.mastering:
        return []
    ref = _reference(reference)

    def make() -> List[float]:
        x = source.at_rate(sr)
        cutoff = _cutoff(source, sr)
        if ref is not None:
            raw = tone.match_curve(x, sr, ref[0], amount=s.match_amount, tilt=s.tilt,
                                   cutoff_hz=cutoff, ref_cutoff_hz=ref[1])
        elif tone_mode(s) == "standard":
            raw = tone.standard_curve(x, sr, s.intensity, tilt=s.tilt, cutoff_hz=cutoff)
        else:
            raw = tone.compute_tone_curve(
                x, sr, strength=tone.intensity_to_strength(s.intensity), tilt=s.tilt,
                cutoff_hz=cutoff)
        return tone.guard_tone_curve(raw, s.fixes)
    curve = source._remember(("tone_curve", sr) + _tone_key(s, reference), make)
    return curve if max(abs(v) for v in curve) >= 1e-3 else []


def _cutoff(source: Source, sr: int) -> Optional[float]:
    """The song's bandwidth cutoff at this rate, or None; worked out once."""
    return source._remember(("cutoff", sr),
                            lambda: estimate_cutoff_hz(source.at_rate(sr), sr).get("cutoff_hz"))


def _toned(x: np.ndarray, sr: int, curve: List[float], cutoff: Optional[float],
           fixes: Optional[Dict[str, float]] = None, *,
           ai_shield_active: bool = False) -> np.ndarray:
    if not curve:
        return x
    return tone.apply_tone_curve(
        x, sr, curve, cutoff_hz=cutoff,
        side_guard_bands=tone.side_no_boost_bands(fixes, ai_shield_active=ai_shield_active),
    )


def _premaster(x: np.ndarray, sr: int, s: Settings) -> np.ndarray:
    """EQ and the mastering low-cut. Returns x itself when nothing applies,
    so a bypass render is bit-exact."""
    stages = user_eq.designs(s.eq_bands, sr) if s.eq_enabled else []
    if s.mastering:
        stages.append(filters.design("high_pass", LOW_CUT_HZ, sr))
    if not stages:
        return x
    y = np.asarray(x, dtype=np.float64)
    for d in stages:
        y = filters.apply(y, sr, d)
    return y


def _whole_key(s: Settings, sr: int, plan: List[notch.Notch], what: str,
               reference: Optional[Source] = None) -> Tuple:
    return (what, sr, s.eq_enabled, s.eq_bands, s.mastering, bool(s.comb_clean),
            s.master_style, bool(s.reference_dynamics)) + _tone_key(s, reference) + (
        tuple((n.hz, n.depth_db, n.bw_hz) for n in plan), _tools_key(s))


def _gain_key(s: Settings, sr: int, plan: List[notch.Notch],
              reference: Optional[Source] = None) -> Tuple:
    """The mastering gain also depends on the target and the ceiling."""
    return _whole_key(s, sr, plan, "master_gain", reference) + (
        s.loudness_target, s.custom_lufs, s.format)


def _whole_fixed(source: Source, sr: int, s: Settings, plan: List[notch.Notch],
                 tools: Optional[Sequence[Tuple[str, Any, Any, float]]] = None) -> np.ndarray:
    """Whole-song Stage 2 (Fixes) output, 1-slot cached on `source` so EQ,
    Tilt, Mastering Style, and Loudness tweaks never re-run the entire song's
    fixes, and Shimmer/Sheen tweaks never re-run the whole-song comb FIR."""
    x = source.at_rate(sr)
    cplan = _comb_plan(source, sr, s, notch_plan=plan)
    t_list = list(tools) if tools is not None else _tools(source, sr, s)
    if not plan and not cplan and not t_list:
        return x
    plan_key = tuple((n.hz, n.depth_db, n.bw_hz) for n in plan)
    fix_key = (int(sr), bool(cplan and cplan.enabled), plan_key, _tools_key(s))

    def make_fixed() -> np.ndarray:
        has_pre = any(card in _BEFORE_NOTCH for card, _, _, _ in t_list)
        if cplan is not None and cplan.enabled and not has_pre and not plan:
            y = source._remember_latest(
                "whole_comb", (int(sr), True),
                lambda: comb_repair.apply(x, sr, cplan, 1.0, 0),
            )
            for card, mod, p, amount in t_list:
                if card not in _BEFORE_NOTCH:
                    y = mod.apply(y, sr, p, amount, 0)
            return y
        return _fix(x, sr, plan, t_list, offset=0, comb_plan=cplan)

    return source._remember_latest("whole_fixed", fix_key, make_fixed)


def _whole_premaster(source: Source, sr: int, s: Settings, plan: List[notch.Notch],
                     reference: Optional[Source] = None) -> np.ndarray:
    fixed = _whole_fixed(source, sr, s, plan)
    cplan = _comb_plan(source, sr, s, notch_plan=plan)
    return _premaster(_toned(fixed, sr, _tone_curve(source, sr, s, reference),
                             _cutoff(source, sr), s.fixes,
                             ai_shield_active=bool(cplan and cplan.enabled)), sr, s)


def _standard_on(s: Settings, reference: Optional[Source]) -> bool:
    if not s.mastering:
        return False
    mode = tone_mode(s, reference)
    if mode == "reference":
        return bool(s.reference_dynamics)
    return mode == "standard"


def _style_profile(s: Settings, reference: Optional[Source]) -> standard.StyleProfile:
    if reference is not None:
        return standard.PROFILES["standard"]
    return standard.profile_for(s.master_style)


def _width_hi_hz(s: Settings) -> float:
    """Keep stereo widening below 1 kHz when Shimmer (1-4.5 kHz) cleanup is
    active so narrow-mix widening never lifts 1-4 kHz Side shimmer back up."""
    return 1000.0 if float(s.fixes.get("shimmer", 0.0)) > 0.0 else standard.XOVER_HIGH_HZ


def _standard_key(s: Settings, sr: int, plan: List[notch.Notch],
                  reference: Optional[Source] = None) -> Tuple:
    return _whole_key(s, sr, plan, "standard_plan", reference) + (
        _style_profile(s, reference).key, bool(s.reference_dynamics), _width_hi_hz(s))


def _whole_prelevel(source: Source, sr: int, s: Settings, plan: List[notch.Notch],
                    reference: Optional[Source] = None) -> np.ndarray:
    """The whole song just before mastering's gain: the premaster, and for
    Standard styles its compressors, saturation and stereo. 1-slot cached so
    loudness target and format changes are near-instant."""
    std_on = _standard_on(s, reference)
    pre_key = (_standard_key(s, sr, plan, reference) if std_on
               else _whole_key(s, sr, plan, "prelevel", reference))

    def make_prelevel() -> np.ndarray:
        y = _whole_premaster(source, sr, s, plan, reference)
        if not std_on:
            return y
        key = _standard_key(s, sr, plan, reference)
        p = source._cache.get(key)
        if p is not None:
            return standard.apply(y, sr, p)
        p, out = standard.plan_and_run(y, sr, profile=_style_profile(s, reference),
                                       width_hi_hz=_width_hi_hz(s))
        source._remember(key, lambda: p)
        return out

    return source._remember_latest("whole_prelevel", pre_key, make_prelevel)


def _style_label(key: str) -> str:
    try:
        return catalog.master_style(key).label
    except KeyError:
        return catalog.master_style(catalog.DEFAULT_MASTER_STYLE).label


def _standard_stage_copy(sp: standard.Plan, matched: bool) -> Tuple[str, str]:
    """Truthful title and subtitle for the Master dynamics/color step, built
    from the active StyleProfile and this song's actual computed Plan."""
    key = "standard" if matched else sp.style
    title = "Reference · dynamics & color" if matched else f"Mastering · {_style_label(key)}"
    dyn = {
        "warm_analog": "deep glue compression",
        "crisp_punch": "punchy transient compression",
        "vocal_clarity": "center vocal lift, gentle mids",
        "wide_cinematic": "gentle dynamics",
    }.get(key, "multiband & glue compression")
    sat_pct = int(round(sp.sat_mix * 100))
    sat = (f"{sat_pct}% rich tape" if sp.sat_mix >= 0.45
           else f"{sat_pct}% clean tape" if sp.sat_mix <= 0.20
           else f"{sat_pct}% tape saturation")
    parts = [dyn, sat]
    if sp.side_gain_db >= 0.25:
        parts.append(f"+{sp.side_gain_db:.1f} dB stereo width")
    parts.append(f"mono bass <{int(round(sp.mono_bass_hz))} Hz")
    return title, ", ".join(parts)


def _standard_plan(source: Source, sr: int, s: Settings, plan: List[notch.Notch],
                   reference: Optional[Source] = None) -> standard.Plan:
    """Standard's whole-song plan, worked out once per song and settings."""
    prof = _style_profile(s, reference)
    w_hi = _width_hi_hz(s)
    return source._remember(
        _standard_key(s, sr, plan, reference),
        lambda: standard.plan(_whole_premaster(source, sr, s, plan, reference),
                              sr, profile=prof, width_hi_hz=w_hi))


# The gain is checked against the loudness after the shaper and limiter,
# which take a little back (0.02-0.32 LU on real songs, docs/CHAIN-AUDIT.md
# section 4), and corrected up to this many times, until within LOUDNESS_TOL.
# One pass lands within a few hundredths of a LU on real songs.
LOUDNESS_PASSES = 2
LOUDNESS_TOL_LU = 0.05


def _level(y: np.ndarray, sr: int, ceiling_dbtp: float, gain_db: float,
           offset: int = 0):
    """Mastering's level stage: static gain, sustained leveler, 4x soft peak
    shaper, and program-dependent dual-release true-peak limiter."""
    y = np.asarray(y, dtype=np.float64) * 10.0 ** (gain_db / 20.0)
    y, leveler = limiter.sustained_leveler(y, sr, ceiling_dbtp, offset=offset)
    y, shaper = limiter.soft_peak_shaper(y, ceiling_dbtp)
    y, lim = limiter.true_peak_limiter(y, sr, ceiling_dbtp, offset=offset)
    return y, leveler, shaper, lim


def _sub_excess_db(x: np.ndarray, sr: int) -> float:
    """25-60 Hz sub-bass energy relative to 80-250 Hz musical bass body (dB)."""
    from scipy.signal import butter, sosfilt
    if sr < 8000 or x.shape[0] < int(0.4 * sr):
        return -10.0
    m = 0.5 * (x[:, 0] + x[:, 1]) if x.ndim > 1 and x.shape[1] >= 2 else x.reshape(-1)
    m = m.astype(np.float64, copy=False)
    s_sub = butter(4, [25.0, 60.0], btype="bandpass", fs=sr, output="sos")
    s_body = butter(4, [80.0, 250.0], btype="bandpass", fs=sr, output="sos")
    e_sub = float(np.mean(sosfilt(s_sub, m) ** 2)) + 1e-18
    e_body = float(np.mean(sosfilt(s_body, m) ** 2)) + 1e-18
    return round(float(10.0 * np.log10(e_sub / e_body)), 1)


def _solve_sweet_spot_lufs(y: np.ndarray, sr: int, premaster_lufs: float,
                           ceiling_dbtp: float) -> Optional[float]:
    """Find the loudest 0.5-LUFS target in [-14.0, -7.0] where this exact
    premaster stays clean (total peak GR <= 3.6 dB and PLR >= 8.0 dB) against
    Shimmer's actual leveler + soft peak shaper + true-peak limiter."""
    if not np.isfinite(premaster_lufs) or y.size == 0:
        return None
    pre_tp = meters.true_peak_db(y, sr)
    if not np.isfinite(pre_tp):
        return None
    # Upper cap so PLR = (ceiling - target) stays >= 8.0 dB
    max_plr_lufs = math.floor((float(ceiling_dbtp) - 8.0) * 2.0) / 2.0
    hi_cap = min(-7.0, max(-15.0, max_plr_lufs))
    lo_cap = -15.0

    # Analytical first guess: allow ~3.2 dB peak overshoot above ceiling
    pre_plr = float(pre_tp) - float(premaster_lufs)
    raw_guess = float(ceiling_dbtp) + 3.2 - pre_plr
    cand = float(np.clip(round(raw_guess * 2.0) / 2.0, lo_cap, hi_cap))

    def _eval_gr(tgt_lufs: float) -> float:
        g = loudness.gain_to_target(premaster_lufs, tgt_lufs)
        _, lv, sh, lm = _level(y, sr, ceiling_dbtp, g, offset=0)
        return (abs(float(lv.get("max_gain_reduction_db", 0.0)))
                + abs(float(sh.get("max_gain_reduction_db", 0.0)))
                + abs(float(lm.get("max_gain_reduction_db", 0.0))))

    gr = _eval_gr(cand)
    # If sustained leveler pushed GR over 3.6 dB, step down cleanly (up to 3 steps)
    for _ in range(3):
        if gr <= 3.6 or cand <= lo_cap:
            break
        drop = max(0.5, math.ceil((gr - 3.2) * 2.0) / 2.0)
        cand = max(lo_cap, round((cand - drop) * 2.0) / 2.0)
        gr = _eval_gr(cand)

    # If still very light (< 2.2 dB GR) and headroom remains, try nudging up 0.5 dB
    if gr < 2.2 and cand + 0.5 <= hi_cap:
        up = round((cand + 0.5) * 2.0) / 2.0
        if _eval_gr(up) <= 3.6:
            cand = up
    return round(cand, 1)


def _whole_song_gain(source: Source, sr: int, s: Settings, plan: List[notch.Notch],
                     reference: Optional[Source] = None) -> Tuple[float, float]:
    """(loudness before mastering, gain to the target), for the whole song.
    The gain is the one that lands the finished song on the target, after
    the sustained leveler, shaper, and limiter. Also caches whole-song
    loudness health metrics on the Source for instant UI feedback."""
    target = s.effective_target_lufs()
    ceiling = catalog.output_format(s.format).ceiling_dbtp
    health_key = _gain_key(s, sr, plan, reference) + ("health",)

    def make() -> Tuple[float, float]:
        y = _whole_prelevel(source, sr, s, plan, reference)
        lufs = source._remember(_whole_key(s, sr, plan, "premaster_lufs", reference),
                                lambda: meters.loudness(y, sr))
        sub_db = source._remember(_whole_key(s, sr, plan, "sub_excess_db", reference),
                                  lambda: _sub_excess_db(y, sr))
        rec_lufs = source._remember(
            _whole_key(s, sr, plan, "sweet_spot_lufs", reference) + (round(float(ceiling), 2),),
            lambda: _solve_sweet_spot_lufs(y, sr, lufs, ceiling),
        )
        gain = loudness.gain_to_target(lufs, target)
        leveled = None
        lev_rep = {"max_gain_reduction_db": 0.0}
        sh_rep = {"shaped_ratio": 0.0, "max_gain_reduction_db": 0.0}
        lim_rep = {"max_gain_reduction_db": 0.0}
        if gain != 0.0:
            for _ in range(LOUDNESS_PASSES):
                leveled, lev_rep, sh_rep, lim_rep = _level(y, sr, ceiling, gain, offset=0)
                got_lufs = meters.loudness(leveled, sr)
                miss = target - got_lufs
                if not np.isfinite(miss) or abs(miss) < LOUDNESS_TOL_LU:
                    break
                gain += float(miss)
            else:
                leveled, lev_rep, sh_rep, lim_rep = _level(y, sr, ceiling, gain, offset=0)
        if leveled is None:
            leveled, lev_rep, sh_rep, lim_rep = _level(y, sr, ceiling, gain, offset=0)
        out_lufs = meters.loudness(leveled, sr)
        out_st, loudest_at_s = meters.short_term_max_with_time(leveled, sr)
        out_tp = meters.true_peak_db(leveled, sr)
        health = meters.loudness_health(
            out_lufs, out_st, out_tp,
            leveler_gr_db=lev_rep.get("max_gain_reduction_db", 0.0),
            shaper_gr_db=sh_rep.get("max_gain_reduction_db", 0.0),
            limiter_gr_db=lim_rep.get("max_gain_reduction_db", 0.0),
            loudest_at_s=loudest_at_s,
            sub_excess_db=sub_db,
            recommended_lufs=rec_lufs,
        )
        source._remember(health_key, lambda: health)
        return lufs, float(gain)
    return source._remember(_gain_key(s, sr, plan, reference), make)


def _preserve_gain(source: Source, sr: int, s: Settings, plan: List[notch.Notch]) -> float:
    """The one gain that puts the processed song back at the source's level:
    its RMS, never past a 0.999 peak, within 4x either way (1.1.1's rule,
    worked out from the whole song rather than each preview window). Only
    used with mastering off, so no tone curve and no reference."""
    def make() -> float:
        x = np.asarray(source.at_rate(sr), dtype=np.float64)
        y = np.asarray(_whole_premaster(source, sr, s, plan), dtype=np.float64)
        rin, rout = float(np.sqrt(np.mean(x ** 2))), float(np.sqrt(np.mean(y ** 2)))
        peak = float(np.max(np.abs(y))) if y.size else 0.0
        if rin < 1e-6 or rout < 1e-6 or peak < 1e-6:
            return 1.0
        scale = min(rin / rout, _PRESERVE_PEAK / peak)
        return float(np.clip(scale, 1.0 / _PRESERVE_MAX_SCALE, _PRESERVE_MAX_SCALE))
    return source._remember(_whole_key(s, sr, plan, "preserve_gain"), make)


def known_gain(source: Source, settings: Optional[Settings] = None, *,
               notches: Optional[Sequence[notch.Notch]] = None,
               reference: Optional[Source] = None,
               checked: bool = False) -> Optional[float]:
    """The one gain in dB that mastering adds for these settings (with
    mastering off, Preserve volume's), when a render has already worked it
    out for this song; else None. It never measures: the Signal Chain view
    asks on every settings change. `notches` is the list the render was
    given (None: the scan's, known only once the scan has run).
    `checked`: only the gain checked against the finished song, never the
    first-pass one (None when only that is known)."""
    s = settings if settings is not None else Settings()
    if not s.mastering and not s.preserve_volume:
        return None
    sr = catalog.output_format(s.format).rate_for(source.sr)
    if notches is None and _tones_amount(s) > 0.0:
        notches = source._cache.get(("tones_plan", sr))
        if notches is None:
            return None
    plan = _tones_plan(source, sr, s, notches or [])
    if s.mastering:
        if reference is not None and ("reference_shape",) not in reference._cache:
            return None
        done = source._cache.get(_gain_key(s, sr, plan, reference))
        if done is not None:
            return float(done[1])
        if checked:
            return None
        # Another target or format, not rendered yet: the first-pass gain,
        # before the shaper and limiter are checked (within a few tenths).
        lufs = source._cache.get(_whole_key(s, sr, plan, "premaster_lufs", reference))
        if lufs is None:
            return None
        return float(loudness.gain_to_target(lufs, s.effective_target_lufs()))
    g = source._cache.get(_whole_key(s, sr, plan, "preserve_gain"))
    return None if g is None else float(20.0 * np.log10(g))


def premaster_levels(source: Source, settings: Optional[Settings] = None, *,
                     reference: Optional[Source] = None) -> Dict[str, float]:
    """The song's loudness and true peak just before mastering's gain: after
    the fixes, the tone curve, the EQ, the low-cut and (Standard) the
    compressors, saturation and stereo, at the output rate.
    This is what render() works its gain out from. Album mode picks one gain
    for a whole record from every song's level (master.loudness.album_gains).
    """
    s = settings if settings is not None else Settings()
    sr = catalog.output_format(s.format).rate_for(source.sr)
    plan = _tones_plan(source, sr, s, None)
    y = _whole_prelevel(source, sr, s, plan, reference)
    lufs = meters.loudness(y, sr)
    source._remember(_whole_key(s, sr, plan, "premaster_lufs", reference), lambda: lufs)
    return {"lufs_i": lufs, "true_peak_dbtp": meters.true_peak_db(y, sr)}


def tone_plan(source: Source, settings: Optional[Settings] = None, *,
              family: str = "neutral", notches: Optional[Sequence[notch.Notch]] = None,
              reference: Optional[Source] = None) -> Dict[str, Any]:
    """Suggested EQ for this song (analyze.tone_plan), judged the way
    render() will run: at the output rate, after the fixes (the Fixed tones
    notches) and, with mastering on, after the mastering tone curve, so
    nothing is corrected twice. `notches` is the screen's own list, as for
    render(). Measures only."""
    s = settings if settings is not None else Settings()
    sr = catalog.output_format(s.format).rate_for(source.sr)
    x = source.at_rate(sr)
    plan = _tones_plan(source, sr, s, notches)
    cplan = _comb_plan(source, sr, s, notch_plan=plan)
    tools = _tools(source, sr, s)
    curve = None
    if s.mastering:
        curve = _tone_curve(source, sr, s, reference) or [0.0] * len(tone.REF_DB)
    no_boost = []
    if float(s.fixes.get("shimmer", 0.0)) > 0.0 or float(s.fixes.get("harshness", 0.0)) > 0.0:
        no_boost.append("presence")
    if float(s.fixes.get("sheen", 0.0)) > 0.0 or float(s.fixes.get("sibilance", 0.0)) > 0.0:
        no_boost.append("air")
    out = _planner.plan_tone(
        x, sr, family=family,
        cutoff_hz=estimate_cutoff_hz(x, sr).get("cutoff_hz"),
        tone_curve_db=curve,
        notches=[{"hz": n.hz} for n in plan],
        cleaner=(lambda ex: _fix(ex, sr, plan, tools, comb_plan=cplan)) if (plan or cplan or tools) else None,
        no_boost_regions=no_boost)
    out["mastering_on"] = s.mastering
    return out


# A reference this many times more (or less) percussive than the song gets a
# warning. The sources say to warn when the drums differ "a lot" and give
# no number (MASTERING-SOURCES.md §4): a first guess, to judge on the bench.
PERC_RATIO_WARN = 1.5


def reference_view(source: Source, reference: Source,
                   settings: Optional[Settings] = None) -> Dict[str, Any]:
    """What matching `reference` will do to this song, for the screen:

    song_db, reference_db  both tone shapes, level-matched (1/3-octave bands)
    curve_db               the EQ the match applies: the same call render()
                           makes, at these settings' Amount and Tilt
    matched_up_to_hz       above this the reference has nothing to match
                           (its top-end cutoff), or None
    percussive             each song's share of hits, and "more" / "less"
                           when the reference differs a lot, else None

    Measures only."""
    s = settings if settings is not None else Settings()
    sr = catalog.output_format(s.format).rate_for(source.sr)
    x = source.at_rate(sr)
    ref_shape, ref_cut = _reference(reference)
    cut = estimate_cutoff_hz(x, sr).get("cutoff_hz")
    curve = tone.guard_tone_curve(
        tone.match_curve(x, sr, ref_shape, amount=s.match_amount, tilt=s.tilt,
                         cutoff_hz=cut, ref_cutoff_hz=ref_cut),
        s.fixes,
    )
    song_p = source._remember(("percussive",), lambda: percussive_share(source.audio, source.sr))
    ref_p = reference._remember(("percussive",), lambda: percussive_share(reference.audio, reference.sr))
    ratio = ref_p / max(song_p, 1e-6)
    differs = ("more" if ratio >= PERC_RATIO_WARN
               else "less" if ratio <= 1.0 / PERC_RATIO_WARN else None)
    ref_lufs = reference._remember(
        ("reference_lufs",),
        lambda: (meters.loudness(reference.audio, reference.sr),
                 meters.short_term_max_lufs(reference.audio, reference.sr)),
    )
    return {
        "freqs_hz": [float(f) for f in REF_FREQS],
        "song_db": [round(float(v), 2) for v in tone.reference_shape(x, sr)],
        "reference_db": [round(float(v), 2) for v in ref_shape],
        "curve_db": [round(float(v), 2) for v in curve],
        "match_amount": s.match_amount,
        "tilt": s.tilt,
        "limit_db": tone.MATCH_LIMIT_DB,
        "song_cutoff_hz": cut,
        "reference_cutoff_hz": ref_cut,
        "matched_up_to_hz": 0.9 * float(ref_cut) if ref_cut else None,
        "percussive": {"song": round(song_p, 3), "reference": round(ref_p, 3), "differs": differs},
        "reference_lufs": round(float(ref_lufs[0]), 1) if np.isfinite(ref_lufs[0]) else None,
        "reference_short_term_max_lufs": round(float(ref_lufs[1]), 1) if np.isfinite(ref_lufs[1]) else None,
    }


def render(source: Source, settings: Optional[Settings] = None,
           window: Optional[Tuple[float, float]] = None, *,
           progress: Optional[Progress] = None, with_removed: bool = False,
           notches: Optional[Sequence[notch.Notch]] = None,
           reference: Optional[Source] = None,
           gain_db: Optional[float] = None) -> Rendered:
    """Render the song, or the span `window` = (start_s, end_s) of it.

    A window covers samples round(start_s * sr) up to round(end_s * sr) at
    the output rate, and matches the same span of a full render.

    progress      reports each stage and stops the run if it is cancelled
    with_removed  also return what the fixes took out (Rendered.removed)
    notches       the Fixed tones notches to use instead of scanning
    reference     a reference track: with mastering on, the tone curve moves
                  toward it by Settings.match_amount instead of toward
                  1.1.1's target
    gain_db       album mode: one gain for the whole record (see
                  premaster_levels), in place of this song's own gain to
                  its loudness target. The shaper and limiter still act per
                  song, at the format's ceiling.
    """
    s = settings if settings is not None else Settings()
    fmt = catalog.output_format(s.format)
    sr = fmt.rate_for(source.sr)
    if sr != source.sr:
        _frac(progress, 0.10)
        _stage(progress, "rate", "Sample rate", f"{source.sr} Hz to {sr} Hz")
    x = source.at_rate(sr)
    n = x.shape[0]
    if window is None:
        start, end = 0, n
    else:
        start = min(n, max(0, int(round(float(window[0]) * sr))))
        end = min(n, max(start, int(round(float(window[1]) * sr))))
    a = max(0, start - int(round(LEAD_IN_S * sr)))
    b = min(n, end + int(round(TAIL_S * sr)))
    seg = x[a:b]

    report: Dict[str, Any] = {
        "sr": sr, "format": fmt.key,
        "window": None if window is None else [start / sr, end / sr],
        "fixes": {},
        "mastering": {"enabled": s.mastering},
    }

    # 2. Fixes.
    has_fix_work = bool(_tones_amount(s) > 0.0 or s.comb_clean
                        or any(float(v) > 0.0 for v in s.fixes.values()))
    if has_fix_work:
        _frac(progress, 0.14)
        _stage(progress, "fixes", "Scanning for AI artifacts",
               "checking vocoder comb & fixed tones")
    plan = _tones_plan(source, sr, s, notches)
    cplan = _comb_plan(source, sr, s, notch_plan=plan)
    if cplan and cplan.analysis is not None:
        _frac(progress, 0.28)
        sp = cplan.analysis.spacing_hz
        sp_txt = f"{sp:g} Hz · " if sp else ""
        _stage(progress, "fixes", "AI Fingerprint Shield",
               f"{sp_txt}{cplan.teeth_mid} hidden tones found — preparing fixes")
    tools = _tools(source, sr, s, progress)
    if plan or cplan or tools:
        _frac(progress, 0.48)
        names = (
            (["Fixed tones"] if plan else [])
            + (["AI Fingerprint Shield"] if cplan else [])
            + [catalog.card(c).label for c, _, _, _ in tools]
        )
        details = []
        if plan:
            details.append(f"{len(plan)} notch{'es' if len(plan) != 1 else ''}")
        if cplan and cplan.analysis is not None:
            sp = cplan.analysis.spacing_hz
            sp_txt = f"{sp:g} Hz · " if sp else ""
            details.append(f"{sp_txt}{cplan.teeth_mid} comb peaks")
        for c, _, _, amt in tools:
            details.append(f"{catalog.card(c).label} {int(round(amt * 100))}%")
        _stage(progress, "fixes", ", ".join(names), " · ".join(details))
    if window is None and a == 0 and b == n:
        fixed = _whole_fixed(source, sr, s, plan, tools=tools)
    else:
        fixed = _fix(seg, sr, plan, tools, offset=a, comb_plan=cplan)
    if plan:
        report["fixes"]["tones"] = {
            "enabled": True, "notches": len(plan),
            "lines": [{"hz": round(p.hz, 1), "depth_db": round(p.depth_db, 1), "kind": p.kind}
                      for p in plan],
            "deepest_db": round(max(p.depth_db for p in plan), 1),
        }
    if cplan:
        comb_rep = comb_repair.summary(cplan, 1.0)
        if window is None:
            _frac(progress, 0.62)
            _stage(progress, "fixes", "Verifying AI cleanup",
                   "confirming vocoder peaks cleared")
            after_comb = analyze_comb(fixed[start - a:end - a], sr)
            comb_rep["after_score"] = round(float(after_comb.score), 1)
            comb_rep["after_verdict"] = after_comb.verdict
            comb_rep["after_detected"] = bool(after_comb.detected)
        report["fixes"]["comb"] = comb_rep
    for card, mod, p, amount in tools:
        report["fixes"][card] = {"enabled": True, "amount": amount, **mod.summary(p, amount)}
    for key in s.fixes:
        if key == "tones" or key in BUILT_CARDS:
            continue
        if catalog.card(key).tool in _MASTERING_TOOLS:
            # Lack of air and Loudness are the tone and loudness targets.
            report["fixes"][key] = "with mastering" if s.mastering else "needs mastering"
        else:
            report["fixes"][key] = "not built yet"

    # 2b. The mastering tone curve.
    curve = _tone_curve(source, sr, s, reference)
    matched = s.mastering and reference is not None
    mode = tone_mode(s, reference)
    if s.mastering:
        report["mastering"]["tone_target"] = {"reference": "reference", "builtin": "shimmer",
                                              "standard": "standard"}[mode]
        report["mastering"]["style"] = "reference" if matched else s.master_style
        if matched:
            report["mastering"]["match_amount"] = s.match_amount
            report["mastering"]["reference_dynamics"] = bool(s.reference_dynamics)
    if curve:
        _frac(progress, 0.68)
        tone_detail = (
            f"matching reference · {s.match_amount:.0%}, {s.tilt} tilt" if matched
            else f"{_style_label(s.master_style)} · {s.intensity} tone match, {s.tilt} tilt"
        )
        _stage(progress, "tone", "Tone shaping", tone_detail)
        report["mastering"]["tone_curve_db"] = [round(v, 2) for v in curve]
    toned = _toned(fixed, sr, curve, _cutoff(source, sr) if curve else None, s.fixes,
                   ai_shield_active=bool(cplan and cplan.enabled))

    # 3. The user EQ, and the mastering low-cut.
    eq_designs = user_eq.designs(s.eq_bands, sr) if s.eq_enabled else []
    if eq_designs:
        _frac(progress, 0.74)
        n_eq = len(eq_designs)
        _stage(progress, "eq", "Parametric EQ",
               f"{n_eq} active band{'s' if n_eq != 1 else ''}")
    y = _premaster(toned, sr, s)

    # 4. Level. The whole-song gain comes first: working it out also works
    # out Standard's plan (3b), which is then kept.
    if s.mastering:
        eff_target = s.effective_target_lufs()
        if gain_db is None:
            _frac(progress, 0.76)
            _stage(progress, "master", "Measuring loudness",
                   f"matching {eff_target:g} LUFS & peak headroom")
            before, gain = _whole_song_gain(source, sr, s, plan, reference)
            aim = f"{eff_target:g} LUFS"
        else:
            before, gain = None, float(gain_db)
            aim = f"the album's gain, {gain:+.1f} dB"
        # 3b. Standard: compressors, saturation, stereo.
        if _standard_on(s, reference):
            sp = _standard_plan(source, sr, s, plan, reference)
            _frac(progress, 0.80)
            m_title, m_detail = _standard_stage_copy(sp, matched)
            _stage(progress, "master", m_title, m_detail)
            y = standard.apply(y, sr, sp, offset=a)
            report["mastering"]["standard"] = dict(sp.summary)
        _frac(progress, 0.86)
        _stage(progress, "master", "Loudness and peaks",
               f"{aim}, {fmt.ceiling_dbtp:g} dBTP ceiling")
        y, leveler, shaper, lim = _level(y, sr, fmt.ceiling_dbtp, gain, offset=a)
        health = source._cache.get(_gain_key(s, sr, plan, reference) + ("health",))
        report["mastering"].update({
            "target_lufs": eff_target,
            "custom_lufs": s.custom_lufs,
            "loudness_before_lufs": before,
            "gain_db": gain,
            "album_gain": gain_db is not None,
            "ceiling_dbtp": fmt.ceiling_dbtp,
            "shaped_ratio": shaper["shaped_ratio"],
            "leveler_gain_reduction_db": leveler["max_gain_reduction_db"],
            "shaper_gain_reduction_db": shaper["max_gain_reduction_db"],
            "limiter_gain_reduction_db": lim["max_gain_reduction_db"],
            "health": health,
        })
    elif s.preserve_volume and y is not seg:
        g = _preserve_gain(source, sr, s, plan)
        y = np.asarray(y, dtype=np.float64) * g
        report["mastering"]["preserve_volume_gain_db"] = float(20.0 * np.log10(g))

    out = np.asarray(y[start - a:end - a], dtype=np.float32)
    removed = None
    if with_removed:
        removed = (np.asarray(seg[start - a:end - a], dtype=np.float64)
                   - np.asarray(fixed[start - a:end - a], dtype=np.float64)).astype(np.float32)
    return Rendered(out, sr, report, s, source.path, removed)
