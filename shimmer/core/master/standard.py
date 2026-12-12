"""Standard mastering: the chain online mastering services run.

DistroKid's Mixea, LANDR, eMastered, Soundboost and the "assistant" in
mastering software all run much the same chain after a gentle tone EQ:

  1. Multiband compressor. Three bands, split by Linkwitz-Riley crossovers
     at 120 Hz and 4 kHz. Each band is turned down a little while it is
     louder than usual for this song, then given back its usual level, so
     the tone stays put and only the loud moments are held in.
  2. Glue compressor. One gentle compressor on the whole mix (2:1, slow
     attack, medium release), about 1-2 dB on the loud parts. It listens
     through a 100 Hz high-pass, so the kick and bass do not pump the mix.
  3. Saturation. A soft tape-style curve, mixed in at 30 %, run at 2x so it
     folds no off-key tones back into the audible range. It runs on the mid
     band (120 Hz-4 kHz) only; the low band keeps its punch and the highs
     above 4 kHz stay clean of harmonic fizz.
  4. Stereo. Mono bass below 120 Hz, so the low end is solid on any
     system. A narrow mix is widened a little in the body range
     (120 Hz-4 kHz, at most +1.5 dB of side) while leaving treble above
     4 kHz untouched so high-frequency sheen is never lifted; a wide mix
     is left alone.

Then render() runs the usual loudness gain, peak shaper and true-peak
limiter (master.limiter).

Every level here is set from this song, not from fixed dB: the compressors'
thresholds sit at the song's own loud level in each band, and the
saturation's drive at its own average level. So the chain does the same
amount of work on a quiet mix and a loud one.

Whole song, then windows. plan() reads the whole song once and works out
every gain the compressors will apply, at a 64-sample step. apply() then
uses those gains for any window, so a preview window gets exactly the
gains the export does.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Dict, Optional, Tuple

import numpy as np
from scipy.signal import butter, firwin, oaconvolve, sosfilt

from ..audio import filters

# ── Settings, stated once ───────────────────────────────────────────────

XOVER_LOW_HZ = 120.0           # low band | mid band
XOVER_HIGH_HZ = 4000.0         # mid band | high band
MONO_BASS_HZ = 120.0           # below this the side channel is removed

_STEP = 64                     # gains are worked out every this many samples
_LEVEL_S = 0.010               # the level detector averages over 10 ms
_ACTIVE_RANGE_DB = 40.0        # steps quieter than the loudest by this are silence
# Cap per-stage mastering gain reduction at 3 dB so big bass drops or verse-to-
# chorus jumps stay tightened transparently instead of audibly dipping and swelling.
_MAX_GR_DB = 3.0


@dataclass(frozen=True)
class Comp:
    """One compressor's settings. The threshold is not here: it is set from
    the song, `under_db` under the level the song stays below `pct` % of
    the time."""
    ratio: float
    attack_s: float
    release_s: float
    knee_db: float = 6.0
    pct: float = 90.0
    under_db: float = 2.0


# Low band holds the kick and bass together, mid band is gentle (vocals
# keep their life), high band tames hi-hats and sizzle quickly.
BAND_COMPS: Tuple[Comp, ...] = (
    Comp(ratio=1.8, attack_s=0.030, release_s=0.160, under_db=1.5),
    Comp(ratio=1.5, attack_s=0.015, release_s=0.140),
    Comp(ratio=2.0, attack_s=0.005, release_s=0.100, under_db=3.0),
)
GLUE = Comp(ratio=1.8, attack_s=0.030, release_s=0.200, pct=95.0, under_db=2.0)
# The glue compressor listens through a 150 Hz high-pass, so sub-bass, 808s,
# and punchy 80-130 Hz kicks do not pump or duck the whole mix. It changes
# only what the compressor hears, not the sound it turns down.
GLUE_DETECT_HP_HZ = 150.0

# Saturation: tanh at this many times the song's RMS level, mixed in. It
# runs on the mid band (XOVER_LOW_HZ to XOVER_HIGH_HZ) only: the low band
# keeps its weight (MASTERING-SOURCES.md, topic 10) and the high band stays
# clean of odd-harmonic treble fizz.
SAT_HEADROOM = 4.0             # the curve bends at about RMS + 12 dB
SAT_MIX = 0.3
_SAT_OVERSAMPLE = 2
# Run in 32-bit: twice as fast, and the change it makes is exact to about
# -150 dB, far under anything audible.
_SAT_FIR = firwin(_SAT_OVERSAMPLE * 64 + 1, 0.9 / _SAT_OVERSAMPLE,
                  window=("kaiser", 10.0)).astype(np.float32)

# Width: a mix whose side is quieter than this, against its mid (above the
# mono-bass point), is narrow and gets some side back, half the gap and at
# most WIDTH_MAX_DB. Released stereo masters sit around -9 to -14 dB.
WIDTH_NARROW_DB = -14.0
WIDTH_MAX_DB = 1.5
MIN_STEREO_CORR = 0.40


@dataclass(frozen=True)
class StyleProfile:
    """Character recipe for the Standard mastering chain.

    The default profile ("standard") matches the module's original constants
    bit-for-bit. Other styles vary compression dynamics, oversampled tape
    drive, stereo widening (guarded by min_corr), and optional Mid-only EQ
    (so vocal presence never boosts stereo cymbal shimmer).
    """
    key: str
    band_comps: Tuple[Comp, ...] = BAND_COMPS
    glue: Comp = GLUE
    sat_mix: float = SAT_MIX
    sat_headroom: float = SAT_HEADROOM
    mono_bass_hz: float = MONO_BASS_HZ
    width_boost_db: float = 0.0
    width_max_db: float = WIDTH_MAX_DB
    min_corr: float = MIN_STEREO_CORR
    mid_eq: Tuple[Tuple[float, float, float], ...] = ()   # (freq_hz, gain_db, q)


PROFILES: Dict[str, StyleProfile] = {
    "standard": StyleProfile(key="standard"),
    "warm_analog": StyleProfile(
        key="warm_analog",
        band_comps=(
            Comp(ratio=1.8, attack_s=0.030, release_s=0.180, under_db=1.5),
            Comp(ratio=1.5, attack_s=0.020, release_s=0.160),
            Comp(ratio=1.6, attack_s=0.008, release_s=0.130, under_db=2.5),
        ),
        glue=Comp(ratio=2.0, attack_s=0.030, release_s=0.240, pct=95.0, under_db=2.5),
        sat_mix=0.55,
        sat_headroom=3.2,
        width_max_db=0.5,
    ),
    "crisp_punch": StyleProfile(
        key="crisp_punch",
        band_comps=(
            Comp(ratio=2.0, attack_s=0.045, release_s=0.150, under_db=1.5),
            Comp(ratio=1.6, attack_s=0.025, release_s=0.140),
            Comp(ratio=2.1, attack_s=0.004, release_s=0.090, under_db=3.0),
        ),
        glue=Comp(ratio=1.8, attack_s=0.040, release_s=0.190, pct=95.0, under_db=2.0),
        sat_mix=0.18,
        sat_headroom=4.5,
        mono_bass_hz=130.0,
        width_boost_db=0.75,
        width_max_db=1.5,
    ),
    "vocal_clarity": StyleProfile(
        key="vocal_clarity",
        band_comps=(
            Comp(ratio=1.8, attack_s=0.030, release_s=0.160, under_db=1.5),
            Comp(ratio=1.3, attack_s=0.020, release_s=0.150),
            Comp(ratio=2.0, attack_s=0.005, release_s=0.100, under_db=3.0),
        ),
        glue=GLUE,
        sat_mix=0.25,
        sat_headroom=4.0,
        width_max_db=1.0,
        mid_eq=((300.0, -0.8, 1.2), (3000.0, 1.2, 1.1)),
    ),
    "wide_cinematic": StyleProfile(
        key="wide_cinematic",
        band_comps=(
            Comp(ratio=1.5, attack_s=0.035, release_s=0.180, under_db=1.5),
            Comp(ratio=1.3, attack_s=0.025, release_s=0.160),
            Comp(ratio=1.6, attack_s=0.008, release_s=0.140, under_db=2.5),
        ),
        glue=Comp(ratio=1.5, attack_s=0.040, release_s=0.220, pct=95.0, under_db=1.5),
        sat_mix=0.25,
        sat_headroom=4.2,
        mono_bass_hz=140.0,
        width_boost_db=1.8,
        width_max_db=2.2,
        min_corr=0.40,
    ),
}


def profile_for(style: Optional[str]) -> StyleProfile:
    k = str(style or "standard").strip().lower()
    return PROFILES.get(k, PROFILES["standard"])


@dataclass
class Plan:
    """What apply() needs, worked out once from the whole song."""
    sr: int
    n: int                                   # the song's length in samples
    band_gain_db: Tuple[np.ndarray, ...]     # per band, one value per _STEP
    glue_gain_db: np.ndarray
    sat_scale: float                         # the saturation's bend point, linear
    side_gain_db: float                      # width above mono_bass_hz
    summary: Dict[str, Any] = field(default_factory=dict)
    sat_mix: float = SAT_MIX
    mono_bass_hz: float = MONO_BASS_HZ
    width_hi_hz: float = XOVER_HIGH_HZ
    mid_eq: Tuple[Tuple[float, float, float], ...] = ()
    style: str = "standard"


# ── Filters ─────────────────────────────────────────────────────────────

def _lr4(kind: str, hz: float, sr: int) -> np.ndarray:
    """A 4th-order Linkwitz-Riley low or high pass: two 2nd-order
    Butterworths in a row. Its low and high halves add back to an all-pass:
    flat in level, so a band split that changes nothing changes no tone."""
    sos = butter(2, hz, btype=kind, fs=sr, output="sos")
    return np.vstack([sos, sos])


def _filt(sos: np.ndarray, x: np.ndarray) -> np.ndarray:
    return sosfilt(sos, x, axis=0)


def split_bands(x: np.ndarray, sr: int) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Low, mid and high bands. They add up to the input passed through
    two all-passes: the same level at every frequency. The low band goes
    through the upper crossover's all-pass too, so all three line up."""
    lo1, hi1 = _lr4("lowpass", XOVER_LOW_HZ, sr), _lr4("highpass", XOVER_LOW_HZ, sr)
    lo2, hi2 = _lr4("lowpass", XOVER_HIGH_HZ, sr), _lr4("highpass", XOVER_HIGH_HZ, sr)
    low = _filt(lo1, x)
    low = _filt(lo2, low) + _filt(hi2, low)          # all-pass at the upper crossover
    rest = _filt(hi1, x)
    return low, _filt(lo2, rest), _filt(hi2, rest)


