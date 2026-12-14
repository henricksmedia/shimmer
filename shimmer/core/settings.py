"""One settings object for every tab, and migrate() for old saved settings.

The old app carried a preset name, a strength, fifteen sliders and a
mastering block, each read differently by six code paths. Now one Settings
value says everything render() needs, and old saved settings map onto it
(docs/ARCHITECTURE.md §19.3).
"""
from __future__ import annotations

import dataclasses
from dataclasses import dataclass, field
from typing import Any, Dict, Mapping, Optional, Tuple

from . import catalog


@dataclass(frozen=True)
class EqBand:
    """One user EQ band, in the screens' terms."""
    type: str = "bell"          # catalog.EQ_TYPES
    freq_hz: float = 1000.0
    gain_db: float = 0.0
    q: float = 1.0
    enabled: bool = True


def _clamp(v: float, lo: float, hi: float) -> float:
    return float(min(hi, max(lo, v)))


def _band(raw: Any) -> Optional[EqBand]:
    if isinstance(raw, EqBand):
        raw = dataclasses.asdict(raw)
    if not isinstance(raw, Mapping):
        return None
    lim = catalog.EQ_LIMITS
    kind = str(raw.get("type", "bell")).lower()
    if kind not in catalog.EQ_TYPES:
        return None
    try:
        return EqBand(
            type=kind,
            freq_hz=_clamp(float(raw.get("freq_hz", 1000.0)), lim["freq_min_hz"], lim["freq_max_hz"]),
            gain_db=_clamp(float(raw.get("gain_db", 0.0)), -lim["gain_limit_db"], lim["gain_limit_db"]),
            q=_clamp(float(raw.get("q", 1.0)), lim["q_min"], lim["q_max"]),
            enabled=bool(raw.get("enabled", True)),
        )
    except (TypeError, ValueError):
        return None


