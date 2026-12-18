"""The tone curve: how far to move each band toward a tone target.

tone_curve() is the engine's rule: the target is an input, never a constant.
The old one changed four times on belief (docs/ARCHITECTURE.md §3); Step 5
decides where targets come from (reference tracks, genre targets) and passes
them in.

Below it, ported unchanged from shimmer/mastering.py (1.1.1) so it could be
nulled first (ARCHITECTURE §19.1 item 1): the 1.1.1 tone target, the
warm/bright tilt, compute_tone_curve and apply_tone_curve. The target
(REF_SHAPE_DB) is the curve that won the 2026-09-09 blind round on 7 of 8
songs; mastering.py's comment block tells its history.

apply_tone_curve stays 1.1.1's overlap-add. Measured 2026-09-12
(testing/scripts/tone_fir_probe.py, a strong bright curve):

- A preview window matches the export 65 dB below the signal (the
  contract is 60).
- Pre-echo beyond 20 ms is -63 dB (the filter rule is -60).

A linear-phase FIR would match windows exactly, but would change the sound
by a difference 39.5 dB below the song, for no gain the rules need.

Step 5 makes the target an input to compute_tone_curve (1.1.1's by default,
bit for bit), adds an optional deadband, and adds match_curve: the move
toward a reference track the user picks (docs/MASTERING-SOURCES.md §4).
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from scipy.ndimage import gaussian_filter1d

from .. import catalog
from ..analyze.track import REF_FREQS, analyze_spectrum, relative_band_levels


def tone_curve(measured_db, target_db, freqs_hz, strength: float = 1.0,
               max_boost_db: float = 2.0, max_cut_db: float = 3.0,
               cutoff_hz: Optional[float] = None, deadband_db: float = 0.0) -> np.ndarray:
    """Per-band correction in dB, applied as EQ.

    measured_db   the song's level in each band, relative
    target_db     the target's level in each band, on the same scale
    freqs_hz      each band's centre
    strength      0 = flat, 1 = the full move (within the limits)
    max_boost_db  no band is raised more than this
    max_cut_db    no band is lowered more than this
    cutoff_hz     the song's bandwidth cutoff: nothing at or above 90 % of
                  it is boosted, because there is nothing there but noise
    deadband_db   differences smaller than this are left alone
    """
    measured = np.asarray(measured_db, dtype=np.float64)
    target = np.asarray(target_db, dtype=np.float64)
    freqs = np.asarray(freqs_hz, dtype=np.float64)
    diff = target - measured
    if deadband_db > 0.0:
        diff = np.sign(diff) * np.maximum(0.0, np.abs(diff) - deadband_db)
    curve = np.clip(float(strength) * diff, -abs(max_cut_db), abs(max_boost_db))
    if cutoff_hz:
        above = freqs >= 0.9 * float(cutoff_hz)
        curve[above] = np.minimum(curve[above], 0.0)
    return curve


# ── 1.1.1's tone target and tone curve, ported unchanged ────────────────

# 1/3-octave band power of a finished master, in dB, on REF_FREQS. Restored
# 2026-09-09 by listening (won 7 of 8 blind, 1 tie); see mastering.py.
REF_SHAPE_DB = np.array([
    -3.7, 4.3, 8.3, 8.8, 7.9, 7.4, 7.4,
    6.3, 4.5, 2.1, 0.3, -0.7, 0.0, 0.5,
    -1.5, -1.5, -1.4, -0.7, 0.0, 0.6, 0.7,
    1.1, -0.1, -1.0, -0.4, -1.5, -5.8, -13.1,
    -25.4,
], dtype=np.float64)
# How far a real master may sit from the target and still be normal, per
# band (derived by scripts/derive_tone_target.py). Not used by
# compute_tone_curve in 1.1.1, which has no deadband; Step 5 decides.
REF_TOL_DB = np.array([
    7.0, 7.0, 5.9, 3.6, 4.0, 3.9, 4.9,
    2.8, 2.9, 3.4, 1.8, 3.4, 1.8, 1.5,
    1.5, 2.5, 2.2, 2.4, 2.9, 3.0, 3.0,
    4.0, 3.2, 4.0, 4.2, 4.3, 5.4, 5.5,
    7.3,
], dtype=np.float64)
_MID_BANDS = (REF_FREQS >= 200.0) & (REF_FREQS <= 2000.0)
REF_DB = REF_SHAPE_DB - np.median(REF_SHAPE_DB[_MID_BANDS])

# The static tone curve's largest boost. 1.1.1's +2 dB left most AI songs
# dull: on the test library the typical song sits 4.7 dB under the target at
# 8-16 kHz. Raised to +5 dB after a blind round (2026-09-24): on five songs
# whose versions differed, the author never picked +2 and picked +5 on four
# (+3.5 on the fifth). The target shape is unchanged; the cutoff guard below
# still stops any boost above the song's own top end.
_MAX_EQ_BOOST_DB = 5.0
_MAX_EQ_CUT_DB = 3.0      # static tone curve max cut
_HARSH_LO_HZ = 5000.0     # the band AI fizz lives in
_HARSH_HI_HZ = 12000.0
_HARSH_MAX_BOOST_DB = 2.0       # binds only in match_curve (its limit is 3 dB)
# With no cutoff found, nothing above this is boosted: the estimate misses
# some band-limited songs, whose top is then mostly noise (CHAIN-AUDIT §4).
_NO_CUTOFF_TOP_HZ = 16000.0

# Stylistic warm<->bright tilt (5-position tone control): the tilt amplitude
# in dB at the frequency extremes; positive = bright, negative = warm.
TILT_POSITIONS: Dict[str, float] = {
    "warmer": -2.0, "warm": -1.0, "neutral": 0.0, "bright": 1.0, "brightest": 2.0,
}

# Mastering "intensity": how much of the corrective move to make.
INTENSITY_STRENGTH: Dict[str, float] = {"low": 0.25, "med": 0.55, "high": 0.85}


def _per_band(v, name: str) -> np.ndarray:
    """One value for every band, or one per band on REF_FREQS."""
    a = np.asarray(v, dtype=np.float64)
    if a.ndim == 0:
        return np.full(REF_FREQS.size, float(a))
    if a.shape != REF_FREQS.shape:
        raise ValueError(f"{name} needs one value per band ({REF_FREQS.size}), got {a.shape}")
    return a


def intensity_to_strength(intensity: str) -> float:
    return INTENSITY_STRENGTH.get(str(intensity).lower(), 0.55)


def tilt_offsets_db(tilt: str) -> np.ndarray:
    """Per-band dB offsets for a warm<->bright tilt position.

    Smooth tanh ramp in log-frequency space centered at 1 kHz, reaching
    ~90% of the tilt amplitude at the spectrum extremes. Unknown or
    'neutral' positions return all zeros.
    """
    amount = TILT_POSITIONS.get(str(tilt or "neutral").lower(), 0.0)
    if abs(amount) < 1e-9:
        return np.zeros(REF_FREQS.size, dtype=np.float64)
    ramp = np.tanh(np.log2(REF_FREQS / 1000.0) / 3.0)
    return amount * ramp


def compute_tone_curve(x_raw: np.ndarray, sr: int, strength: float = 1.0,
                       raw_spectrum: Optional[Dict[str, Any]] = None,
                       tilt: str = "neutral",
                       cutoff_hz: Optional[float] = None,
                       target_db=None, deadband_db=None) -> List[float]:
    """Compute the bounded static tone curve from the RAW input analysis.

    Must be called on the unprocessed input, before any artifact cleaning:
    the curve is calculated once and never recomputed after cleaning (a
    post-clean tone match would boost back the harsh peaks the cleaner
    removed).

    `tilt` adds a stylistic warm<->bright offset on top of the corrective
    match. It is independent of `strength`, but shares all safety bounds
    with the correction.

    Bounds: boost <= +2.0 dB, cut <= -3.0 dB, 1/3-octave smoothing, no
    boost above the source's bandwidth cutoff.

    target_db    the tone target, one level per band on REF_FREQS, on the
                 same scale as REF_DB. None is 1.1.1's target (REF_DB).
    deadband_db  differences smaller than this are left alone: one value,
                 or one per band (REF_TOL_DB is the candidate). None is
                 1.1.1's rule, which has none. Off until the bench judges it
                 (MASTERING-SOURCES.md §6).

    Returns per-band correction in dB aligned with REF_FREQS.
    """
    target = REF_DB if target_db is None else _per_band(target_db, "target_db")
    tol = None if deadband_db is None else np.abs(_per_band(deadband_db, "deadband_db"))
    strength = float(np.clip(strength, 0.0, 1.0))
    tilt_delta = tilt_offsets_db(tilt)
    has_tilt = float(np.max(np.abs(tilt_delta))) > 1e-9
    if strength < 1e-4 and not has_tilt:
        return [0.0] * len(REF_FREQS)

    if strength < 1e-4:
        delta = tilt_delta.copy()
    else:
        spec = raw_spectrum if raw_spectrum is not None else analyze_spectrum(x_raw, sr)
        if "rel_db" in spec:
            measured = np.array(spec["rel_db"], dtype=np.float64)
        else:
            # Older callers: band power derived from the per-bin levels.
            bw = REF_FREQS * (2 ** (1 / 6) - 2 ** (-1 / 6))
            measured = relative_band_levels(
                np.array(spec["band_db"], dtype=np.float64) + 10.0 * np.log10(bw))
        # Shape against shape: positive correction = boost where the track
        # sits under the reference, negative = cut where it sits over.
        diff = target - measured
        if tol is not None:
            diff = np.sign(diff) * np.maximum(0.0, np.abs(diff) - tol)
        delta = diff * strength + tilt_delta
    delta = np.clip(delta, -_MAX_EQ_CUT_DB, _MAX_EQ_BOOST_DB)
    delta = gaussian_filter1d(delta, sigma=1.0)  # ~1/3-octave smoothing

    # 1.1.1 capped boosts in 5-12 kHz, where AI fizz lives, at 2.0 dB: the
    # same as every boost, so the cap never did anything (CHAIN-AUDIT §4).
    # It is left out here; match_curve keeps it, where it binds.
    # Bandwidth guard: never boost above the source's cutoff. There is
    # nothing there to match a reference against, only residue.
    above = REF_FREQS >= boost_limit_hz(cutoff_hz)
    delta[above] = np.minimum(delta[above], 0.0)
    # Re-clip after smoothing so bounds are hard guarantees.
    delta = np.clip(delta, -_MAX_EQ_CUT_DB, _MAX_EQ_BOOST_DB)
    return delta.tolist()


# ── Reference-track matching (docs/MASTERING-SOURCES.md §4) ─────────────

# How much of the difference to take by default (catalog.MATCH_AMOUNT, 50 %).
MATCH_AMOUNT = catalog.MATCH_AMOUNT
# Sound On Sound (Bazil, 2017): keep the curve "within ±3dB, and probably
# less". A hard limit, whatever the amount.
MATCH_LIMIT_DB = 3.0
# About an octave of smoothing: a Gaussian whose half-height width is three
# 1/3-octave bands. A matched curve with no smoothing gives "extreme,
# unnatural EQs" (iZotope).
MATCH_SMOOTH_SIGMA = 3.0 / (2.0 * np.sqrt(2.0 * np.log(2.0)))


def reference_shape(x_ref: np.ndarray, sr: int) -> np.ndarray:
    """A reference track's tone shape: its 1/3-octave band levels on
    REF_FREQS, relative to its own 200 Hz - 2 kHz median. Measured that
    way, the reference and the song are level-matched before they are
    compared, as the sources ask."""
    return np.array(analyze_spectrum(x_ref, sr)["rel_db"], dtype=np.float64)


def match_curve(x_raw: np.ndarray, sr: int, reference_db, amount: float = MATCH_AMOUNT,
                tilt: str = "neutral", cutoff_hz: Optional[float] = None,
                ref_cutoff_hz: Optional[float] = None,
                raw_spectrum: Optional[Dict[str, Any]] = None) -> List[float]:
    """The tone curve that moves the song toward a reference track.

    reference_db   reference_shape() of the reference
    amount         how much of the difference to take, 0-1 (default 50 %)
    tilt           the warm-bright tilt, added on top as with the target
    cutoff_hz      the song's bandwidth cutoff: nothing above 90 % of it is
                   boosted, and it is not matched there
    ref_cutoff_hz  the reference's cutoff (an MP3 often stops at 16 kHz):
                   bands above 90 % of it are not matched, so an empty top
                   in the reference never cuts the song's real one

    Like compute_tone_curve, it is worked out from the raw song. Bounds:
    about an octave of smoothing, ±3 dB, and 1.1.1's +2 dB limit on boosts
    in the 5-12 kHz band where AI fizz lives.
    """
    amount = float(np.clip(amount, 0.0, 1.0))
    ref = _per_band(reference_db, "reference_db")
    spec = raw_spectrum if raw_spectrum is not None else analyze_spectrum(x_raw, sr)
    measured = np.array(spec["rel_db"], dtype=np.float64)

    # Bands above either cutoff hold nothing to compare.
    empty = np.zeros(REF_FREQS.size, dtype=bool)
    for cut in (cutoff_hz, ref_cutoff_hz):
        if cut is not None and cut > 0:
            empty |= REF_FREQS >= 0.9 * float(cut)
    diff = ref - measured
    diff[empty] = 0.0
    # "mirror" counts the end bands (31.5 Hz, 20 kHz) once each. They are the
    # least reliable, and "nearest" would weigh them several times over.
    diff = gaussian_filter1d(diff, sigma=MATCH_SMOOTH_SIGMA, mode="mirror")
    diff[empty] = 0.0

    delta = np.clip(diff * amount + tilt_offsets_db(tilt), -MATCH_LIMIT_DB, MATCH_LIMIT_DB)
    harsh = (REF_FREQS >= _HARSH_LO_HZ) & (REF_FREQS <= _HARSH_HI_HZ)
    delta[harsh] = np.minimum(delta[harsh], _HARSH_MAX_BOOST_DB)
    above = REF_FREQS >= boost_limit_hz(cutoff_hz)
    delta[above] = np.minimum(delta[above], 0.0)
    return delta.tolist()


# ── Standard mastering's tone EQ (master.standard) ──────────────────────

# How much of the move toward a finished master's tone the Standard tone EQ
# makes, by Tone match. Online mastering services make a broad, gentle
# move: about half the gap, and never a sharp one.
STANDARD_STRENGTH: Dict[str, float] = {"low": 0.3, "med": 0.5, "high": 0.7}


def standard_curve(x_raw: np.ndarray, sr: int, intensity: str = "med",
                   tilt: str = "neutral", cutoff_hz: Optional[float] = None,
                   raw_spectrum: Optional[Dict[str, Any]] = None) -> List[float]:
    """The Standard tone EQ: a broad move toward the tone of finished
    masters (REF_DB, the same measured shape as the built-in target), made
    the way online mastering services and match EQs make it: smoothed over
    about an octave, half the gap at Medium, within ±3 dB, and boosts in
    5-12 kHz, where AI fizz lives, kept to +2 dB. It is match_curve with
    finished masters as the reference."""
    amount = STANDARD_STRENGTH.get(str(intensity).lower(), STANDARD_STRENGTH["med"])
    return match_curve(x_raw, sr, REF_DB, amount=amount, tilt=tilt, cutoff_hz=cutoff_hz,
                       raw_spectrum=raw_spectrum)


def boost_limit_hz(cutoff_hz: Optional[float]) -> float:
    """Nothing at or above this is boosted: 90 % of the song's bandwidth
    cutoff, or _NO_CUTOFF_TOP_HZ when none was found."""
    if cutoff_hz is not None and cutoff_hz > 0:
        return 0.9 * float(cutoff_hz)
    return _NO_CUTOFF_TOP_HZ


def _band_mask(freqs: np.ndarray, lo_skirt: float, lo_core: float,
               hi_core: float, hi_skirt: float) -> np.ndarray:
    """Smooth 0..1 mask: 1 inside [lo_core, hi_core], tapered on skirts."""
    w_lo = np.clip((freqs - lo_skirt) / max(lo_core - lo_skirt, 1e-9), 0.0, 1.0)
    w_hi = np.clip((hi_skirt - freqs) / max(hi_skirt - hi_core, 1e-9), 0.0, 1.0)
    w_lo = w_lo * w_lo * (3.0 - 2.0 * w_lo)
    w_hi = w_hi * w_hi * (3.0 - 2.0 * w_hi)
    return w_lo * w_hi


def guard_tone_curve(curve_db: List[float],
                     fixes: Optional[Dict[str, float]] = None) -> List[float]:
    """Prevent mastering's static Tone EQ from boosting right back into a
    frequency band the user explicitly turned on Cleanup to strip.

    Cuts (negative dB) are never touched; only positive boosts inside active
    artifact bands are capped smoothly according to each fix's Amount (0..1).
    When no overlapping fix is active, returns `curve_db` unchanged.
    """
    if not curve_db or not fixes:
        return list(curve_db)
    sh = float(np.clip(fixes.get("shimmer", 0.0), 0.0, 1.0))
    sn = float(np.clip(fixes.get("sheen", 0.0), 0.0, 1.0))
    ha = float(np.clip(fixes.get("harshness", 0.0), 0.0, 1.0))
    si = float(np.clip(fixes.get("sibilance", 0.0), 0.0, 1.0))
    if sh <= 0.0 and sn <= 0.0 and ha <= 0.0 and si <= 0.0:
        return list(curve_db)

    delta = np.asarray(curve_db, dtype=np.float64).copy()
    if delta.size != REF_FREQS.size:
        return list(curve_db)

    cap = np.full_like(delta, _MAX_EQ_BOOST_DB)

    def _apply_cap(amt: float, base_cap: float, power: float, floor_db: float,
                   lo_skirt: float, lo_core: float, hi_core: float, hi_skirt: float) -> None:
        if amt <= 0.0:
            return
        w = _band_mask(REF_FREQS, lo_skirt, lo_core, hi_core, hi_skirt)
        target_cap = max(floor_db, base_cap * ((1.0 - amt) ** power))
        band_cap = _MAX_EQ_BOOST_DB * (1.0 - w) + target_cap * w
        np.minimum(cap, band_cap, out=cap)

    # Shimmer (1.0-4.5 kHz): at Heavy (100%) allow 0 dB boost back into the wash band
    _apply_cap(sh, 2.5, 1.5, 0.0, 750.0, 1000.0, 4500.0, 5600.0)
    # High Sheen (5.0-12.5 kHz): at Heavy (100%) allow 0 dB boost back into the fizz band
    _apply_cap(sn, 2.0, 1.5, 0.0, 4000.0, 5000.0, 12500.0, 16000.0)
    # Harshness (2.0-5.0 kHz) and Sibilance (4.5-10.0 kHz): restrain big boosts
    _apply_cap(ha, 2.5, 1.2, 0.3, 1500.0, 2000.0, 5000.0, 6300.0)
    _apply_cap(si, 2.0, 1.2, 0.3, 3500.0, 4500.0, 10000.0, 12500.0)

    pos = delta > 0.0
    delta[pos] = np.minimum(delta[pos], cap[pos])
    return delta.tolist()


def side_no_boost_bands(
    fixes: Optional[Dict[str, float]] = None,
    *,
    ai_shield_active: bool = False,
) -> Tuple[Tuple[float, float], ...]:
    """Frequency ranges where Tone EQ should keep Stereo Side <= 0 dB so
    metallic side shimmer/sheen and brittle AI treble debris are never lifted
    back up. Mid channel still receives the full Tone EQ boost."""
    bands = []
    if fixes:
        if float(fixes.get("shimmer", 0.0)) > 0.0:
            bands.append((750.0, 5600.0))
        if float(fixes.get("sheen", 0.0)) > 0.0:
            bands.append((4500.0, 14000.0))
    if ai_shield_active:
        bands.append((4000.0, 20000.0))
    return tuple(bands)


def _interp_correction(freqs_hz: np.ndarray, correction_db: np.ndarray,
                       n_fft: int, sr: int) -> np.ndarray:
    """Interpolate per-band correction to linear FFT bins."""
    fft_freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
    return np.interp(
        fft_freqs, freqs_hz.astype(np.float64),
        correction_db.astype(np.float64),
        left=correction_db[0], right=correction_db[-1],
    ).astype(np.float64)


def apply_tone_curve(x: np.ndarray, sr: int, correction_db: List[float],
                     cutoff_hz: Optional[float] = None,
                     side_guard_bands: Optional[Tuple[Tuple[float, float], ...]] = None) -> np.ndarray:
    """Apply a precomputed static tone curve (zero-phase STFT domain).

    The curve is set per 1/3-octave band and spread between band centres,
    so a boost could reach past the song's cutoff (+1.1 dB at the cutoff on
    one song, CHAIN-AUDIT §4). No FFT bin at or above
    boost_limit_hz(cutoff_hz) is boosted. Pass the cutoff the curve was
    worked out with.

    When `side_guard_bands` is non-empty on stereo audio, positive boosts
    inside those frequency bands apply to Mid only while Stereo Side stays
    at <= 0 dB, keeping cleaned shimmer/sheen out of the stereo sides."""
    delta = np.asarray(correction_db, dtype=np.float64)
    if delta.size != REF_FREQS.size:
        raise ValueError("correction_db length mismatch with REF_FREQS")
    a = np.asarray(x, dtype=np.float32)
    x2 = a[:, None] if a.ndim == 1 else a
    if float(np.max(np.abs(delta))) < 1e-3:
        return x2

    n_fft = 4096
    hop = n_fft // 4
    x2 = np.asarray(x2, dtype=np.float64)
    n_samples, n_ch = x2.shape
    fft_freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
    corr_db = _interp_correction(REF_FREQS, delta, n_fft, sr)
    top = fft_freqs >= boost_limit_hz(cutoff_hz)
    corr_db[top] = np.minimum(corr_db[top], 0.0)
    corr_lin = 10.0 ** (corr_db / 20.0)
    window = np.hanning(n_fft).astype(np.float64)
    out = np.zeros_like(x2)

    # Zero-pad both ends so every real sample gets full overlapping window
    # coverage — otherwise the wsum normalisation divides by near-zero at
    # the edges and creates massive spikes.
    pad = n_fft
    n_padded = n_samples + 2 * pad

    def _run_1d(sig: np.ndarray, gain_lin: np.ndarray) -> np.ndarray:
        xp = np.zeros(n_padded, dtype=np.float64)
        xp[pad:pad + n_samples] = sig
        y = np.zeros(n_padded, dtype=np.float64)
        wsum = np.zeros(n_padded, dtype=np.float64)
        for s0 in range(0, n_padded - n_fft + 1, hop):
            spec_c = np.fft.rfft(xp[s0:s0 + n_fft] * window)
            spec_c *= gain_lin[: spec_c.size]
            frame_out = np.fft.irfft(spec_c, n=n_fft)
            y[s0:s0 + n_fft] += frame_out * window
            wsum[s0:s0 + n_fft] += window ** 2
        mask = wsum > 1e-6
        y[mask] /= wsum[mask]
        return y[pad:pad + n_samples]

    if side_guard_bands and n_ch == 2:
        side_db = corr_db.copy()
        for f_lo, f_hi in side_guard_bands:
            in_band = (fft_freqs >= float(f_lo)) & (fft_freqs <= float(f_hi))
            side_db[in_band] = np.minimum(side_db[in_band], 0.0)
        if not np.allclose(side_db, corr_db, atol=1e-6):
            mid = 0.5 * (x2[:, 0] + x2[:, 1])
            side = 0.5 * (x2[:, 0] - x2[:, 1])
            mid_out = _run_1d(mid, corr_lin)
            side_out = _run_1d(side, 10.0 ** (side_db / 20.0))
            out[:, 0] = mid_out + side_out
            out[:, 1] = mid_out - side_out
            return out.astype(np.float32)

    for ch in range(n_ch):
        out[:, ch] = _run_1d(x2[:, ch], corr_lin)

    return out.astype(np.float32)