# ── Compressor ──────────────────────────────────────────────────────────

def _levels_db(x: np.ndarray, sr: int) -> np.ndarray:
    """The level of x every _STEP samples, both channels linked: the mean
    power over the last _LEVEL_S, in dB."""
    p = np.mean(np.asarray(x, dtype=np.float64) ** 2, axis=1)
    n_steps = int(np.ceil(p.size / _STEP))
    pad = np.zeros(n_steps * _STEP)
    pad[:p.size] = p
    blocks = pad.reshape(n_steps, _STEP).mean(axis=1)
    k = max(1, int(round(_LEVEL_S * sr / _STEP)))
    c = np.cumsum(np.concatenate([np.zeros(k), blocks]))
    avg = (c[k:] - c[:-k]) / k
    return 10.0 * np.log10(np.maximum(avg, 1e-12))


def _threshold_db(levels: np.ndarray, comp: Comp) -> Optional[float]:
    """Where this compressor starts: under the level the loudest part of the
    song reaches. None for a silent signal."""
    top = float(np.max(levels)) if levels.size else -120.0
    if top <= -100.0:
        return None
    active = levels[levels > top - _ACTIVE_RANGE_DB]
    return float(np.percentile(active, comp.pct)) - comp.under_db


def _static_gr_db(levels: np.ndarray, thr: float, comp: Comp) -> np.ndarray:
    """Gain reduction for each level, with a soft knee (negative dB)."""
    slope = 1.0 - 1.0 / comp.ratio
    over = levels - thr
    k = comp.knee_db
    gr = np.where(over <= -k / 2.0, 0.0,
                  np.where(over >= k / 2.0, slope * over,
                           slope * (over + k / 2.0) ** 2 / (2.0 * k)))
    return -np.minimum(gr, _MAX_GR_DB)