@dataclass
class Settings:
    """Everything render() needs.

    fixes            {card key: amount 0-1}: the cards that are on
    auto             also turn on the fixes Analyze finds (Fixed tones today)
    mastering        loudness, tone and limiter on
    loudness_target  a catalog.LOUDNESS_TARGETS key
    format           a catalog.FORMATS key
    eq_enabled       the user EQ on
    eq_bands         the user EQ's bands, in order
    trim_silence     cut silence from the start and end
    preserve_volume  with mastering off, put the result back at the song's
                     own level
    intensity        mastering tone: how much of the corrective move to make
                     (catalog.TONE_INTENSITIES)
    tilt             mastering tone: warm to bright (catalog.TONE_TILTS)
    tone_target      how mastering shapes the song (catalog.TONE_TARGETS):
                     "standard" (the default) runs the chain online mastering
                     services run; "builtin" moves the tone toward 1.1.1's
                     target; "reference" toward the reference track render()
                     is given (without one, the default is used)
    match_amount     mastering tone with a reference track: how much of the
                     difference to take, 0-1 (catalog.MATCH_AMOUNT); used in
                     place of intensity when render() is given a reference
    fix_modes        {card key: mode}: how a card's fix works, for a card with
                     more than one way (catalog.Card.modes); a card left out
                     uses its first mode
    comb_clean       auto-clean periodic neural-vocoder spectral combs in
                     Stage 2 (Fixes, before mastering); auto-bypasses bit-exact
                     whenever no statistically verified comb is found
    """
    fixes: Dict[str, float] = field(default_factory=dict)
    auto: bool = True
    comb_clean: bool = True
    mastering: bool = True
    loudness_target: str = catalog.DEFAULT_LOUDNESS
    custom_lufs: Optional[float] = None
    format: str = catalog.DEFAULT_FORMAT
    eq_enabled: bool = False
    eq_bands: Tuple[EqBand, ...] = ()
    trim_silence: bool = False
    preserve_volume: bool = True
    intensity: str = "med"
    tilt: str = "neutral"
    match_amount: float = catalog.MATCH_AMOUNT
    tone_target: str = catalog.DEFAULT_TONE_TARGET
    master_style: str = catalog.DEFAULT_MASTER_STYLE
    reference_dynamics: bool = False
    fix_modes: Dict[str, str] = field(default_factory=dict)

    def __post_init__(self) -> None:
        # Unknown cards are dropped and amounts kept to 0-1, so a bad value
        # from a screen or an old file can never reach the engine.
        self.fixes = {k: _clamp(float(v), 0.0, 1.0)
                      for k, v in dict(self.fixes or {}).items() if k in catalog.CARD_KEYS}
        if self.loudness_target not in {t.key for t in catalog.LOUDNESS_TARGETS}:
            self.loudness_target = catalog.DEFAULT_LOUDNESS
        if self.custom_lufs is not None:
            try:
                v = float(self.custom_lufs)
                lim = catalog.LOUDNESS_LIMITS
                self.custom_lufs = round(_clamp(v, lim["min_lufs"], lim["max_lufs"]), 1)
            except (TypeError, ValueError):
                self.custom_lufs = None
        try:
            self.format = catalog.output_format(self.format).key
        except KeyError:
            self.format = catalog.DEFAULT_FORMAT
        bands = [b for b in (_band(r) for r in (self.eq_bands or ())) if b is not None]
        self.eq_bands = tuple(bands[:int(catalog.EQ_LIMITS["max_bands"])])
        self.auto, self.mastering = bool(self.auto), bool(self.mastering)
        self.comb_clean = bool(self.comb_clean)
        self.eq_enabled, self.trim_silence = bool(self.eq_enabled), bool(self.trim_silence)
        self.preserve_volume = bool(self.preserve_volume)
        self.reference_dynamics = bool(self.reference_dynamics)
        self.intensity = str(self.intensity or "").lower()
        if self.intensity not in catalog.TONE_INTENSITIES:
            self.intensity = "med"
        self.tilt = str(self.tilt or "").lower()
        if self.tilt not in catalog.TONE_TILTS:
            self.tilt = "neutral"
        self.tone_target = str(self.tone_target or "").lower()
        if self.tone_target not in catalog.TONE_TARGETS:
            self.tone_target = catalog.DEFAULT_TONE_TARGET
        self.master_style = str(self.master_style or "").strip().lower()
        if self.master_style not in catalog.MASTER_STYLE_KEYS:
            self.master_style = catalog.DEFAULT_MASTER_STYLE
        # Keep tone_target and master_style consistent when only one is given.
        if self.master_style == "transparent" and self.tone_target == "standard":
            self.tone_target = "builtin"
        elif self.master_style == "reference" and self.tone_target == "standard":
            self.tone_target = "reference"
        elif self.master_style == "standard" and self.tone_target == "builtin":
            self.master_style = "transparent"
        elif self.master_style == "standard" and self.tone_target == "reference":
            self.master_style = "reference"
        try:
            self.match_amount = _clamp(float(self.match_amount), 0.0, 1.0)
        except (TypeError, ValueError):
            self.match_amount = catalog.MATCH_AMOUNT
        # Only a card's own modes, and only when it is not the default.
        modes = {}
        for k, v in dict(self.fix_modes or {}).items():
            if k in catalog.CARD_KEYS and catalog.card(k).modes:
                m = catalog.card_mode(k, str(v))
                if m != catalog.card_mode(k):
                    modes[k] = m
        self.fix_modes = modes

    @classmethod
    def bypass(cls) -> "Settings":
        """Nothing on: render() returns the input unchanged."""
        return cls(fixes={}, auto=False, comb_clean=False, mastering=False, eq_enabled=False,
                   eq_bands=(), trim_silence=False)

    def replace(self, **changes: Any) -> "Settings":
        return dataclasses.replace(self, **changes)

    def effective_target_lufs(self) -> float:
        """The LUFS target mastering aims for: custom_lufs if set, else the preset card's."""
        if self.custom_lufs is not None:
            return float(self.custom_lufs)
        return float(catalog.loudness_target(self.loudness_target).lufs)

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "fixes": dict(self.fixes),
            "auto": self.auto,
            "comb_clean": self.comb_clean,
            "mastering": self.mastering,
            "loudness_target": self.loudness_target,
            "format": self.format,
            "eq": {"enabled": self.eq_enabled,
                   "bands": [dataclasses.asdict(b) for b in self.eq_bands]},
            "trim_silence": self.trim_silence,
            "preserve_volume": self.preserve_volume,
            "intensity": self.intensity,
            "tilt": self.tilt,
            "match_amount": self.match_amount,
            "tone_target": self.tone_target,
            "master_style": self.master_style,
            "reference_dynamics": self.reference_dynamics,
            "fix_modes": dict(self.fix_modes),
        }
        if self.custom_lufs is not None:
            out["custom_lufs"] = self.custom_lufs
        return out

    @classmethod
    def from_dict(cls, d: Optional[Mapping[str, Any]]) -> "Settings":
        d = d or {}
        eq = d.get("eq") if isinstance(d.get("eq"), Mapping) else {}
        default = cls()
        return cls(
            fixes=d.get("fixes") if isinstance(d.get("fixes"), Mapping) else {},
            auto=d.get("auto", default.auto),
            comb_clean=d.get("comb_clean", default.comb_clean),
            mastering=d.get("mastering", default.mastering),
            loudness_target=d.get("loudness_target", default.loudness_target),
            custom_lufs=d.get("custom_lufs"),
            format=d.get("format", default.format),
            eq_enabled=eq.get("enabled", False),
            eq_bands=tuple(eq.get("bands") or ()),
            trim_silence=d.get("trim_silence", False),
            preserve_volume=d.get("preserve_volume", True),
            intensity=d.get("intensity", "med"),
            tilt=d.get("tilt", "neutral"),
            match_amount=d.get("match_amount", catalog.MATCH_AMOUNT),
            tone_target=d.get("tone_target", catalog.DEFAULT_TONE_TARGET),
            master_style=d.get("master_style", catalog.DEFAULT_MASTER_STYLE),
            reference_dynamics=d.get("reference_dynamics", False),
            fix_modes=d.get("fix_modes") if isinstance(d.get("fix_modes"), Mapping) else {},
        )