def _smooth_gr(target: np.ndarray, sr: int, comp: Comp) -> np.ndarray:
    """Attack and release: the gain moves toward more reduction at the
    attack speed and back at the release speed."""
    dt = _STEP / sr
    att = float(np.exp(-dt / comp.attack_s))
    rel = float(np.exp(-dt / comp.release_s))
    out = np.empty_like(target)
    g = 0.0
    for i, t in enumerate(target.tolist()):
        c = att if t < g else rel
        g = t + c * (g - t)
        out[i] = g
    return out


def _comp_gain(x: np.ndarray, sr: int, comp: Comp, makeup: bool) -> Tuple[np.ndarray, Dict[str, float]]:
    """A compressor's gain for the whole signal, one value per _STEP, and
    what it did. With makeup, the gain the song usually sits at is given
    back, so the band keeps its usual level and only its loud moments come
    down."""
    levels = _levels_db(x, sr)
    thr = _threshold_db(levels, comp)
    if thr is None:
        return np.zeros_like(levels), {"threshold_db": None, "typical_db": 0.0, "most_db": 0.0}
    gain = _smooth_gr(_static_gr_db(levels, thr, comp), sr, comp)
    active = levels > float(np.max(levels)) - _ACTIVE_RANGE_DB
    typical = float(np.median(gain[active])) if np.any(active) else 0.0
    most = float(np.min(gain))
    if makeup:
        gain = gain - typical
    return gain, {"threshold_db": round(thr, 1), "typical_db": round(typical, 2),
                  "most_db": round(most, 2)}


def _gain_at(gain_db: np.ndarray, start: int, n: int) -> np.ndarray:
    """The gain for samples start..start+n, as linear factors, spread
    smoothly between the step points (each at its step's centre)."""
    pos = np.arange(start, start + n, dtype=np.float64)
    centres = np.arange(gain_db.size, dtype=np.float64) * _STEP + (_STEP - 1) / 2.0
    return 10.0 ** (np.interp(pos, centres, gain_db) / 20.0)


# ── Saturation ──────────────────────────────────────────────────────────

def _up(v: np.ndarray) -> np.ndarray:
    z = np.zeros((v.shape[0] * _SAT_OVERSAMPLE, v.shape[1]), dtype=np.float32)
    z[::_SAT_OVERSAMPLE] = v * _SAT_OVERSAMPLE
    return oaconvolve(z, _SAT_FIR[:, None], mode="same", axes=0)


def _down(v: np.ndarray) -> np.ndarray:
    return oaconvolve(v, _SAT_FIR[:, None], mode="same", axes=0)[::_SAT_OVERSAMPLE]


def saturate(x: np.ndarray, scale: float, mix: float = SAT_MIX) -> np.ndarray:
    """The soft tape-style curve, mixed in. Only the change the curve makes
    is filtered back down from 2x, so the music itself is never filtered."""
    if scale <= 0.0 or mix <= 0.0:
        return x
    u = _up(x)
    s = np.float32(scale)
    change = s * np.tanh(u / s) - u
    return x + float(mix) * _down(change).astype(np.float64)


# ── Stereo & Mid-only focus ─────────────────────────────────────────────

def _apply_mid_eq(mid: np.ndarray, sr: int,
                  bands: Tuple[Tuple[float, float, float], ...]) -> np.ndarray:
    """Gentle minimum-phase bell EQ on the Mid channel only (e.g. Vocal
    Clarity). Leaves stereo sides untouched so ambient AI shimmer is never
    boosted."""
    y = mid
    for freq_hz, gain_db, q in bands:
        if abs(gain_db) >= 0.05 and freq_hz < 0.49 * sr:
            d = filters.design("bell", freq_hz, sr, gain_db=gain_db, q=q)
            y = filters.apply(y, sr, d)
    return y