# ── Old saved settings ──────────────────────────────────────────────────

# Every 1.x preset and version-named alias, and the card it becomes
# (ARCHITECTURE §19.3). Written out here, not read from shimmer/presets.py,
# so the old module can be deleted.
LEGACY_PRESETS: Dict[str, Optional[str]] = {
    "generic": None,
    "cymbal_sheen": "tones", "laser_whistle": "tones", "air_brittle": "tones",
    "checkerboard_grid": "tones",
    "suno_hash": "sheen", "broadband_fizz": "sheen", "presence_haze": "shimmer",
    "echo_sheen": "sheen", "cymbal_chatter": "sheen", "phantom_cymbal": "sheen",
    "vocal_glaze_plus": "sheen", "deep_scrub": "sheen",
    "sibilance_rattle": "sibilance", "vocal_glaze": "sibilance",
    "harsh_veil": "harshness",
    "muddy_boxy": "mud",
    "dark_mix_rescue": "air",
    "reverb_flutter": "phasiness",
}
LEGACY_ALIASES: Dict[str, str] = {
    "suno_v3": "laser_whistle", "suno_v3.5": "laser_whistle", "suno_v4": "cymbal_chatter",
    "suno_v4.5": "broadband_fizz", "suno_v5": "checkerboard_grid", "suno_v5_pro": "air_brittle",
    "suno_v5.5": "reverb_flutter", "suno_cymbal": "cymbal_sheen",
}


def card_for_preset(name: Any) -> Optional[str]:
    """The card an old preset becomes, or None (Generic, or unknown)."""
    key = str(name or "").strip().lower()
    key = LEGACY_ALIASES.get(key, key)
    return LEGACY_PRESETS.get(key)


def migrate(old: Optional[Mapping[str, Any]]) -> Settings:
    """Settings from anything saved by 1.x (settings.json, a Remix project's
    cleanup block, a route's old fields), or by this version.

    - The old preset turns on its card at that card's default amount. Old
      preset strength does not carry over: those presets applied their
      filters at twice their setting, so the old numbers mean nothing now.
    - The loudness choice, format, EQ, silence trim and preserve volume
      carry over as saved.
    """
    old = old if isinstance(old, Mapping) else {}
    if "fixes" in old or "loudness_target" in old:
        return Settings.from_dict(old)
    cleaning = old.get("cleaning") if isinstance(old.get("cleaning"), Mapping) else {}
    preset = old.get("preset", cleaning.get("preset"))
    card = card_for_preset(preset)
    master = old.get("mastering") if isinstance(old.get("mastering"), Mapping) else {}
    eq = old.get("eq") if isinstance(old.get("eq"), Mapping) else {}
    return Settings(
        fixes={card: catalog.card(card).default_amount} if card else {},
        auto=True,
        mastering=master.get("enabled", True),
        loudness_target=master.get("target", catalog.DEFAULT_LOUDNESS),
        format=old.get("output_format", catalog.DEFAULT_FORMAT),
        eq_enabled=eq.get("enabled", False),
        eq_bands=tuple(eq.get("bands") or ()),
        trim_silence=old.get("trim_silence", False),
        preserve_volume=old.get("preserve_volume", True),
        intensity=master.get("intensity", "med"),
        tilt=master.get("tilt", "neutral"),
        tone_target=master.get("tone_target", catalog.DEFAULT_TONE_TARGET),
        master_style=master.get("style", master.get("master_style", catalog.DEFAULT_MASTER_STYLE)),
        reference_dynamics=bool(master.get("reference_dynamics", False)),
    )