def stereo(x: np.ndarray, sr: int, side_gain_db: float,
           mono_bass_hz: float = MONO_BASS_HZ,
           mid_eq: Tuple[Tuple[float, float, float], ...] = (),
           width_hi_hz: float = XOVER_HIGH_HZ) -> np.ndarray:
    """Mono bass below mono_bass_hz, optional Mid-only EQ, and treble-safe
    stereo widening: `side_gain_db` lifts only the body range between
    `mono_bass_hz` and `width_hi_hz` (4 kHz normally, or 1 kHz when Shimmer
    cleanup is active), leaving higher Side energy at unity so metallic
    shimmer and cymbal sheen are never amplified. Mid goes through the
    matching all-pass crossover(s) so mid and side stay phase-aligned."""
    if x.shape[1] != 2:
        if mid_eq and x.shape[1] == 1:
            return _apply_mid_eq(x[:, 0], sr, mid_eq)[:, None]
        return x
    lo1, hi1 = _lr4("lowpass", mono_bass_hz, sr), _lr4("highpass", mono_bass_hz, sr)
    mid = (x[:, 0] + x[:, 1]) * 0.5
    side = (x[:, 0] - x[:, 1]) * 0.5
    mid = sosfilt(lo1, mid) + sosfilt(hi1, mid)
    side_hi = sosfilt(hi1, side)
    if abs(side_gain_db) >= 1e-6 and width_hi_hz > mono_bass_hz and width_hi_hz < 0.49 * sr:
        lo2, hi2 = _lr4("lowpass", width_hi_hz, sr), _lr4("highpass", width_hi_hz, sr)
        mid = sosfilt(lo2, mid) + sosfilt(hi2, mid)
        side_body = sosfilt(lo2, side_hi)
        side_air = sosfilt(hi2, side_hi)
        side = side_body * (10.0 ** (side_gain_db / 20.0)) + side_air
    else:
        side = side_hi * (10.0 ** (side_gain_db / 20.0))
    if mid_eq:
        mid = _apply_mid_eq(mid, sr, mid_eq)
    return np.stack([mid + side, mid - side], axis=1)


def _side_gain_db(x: np.ndarray, sr: int,
                  profile: Optional[StyleProfile] = None) -> Tuple[float, Optional[float]]:
    """The width move for this song, and its side-to-mid level (dB)."""
    if x.shape[1] != 2:
        return 0.0, None
    p = profile if profile is not None else PROFILES["standard"]
    hi = _lr4("highpass", p.mono_bass_hz, sr)
    mid = sosfilt(hi, (x[:, 0] + x[:, 1]) * 0.5)
    side = sosfilt(hi, (x[:, 0] - x[:, 1]) * 0.5)
    pm, ps = float(np.mean(mid ** 2)), float(np.mean(side ** 2))
    if pm < 1e-12:
        return 0.0, None
    ratio = 10.0 * np.log10(max(ps, 1e-12) / pm)
    if ps < 1e-12:
        return 0.0, ratio
    narrow_fix = 0.5 * (WIDTH_NARROW_DB - ratio) if ratio < WIDTH_NARROW_DB else 0.0
    want_db = min(p.width_max_db, narrow_fix + p.width_boost_db)
    if want_db <= 0.0:
        return 0.0, ratio
    # When a style requests intentional widening, enforce a stereo-correlation
    # floor so already-wide mixes never lose mono compatibility.
    if p.width_boost_db > 0.0 and p.min_corr > -1.0:
        c = p.min_corr
        max_g2 = (pm * (1.0 - c)) / max(ps * (1.0 + c), 1e-30)
        if max_g2 <= 1.0:
            return 0.0, ratio
        safe_db = 10.0 * math.log10(max_g2)
        want_db = min(want_db, safe_db)
    return float(max(0.0, want_db)), ratio


# ── The chain ───────────────────────────────────────────────────────────

def _compress(bands: Tuple[np.ndarray, ...], gains: Tuple[np.ndarray, ...],
              start: int) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """The three compressed bands: low (< 120 Hz), mid (120 Hz-4 kHz, which
    tape saturation runs on) and high (> 4 kHz, kept clean of saturation)."""
    n = bands[0].shape[0]
    low = bands[0] * _gain_at(gains[0], start, n)[:, None]
    mid = bands[1] * _gain_at(gains[1], start, n)[:, None]
    high = bands[2] * _gain_at(gains[2], start, n)[:, None]
    return low, mid, high


def _glue_detect(x: np.ndarray, sr: int) -> np.ndarray:
    """What the glue compressor hears: the mix through a 12 dB/octave
    high-pass at GLUE_DETECT_HP_HZ."""
    return _filt(butter(2, GLUE_DETECT_HP_HZ, btype="highpass", fs=sr, output="sos"), x)


def plan(x: np.ndarray, sr: int, profile: Optional[StyleProfile] = None,
         width_hi_hz: float = XOVER_HIGH_HZ) -> Plan:
    """Work out every gain from the whole song (after the tone EQ, the user
    EQ and the low-cut, before the loudness gain)."""
    return plan_and_run(x, sr, profile=profile, width_hi_hz=width_hi_hz)[0]


def plan_and_run(x: np.ndarray, sr: int,
                 profile: Optional[StyleProfile] = None,
                 width_hi_hz: float = XOVER_HIGH_HZ) -> Tuple[Plan, np.ndarray]:
    """plan(), and the whole song run through the chain, which the plan
    works out on the way: the loudness gain is measured on it."""
    p_cfg = profile if profile is not None else PROFILES["standard"]
    a = np.asarray(x, dtype=np.float64)
    a = a[:, None] if a.ndim == 1 else a
    bands = split_bands(a, sr)
    band_gains, band_info = [], []
    for b, comp in zip(bands, p_cfg.band_comps):
        g, info = _comp_gain(b, sr, comp, makeup=True)
        band_gains.append(g)
        band_info.append(info)
    low, mid, high = _compress(bands, tuple(band_gains), 0)
    glue_gain, glue_info = _comp_gain(_glue_detect(low + mid + high, sr), sr, p_cfg.glue, makeup=False)
    glue = _gain_at(glue_gain, 0, low.shape[0])[:, None]
    low, mid, high = low * glue, mid * glue, high * glue
    # The drive is set from the whole mix, as before, while saturation acts on
    # the mid band (120 Hz-4 kHz) only so sub-bass stays punchy and > 4 kHz
    # cymbals/air never gain odd-harmonic fizz.
    rms = float(np.sqrt(np.mean((low + mid + high) ** 2))) if mid.size else 0.0
    sat_scale = p_cfg.sat_headroom * rms if rms > 1e-6 else 0.0
    saturated = low + saturate(mid, sat_scale, mix=p_cfg.sat_mix) + high
    side_db, side_ratio = _side_gain_db(saturated, sr, p_cfg)
    summary = {
        "style": p_cfg.key,
        "bands_hz": [XOVER_LOW_HZ, XOVER_HIGH_HZ],
        "band_most_db": [i["most_db"] for i in band_info],
        "glue_typical_db": glue_info["typical_db"],
        "glue_most_db": glue_info["most_db"],
        "glue_detect_hp_hz": GLUE_DETECT_HP_HZ,
        "saturation_mix": p_cfg.sat_mix,
        "saturation_above_hz": XOVER_LOW_HZ,
        "saturation_below_hz": XOVER_HIGH_HZ,
        "mono_bass_hz": p_cfg.mono_bass_hz if a.shape[1] == 2 else None,
        "side_to_mid_db": None if side_ratio is None else round(float(side_ratio), 1),
        "width_db": round(side_db, 2),
        "mid_eq": [{"freq_hz": f, "gain_db": g, "q": q} for f, g, q in p_cfg.mid_eq],
    }
    p = Plan(sr, a.shape[0], tuple(band_gains), glue_gain, sat_scale, side_db, summary,
             sat_mix=p_cfg.sat_mix, mono_bass_hz=p_cfg.mono_bass_hz,
             width_hi_hz=width_hi_hz, mid_eq=p_cfg.mid_eq, style=p_cfg.key)
    return p, stereo(saturated, sr, side_db, mono_bass_hz=p_cfg.mono_bass_hz,
                     mid_eq=p_cfg.mid_eq, width_hi_hz=width_hi_hz)


def apply(x: np.ndarray, sr: int, p: Plan, offset: int = 0) -> np.ndarray:
    """Run the chain on x, which starts `offset` samples into the song."""
    a = np.asarray(x, dtype=np.float64)
    a = a[:, None] if a.ndim == 1 else a
    if a.shape[0] == 0:
        return a
    low, mid, high = _compress(split_bands(a, sr), p.band_gain_db, offset)
    glue = _gain_at(p.glue_gain_db, offset, low.shape[0])[:, None]
    y = low * glue + saturate(mid * glue, p.sat_scale, mix=p.sat_mix) + high * glue
    return stereo(y, sr, p.side_gain_db, mono_bass_hz=p.mono_bass_hz,
                  mid_eq=p.mid_eq, width_hi_hz=p.width_hi_hz)
