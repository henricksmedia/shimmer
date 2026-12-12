"""The detectors behind Analyze's findings, one per "What do you hear?" card.

Each measures one fault on the song as it came in and says how much there
is: nothing to report, "some" or "a lot". A card lights up (Found) only
from a detector here; one with no detector stays quiet rather than guess
(docs/PITFALLS.md, "A metric that cannot fail").

Every line was set on the test library (284 AI songs, scripts/
test_library.py; the numbers are in docs/DETECTORS.md), so it flags the
songs that stand out and leaves the rest alone:

  air       the 8-16 kHz bands against the tone target, below the song's
            own cutoff (the tone measurement mastering makes)
  lowmid    the 200-500 Hz bands against the tone target
  sibilance, harshness
            the share of the song the card's own fix acts on at full
            strength (cuts more than 1 dB of its band, in 50 ms frames).
            Those fixes only act when their band sticks out, so the share
            is the measure. Two finished masters read 0-5 %.

  grain     the grain on the voice: how much of the centre's 4-8 kHz the
            Vocal grain fix's grain step takes out (sharp spots standing
            above their neighbours in time and pitch), in the 15 s
            stretches where the voice is strongest, as dB. Only that step:
            the fix's two floor steps take as much or more from finished
            masters, whose full top end is not grain.

The last three are slow (a whole-song render or plan each, 5-15 s), so they
run after the upload, in their own job (slow()).

Measures only: nothing here changes the audio.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Dict, Optional

import numpy as np

from ..master import tone
from .tones import estimate_cutoff_hz
from .track import analyze_spectrum

SOME, A_LOT = "some", "a lot"

# Lack of air: dB the 8-16 kHz bands sit under the tone target. The typical
# library song sits 4.7 dB under; 65 % are 3 dB or more under.
AIR_SOME_DB, AIR_A_LOT_DB = 3.0, 6.0
AIR_BAND_HZ = (8000.0, 16000.0)
# Low-mid build-up: dB the 200-500 Hz bands sit over the tone target. The
# typical song sits on it (-0.2 dB); 7 % are 2 dB or more over.
LOWMID_SOME_DB, LOWMID_A_LOT_DB = 2.0, 4.0
LOWMID_BAND_HZ = (200.0, 500.0)
# Sibilance: the de-esser acts on a typical core-set song 2.7 % of the time,
# the top tenth 12 % or more; the finished master "Hey" (real singing,
# real "s" sounds) reads 5 %.
SIBILANCE_SOME, SIBILANCE_A_LOT = 0.08, 0.14
# Harshness: the dynamic EQ acts on a typical song 3.3 % of the time, the
# top tenth 18 % or more; the finished masters read 0 and 1.5 %.
HARSHNESS_SOME, HARSHNESS_A_LOT = 0.06, 0.15
# Shimmer (midrange 1-4.5 kHz): sustained narrowband comb roughness or rapid
# metallic flicker inside 1-4.5 kHz (Mid + Side). Clean pink noise reads 0 %,
# commercial reference masters stay under 5 % whole; strong mid-band metallic
# shimmer climbs past 18 %.
SHIMMER_SOME, SHIMMER_A_LOT = 0.18, 0.32
SHIMMER_BAND_HZ = (1000.0, 4500.0)
# High Sheen (5-12.5 kHz): rapid metallic flicker (5-12 kHz), sustained
# narrowband comb roughness (2-12 kHz, Mid + Side), OR sustained glassy
# 6.5-12 kHz metallic sheen shelf (tilt >= +3 dB above 1.8-4.2 kHz core with
# high flatness). Clean pink noise and commercial reference masters sit under
# 3 %; strong AI metallic sheen or flicker climbs past 18 %. Mild/chorus-only
# sheen surfaces in listen_hints() instead of auto-arming.
SHEEN_SOME, SHEEN_A_LOT = 0.18, 0.32
SHEEN_BAND_HZ = (5000.0, 12000.0)
SHEEN_COMB_BAND_HZ = (2000.0, 12000.0)
# Phasiness: high-band (3-12 kHz) Side-channel coherence collapse on decaying
# tails or severe narrowband Side comb chatter in decays. Commercial reference
# masters sit around 4-5 %; planted phase scrambling climbs past 23 %.
PHASINESS_SOME, PHASINESS_A_LOT = 0.16, 0.28
PHASINESS_BAND_HZ = (3000.0, 12000.0)
# The Amount Analyze recommends for a fix, by level. Every fix's 100 % was
# set under its damage limit (docs/STEP6-FIXES.md), except Vocal grain's:
# its 100 % is the author's "extra strong", so it starts at 40 % for some
# and at his "strong", 75 %, for a lot. Shimmer, High Sheen and Phasiness also
# auto-arm conservatively (40 % Gentle / 70 % Strong) so the user stays in control.
AMOUNT = {"some": 0.5, "a lot": 1.0}
AMOUNTS = {
    "grain": {"some": 0.4, "a lot": 0.75},
    "shimmer": {"some": 0.4, "a lot": 0.7},
    "sheen": {"some": 0.4, "a lot": 0.7},
    "phasiness": {"some": 0.4, "a lot": 0.7},
}


def amount(card: str, level: str) -> float:
    """The Amount Analyze recommends for this card's fix at this level."""
    return AMOUNTS.get(card, AMOUNT)[level]
_ACT_DB = 1.0            # a frame counts as acted on past this cut
_ACT_FRAME_S = 0.05
# Vocal grain: dB the fix's grain step takes from the centre's 4-8 kHz, in
# the song's strongest voice stretches (grain_db). Set on the library's
# spread (docs/DETECTORS.md).
# Library: typical song 2.4 dB, top tenth 3.8 dB or more. Just Another Rain
# 4.1-4.7 dB; the finished masters 1.0 and 1.7 dB.
GRAIN_SOME_DB, GRAIN_A_LOT_DB = 2.5, 3.5
GRAIN_WINDOW_S = 15.0
GRAIN_LOUD_DB = -6.0     # a stretch this far under the song's loud level is left out


@dataclass(frozen=True)
class Reading:
    """One detector's measure: `value` in `unit`, and its level ("" when
    there is nothing to report)."""
    value: float
    unit: str
    level: str


def _level(value: float, some: float, a_lot: float) -> str:
    return A_LOT if value >= a_lot else SOME if value >= some else ""


def _tone_diff(source) -> np.ndarray:
    """The tone target minus the song, per band (tone.REF_FREQS), measured
    the way mastering measures it. Worked out once per song."""
    def make():
        spec = analyze_spectrum(source.audio, source.sr)
        return tone.REF_DB - np.asarray(spec["rel_db"], dtype=np.float64)
    return source._remember(("detect", "tone_diff"), make)


def _cutoff(source) -> Optional[float]:
    return source._remember(("detect", "cutoff"),
                            lambda: estimate_cutoff_hz(source.audio, source.sr).get("cutoff_hz"))


def air(source) -> Optional[Reading]:
    """How far the top end (8-16 kHz) sits under the tone target, in dB.
    Bands at or above 90 % of the song's cutoff are left out: there is only
    noise there. None when no band is left to measure."""
    f = tone.REF_FREQS
    top = tone.boost_limit_hz(_cutoff(source))
    band = (f >= AIR_BAND_HZ[0]) & (f <= AIR_BAND_HZ[1]) & (f < top)
    if not band.any():
        return None
    under = float(np.mean(_tone_diff(source)[band]))
    return Reading(round(under, 1), "dB", _level(under, AIR_SOME_DB, AIR_A_LOT_DB))


def lowmid(source) -> Reading:
    """How far the low mids (200-500 Hz) sit over the tone target, in dB."""
    f = tone.REF_FREQS
    band = (f >= LOWMID_BAND_HZ[0]) & (f <= LOWMID_BAND_HZ[1])
    over = float(-np.mean(_tone_diff(source)[band]))
    return Reading(round(over, 1), "dB", _level(over, LOWMID_SOME_DB, LOWMID_A_LOT_DB))


def _band(x: np.ndarray, sr: int, lo: float, hi: Optional[float]) -> np.ndarray:
    from scipy import signal as ss
    hi = min(hi or 0.45 * sr, 0.45 * sr)
    sos = ss.butter(4, [lo, hi], btype="bandpass", fs=sr, output="sos")
    return ss.sosfiltfilt(sos, np.asarray(x, dtype=np.float64), axis=0)


def _worst_window(flags: np.ndarray, live: np.ndarray, hop_s: float,
                  win_s: float = 15.0) -> tuple[float, float]:
    """(peak_share, start_s) over the worst `win_s`-second active stretch."""
    n = flags.size
    if n == 0 or not live.any():
        return 0.0, 0.0
    w = min(n, max(1, int(round(win_s / hop_s))))
    cs_f = np.concatenate([[0.0], np.cumsum(flags.astype(np.float64))])
    cs_l = np.concatenate([[0.0], np.cumsum(live.astype(np.float64))])
    active_in_w = cs_l[w:] - cs_l[:-w]
    flagged_in_w = cs_f[w:] - cs_f[:-w]
    min_active = max(1.0, 0.35 * w)
    valid = active_in_w >= min_active
    if not valid.any():
        return float(np.mean(flags[live])), 0.0
    shares = np.where(valid, flagged_in_w / np.maximum(active_in_w, 1.0), -1.0)
    idx = int(np.argmax(shares))
    return float(shares[idx]), round(idx * hop_s, 1)


def _acting_profile(source, card: str) -> tuple[float, float, float]:
    """(whole_share, peak_15s_share, peak_at_s) where the card's fix cuts >1 dB."""
    def make() -> tuple[float, float, float]:
        from .. import catalog
        from ..render import render
        from ..settings import Settings
        s = Settings(fixes={card: 1.0}, auto=False, mastering=False, preserve_volume=False)
        r = render(source, s, with_removed=True)
        x = source.at_rate(r.sr)
        lo, hi = catalog.card(card).band_hz or (20.0, None)
        xb, rb = _band(x, r.sr, lo, hi), _band(r.removed, r.sr, lo, hi)
        n = int(_ACT_FRAME_S * r.sr)
        k = xb.shape[0] // n
        if k == 0:
            return 0.0, 0.0, 0.0
        fx = np.mean(xb[:k * n].reshape(k, n, -1) ** 2, axis=(1, 2))
        fk = np.mean((xb - rb)[:k * n].reshape(k, n, -1) ** 2, axis=(1, 2))
        live = fx > np.max(fx) * 1e-5
        if not live.any():
            return 0.0, 0.0, 0.0
        cut = 10.0 * np.log10((fx + 1e-30) / (fk + 1e-30))
        hit = (cut > _ACT_DB) & live
        whole = float(np.mean(hit[live]))
        peak, at_s = _worst_window(hit, live, _ACT_FRAME_S, win_s=15.0)
        return whole, peak, at_s
    return source._remember(("detect", "acting_profile", card), make)


def acting_share(source, card: str) -> float:
    """The share of the song (50 ms frames with sound) where the card's fix,
    at full strength, cuts more than 1 dB of its band. Worked out once."""
    return _acting_profile(source, card)[0]


def acting_peak(source, card: str) -> tuple[float, float]:
    """(peak_15s_share, peak_at_s) for the worst 15-second section."""
    _, peak, at_s = _acting_profile(source, card)
    return peak, at_s


def _mid_shimmer_flicker_profile(x: np.ndarray, sr: int) -> tuple[float, float, float]:
    """Rapid 1.0-4.5 kHz narrowband metallic flicker branch (transient-rejected)."""
    from scipy import signal as ss
    from scipy.ndimage import median_filter

    hi = min(SHIMMER_BAND_HZ[1], 0.45 * sr)
    if hi <= SHIMMER_BAND_HZ[0] + 500.0:
        return 0.0, 0.0, 0.0
    nper, hop = 1024, 512
    if x.shape[0] < nper * 4:
        return 0.0, 0.0, 0.0
    P: Optional[np.ndarray] = None
    f = None
    for ch in range(x.shape[1]):
        f, _, Z = ss.stft(np.ascontiguousarray(x[:, ch]), fs=sr,
                          window="hann", nperseg=nper, noverlap=nper - hop)
        p = (np.abs(Z) ** 2).astype(np.float64)
        P = p if P is None else np.maximum(P, p)
    assert f is not None and P is not None
    band = (f >= SHIMMER_BAND_HZ[0]) & (f <= hi)
    if int(band.sum()) < 16 or P.shape[1] < 4:
        return 0.0, 0.0, 0.0
    Pb = P[band]
    band_e = Pb.mean(axis=0)
    ref_e = float(np.percentile(band_e, 90))
    if ref_e <= 1e-16:
        return 0.0, 0.0, 0.0
    live = band_e > (ref_e * 10.0 ** (-35.0 / 10.0))
    if not live.any():
        return 0.0, 0.0, 0.0
    P_db = 10.0 * np.log10(Pb + 1e-20)
    loc = median_filter(P_db, size=(11, 1), mode="nearest")
    excess = P_db[:, 1:] - loc[:, 1:]
    flicker = np.abs(np.diff(P_db, axis=1))
    med_flk = np.median(flicker, axis=0)
    cells = (excess >= 9.0) & (flicker >= 5.0) & (med_flk[None, :] < 4.0)
    cell_frac = cells.mean(axis=0)
    live1 = live[1:]
    hit = (cell_frac >= 0.045) & live1
    if not live1.any():
        return 0.0, 0.0, 0.0
    whole = float(np.mean(hit[live1]))
    peak, at_s = _worst_window(hit, live1, hop / float(sr), win_s=15.0)
    return whole, peak, at_s


def _mid_shimmer_comb_profile(x: np.ndarray, sr: int) -> tuple[float, float, float]:
    """Sustained 1.0-4.5 kHz narrowband metallic comb roughness branch (Mid + Side)."""
    from scipy import signal as ss

    from ..repair.sheen import _log_power_floor_db

    hi = min(SHIMMER_BAND_HZ[1], 0.45 * sr)
    if hi <= SHIMMER_BAND_HZ[0] + 500.0:
        return 0.0, 0.0, 0.0
    nper, hop = 2048, 512
    if x.shape[0] < nper * 4:
        return 0.0, 0.0, 0.0
    f = np.fft.rfftfreq(nper, 1.0 / sr)
    band = (f >= SHIMMER_BAND_HZ[0]) & (f <= hi)
    fb = f[band]
    if fb.size < 32:
        return 0.0, 0.0, 0.0
    dt = hop / float(sr)
    a_p = float(np.exp(-dt / 0.030))

    def _chan_rough(sig: np.ndarray, thr_db: float,
                    ref_e: Optional[float] = None) -> tuple[np.ndarray, np.ndarray, float]:
        _, _, Z = ss.stft(np.ascontiguousarray(sig), fs=sr,
                          window="hann", nperseg=nper, noverlap=nper - hop)
        P = (Z.real[band] ** 2 + Z.imag[band] ** 2).astype(np.float32)
        band_e = P.mean(axis=0)
        own_ref = float(np.percentile(band_e, 90))
        peak_ref = own_ref if ref_e is None else max(own_ref, ref_e)
        if peak_ref <= 1e-18:
            return np.zeros(P.shape[1], dtype=np.float32), np.zeros(P.shape[1], dtype=bool), own_ref
        live = band_e > (peak_ref * 10.0 ** (-35.0 / 10.0))
        P_sm = ss.lfilter([1.0 - a_p], [1.0, -a_p], P, axis=1).astype(np.float32)
        P_db = 10.0 * np.log10(np.maximum(P_sm, 1e-20))
        floor_db = _log_power_floor_db(P_sm, fb, half_oct_exp=0.32)
        ex = P_db - floor_db
        rough = np.maximum(0.0, ex - thr_db).mean(axis=0)
        return rough, live, own_ref

    x64 = x.astype(np.float64, copy=False)
    if x64.shape[1] >= 2:
        mid = 0.5 * (x64[:, 0] + x64[:, 1])
        side = 0.5 * (x64[:, 0] - x64[:, 1])
        rm, lm, me = _chan_rough(mid, 6.8)
        rs, ls, _ = _chan_rough(side, 5.5, ref_e=me * 0.04)
        rough = np.maximum(rm * 0.85, np.where(ls, rs, 0.0))
        live = lm
    else:
        rough, live, _ = _chan_rough(x64[:, 0], 6.8)

    if not live.any():
        return 0.0, 0.0, 0.0
    hit = (rough >= 0.22) & live
    whole = float(np.mean(hit[live]))
    peak, at_s = _worst_window(hit, live, dt, win_s=15.0)
    return whole, peak, at_s


def shimmer_profile(source) -> tuple[float, float, float]:
    """(whole_share, peak_15s_share, peak_at_s) of midrange (1.0-4.5 kHz)
    metallic shimmer comb roughness or flicker, reporting whichever dominates."""
    def make() -> tuple[float, float, float]:
        x = np.asarray(source.audio, dtype=np.float32)
        x = x[:, None] if x.ndim == 1 else x
        flk = _mid_shimmer_flicker_profile(x, source.sr)
        cmb = _mid_shimmer_comb_profile(x, source.sr)
        return max((flk, cmb), key=lambda t: (t[0], t[1]))
    return source._remember(("detect", "shimmer_profile"), make)


def _sheen_flicker_profile(x: np.ndarray, sr: int) -> tuple[float, float, float]:
    """Rapid 5-12 kHz narrowband flicker branch (excess >= 9 dB & flicker >= 5 dB)."""
    from scipy import signal as ss
    from scipy.ndimage import median_filter

    hi = min(SHEEN_BAND_HZ[1], 0.45 * sr)
    if hi <= SHEEN_BAND_HZ[0] + 500.0:
        return 0.0, 0.0, 0.0
    nper, hop = 1024, 512
    if x.shape[0] < nper * 4:
        return 0.0, 0.0, 0.0
    P: Optional[np.ndarray] = None
    f = None
    for ch in range(x.shape[1]):
        f, _, Z = ss.stft(np.ascontiguousarray(x[:, ch]), fs=sr,
                          window="hann", nperseg=nper, noverlap=nper - hop)
        p = (np.abs(Z) ** 2).astype(np.float64)
        P = p if P is None else np.maximum(P, p)
    assert f is not None and P is not None
    band = (f >= SHEEN_BAND_HZ[0]) & (f <= hi)
    if int(band.sum()) < 16 or P.shape[1] < 4:
        return 0.0, 0.0, 0.0
    Pb = P[band]
    band_e = Pb.mean(axis=0)
    ref_e = float(np.percentile(band_e, 90))
    if ref_e <= 1e-16:
        return 0.0, 0.0, 0.0
    live = band_e > (ref_e * 10.0 ** (-35.0 / 10.0))
    if not live.any():
        return 0.0, 0.0, 0.0
    P_db = 10.0 * np.log10(Pb + 1e-20)
    loc = median_filter(P_db, size=(11, 1), mode="nearest")
    excess = P_db[:, 1:] - loc[:, 1:]
    flicker = np.abs(np.diff(P_db, axis=1))
    cells = (excess >= 9.0) & (flicker >= 5.0)
    cell_frac = cells.mean(axis=0)
    live1 = live[1:]
    hit = (cell_frac >= 0.045) & live1
    if not live1.any():
        return 0.0, 0.0, 0.0
    whole = float(np.mean(hit[live1]))
    peak, at_s = _worst_window(hit, live1, hop / float(sr), win_s=15.0)
    return whole, peak, at_s


def _sheen_roughness_profile(x: np.ndarray, sr: int) -> tuple[float, float, float]:
    """Sustained 2-12 kHz metallic comb roughness branch (Mid + Side).

    Catches codec-smoothed and vocoder metallic sheen where narrowband comb
    peaks persist above the local critical-band floor without rapid 10 ms
    frame-to-frame flicker. Calibrated on assets/reference/ clean masters
    (< 2 % whole, < 7 % peak) vs metallic AI renders and planted combs."""
    from scipy import signal as ss

    from ..repair.sheen import _log_power_floor_db

    hi = min(SHEEN_COMB_BAND_HZ[1], 0.45 * sr)
    if hi <= SHEEN_COMB_BAND_HZ[0] + 1000.0:
        return 0.0, 0.0, 0.0
    nper, hop = 2048, 512
    if x.shape[0] < nper * 4:
        return 0.0, 0.0, 0.0
    f = np.fft.rfftfreq(nper, 1.0 / sr)
    band = (f >= SHEEN_COMB_BAND_HZ[0]) & (f <= hi)
    fb = f[band]
    if fb.size < 32:
        return 0.0, 0.0, 0.0
    dt = hop / float(sr)
    a_p = float(np.exp(-dt / 0.030))
    hi_sub = fb >= 3500.0
    if int(hi_sub.sum()) < 16:
        hi_sub = np.ones(fb.size, dtype=bool)

    def _chan_rough(sig: np.ndarray, thr_db: float,
                    ref_e: Optional[float] = None) -> tuple[np.ndarray, np.ndarray, float]:
        _, _, Z = ss.stft(np.ascontiguousarray(sig), fs=sr,
                          window="hann", nperseg=nper, noverlap=nper - hop)
        P = (Z.real[band] ** 2 + Z.imag[band] ** 2).astype(np.float32)
        band_e = P.mean(axis=0)
        own_ref = float(np.percentile(band_e, 90))
        peak_ref = own_ref if ref_e is None else max(own_ref, ref_e)
        if peak_ref <= 1e-18:
            return np.zeros(P.shape[1], dtype=np.float32), np.zeros(P.shape[1], dtype=bool), own_ref
        live = band_e > (peak_ref * 10.0 ** (-35.0 / 10.0))
        P_sm = ss.lfilter([1.0 - a_p], [1.0, -a_p], P, axis=1).astype(np.float32)
        P_db = 10.0 * np.log10(np.maximum(P_sm, 1e-20))
        floor_db = _log_power_floor_db(P_sm, fb, half_oct_exp=0.32)
        ex = P_db - floor_db
        rough = np.maximum(0.0, ex[hi_sub] - thr_db).mean(axis=0)
        return rough, live, own_ref

    x64 = x.astype(np.float64, copy=False)
    if x64.shape[1] >= 2:
        mid = 0.5 * (x64[:, 0] + x64[:, 1])
        side = 0.5 * (x64[:, 0] - x64[:, 1])
        rm, lm, me = _chan_rough(mid, 5.5)
        rs, ls, _ = _chan_rough(side, 4.5, ref_e=me * 0.04)
        rough = np.maximum(rm * 0.75, np.where(ls, rs, 0.0))
        live = lm
    else:
        rough, live, _ = _chan_rough(x64[:, 0], 5.5)

    if not live.any():
        return 0.0, 0.0, 0.0
    hit = (rough >= 0.20) & live
    whole = float(np.mean(hit[live]))
    peak, at_s = _worst_window(hit, live, dt, win_s=15.0)
    return whole, peak, at_s


def _sheen_shelf_profile(x: np.ndarray, sr: int) -> tuple[float, float, float]:
    """Sustained glassy/metallic 6.5-12 kHz sheen shelf branch.

    Catches broadband glassy AI sheen shelves where sustained 6.5-12 kHz PSD
    sits >= +3 dB above the 1.8-4.2 kHz musical core while staying spectrally
    dense (flatness >= 0.36). Calibrated on commercial reference masters
    (< 2 % whole, <= 7 % peak) and bright clean drums (< 2 %) while flagging
    heavy real-world metallic sheen shelves (> 20 % whole, 40-80 % peak).
    """
    from scipy import signal as ss

    nper, hop = 2048, 512
    hi = min(12200.0, 0.47 * sr)
    if x.shape[0] < nper * 4 or hi < 9000.0:
        return 0.0, 0.0, 0.0
    f = np.fft.rfftfreq(nper, 1.0 / sr)
    x64 = x.astype(np.float64, copy=False)
    mid = 0.5 * (x64[:, 0] + x64[:, 1]) if x64.shape[1] >= 2 else x64[:, 0]
    _, _, Z = ss.stft(np.ascontiguousarray(mid), fs=sr,
                      window="hann", nperseg=nper, noverlap=nper - hop)
    P = (Z.real ** 2 + Z.imag ** 2).astype(np.float32)

    m_core = (f >= 1800.0) & (f < 4200.0)
    m_sheen = (f >= 6500.0) & (f <= hi)
    m_band = (f >= 1500.0) & (f <= hi)
    if int(m_core.sum()) < 8 or int(m_sheen.sum()) < 8:
        return 0.0, 0.0, 0.0

    band_e = P[m_band].mean(axis=0)
    peak_ref = float(np.percentile(band_e, 90))
    if peak_ref <= 1e-18:
        return 0.0, 0.0, 0.0
    live = band_e > (peak_ref * 10.0 ** (-35.0 / 10.0))
    if not live.any():
        return 0.0, 0.0, 0.0

    dt = hop / float(sr)
    a_sh = float(np.exp(-dt / 0.080))
    e_core = ss.lfilter([1.0 - a_sh], [1.0, -a_sh], P[m_core].mean(axis=0)).astype(np.float32)
    e_sheen = ss.lfilter([1.0 - a_sh], [1.0, -a_sh], P[m_sheen].mean(axis=0)).astype(np.float32)

    P_sh = np.maximum(P[m_sheen], 1e-20)
    flat_raw = np.exp(np.mean(np.log(P_sh), axis=0)) / np.maximum(np.mean(P_sh, axis=0), 1e-20)
    flat_s = ss.lfilter([1.0 - a_sh], [1.0, -a_sh], flat_raw).astype(np.float32)

    tilt_db = 10.0 * np.log10((e_sheen + 1e-20) / (e_core + 1e-20))
    sheen_ref = float(np.percentile(e_sheen, 95))
    sheen_live = live & (e_sheen > max(sheen_ref * 1e-3, peak_ref * 1e-4))
    hit = sheen_live & (tilt_db >= 3.0) & (flat_s >= 0.36)
    whole = float(np.mean(hit[live]))
    peak, at_s = _worst_window(hit, live, dt, win_s=15.0)
    return whole, peak, at_s


def sheen_profile(source) -> tuple[float, float, float]:
    """(whole_share, peak_15s_share, peak_at_s) of high-band (5-12.5 kHz)
    metallic sheen or flicker, reporting whichever signal dominates."""
    def make() -> tuple[float, float, float]:
        x = np.asarray(source.audio, dtype=np.float32)
        x = x[:, None] if x.ndim == 1 else x
        flk = _sheen_flicker_profile(x, source.sr)
        rgh = _sheen_roughness_profile(x, source.sr)
        shf = _sheen_shelf_profile(x, source.sr)
        return max((flk, rgh, shf), key=lambda t: (t[0], t[1]))
    return source._remember(("detect", "sheen_profile"), make)


def phasiness_profile(source) -> tuple[float, float, float]:
    """(whole_share, peak_15s_share, peak_at_s) of high-band (3-12 kHz)
    Side-channel phase-coherence collapse and comb chatter on decaying frames.

    Measures single-frame Side-share jump on falling vs rising bins (so clean
    wide stereo mixes keep contrast near zero, while phase-scrambled tails dump
    Mid energy into Side during decays) alongside severe Side narrowband comb
    spikes in decaying tails. Mono input returns (0, 0, 0)."""
    def make() -> tuple[float, float, float]:
        from scipy import signal as ss

        from ..repair.sheen import _log_power_floor_db

        sr = source.sr
        x = np.asarray(source.audio, dtype=np.float64)
        if x.ndim < 2 or x.shape[1] < 2:
            return 0.0, 0.0, 0.0
        hi = min(PHASINESS_BAND_HZ[1], 0.45 * sr)
        if hi <= PHASINESS_BAND_HZ[0] + 1000.0:
            return 0.0, 0.0, 0.0
        nper, hop = 2048, 512
        if x.shape[0] < nper * 4:
            return 0.0, 0.0, 0.0
        f = np.fft.rfftfreq(nper, 1.0 / sr)
        band = (f >= PHASINESS_BAND_HZ[0]) & (f <= hi)
        fb = f[band]
        if fb.size < 32:
            return 0.0, 0.0, 0.0
        dt = hop / float(sr)

        _, _, L = ss.stft(np.ascontiguousarray(x[:, 0]), fs=sr,
                          window="hann", nperseg=nper, noverlap=nper - hop)
        _, _, R = ss.stft(np.ascontiguousarray(x[:, 1]), fs=sr,
                          window="hann", nperseg=nper, noverlap=nper - hop)
        L, R = L[band], R[band]
        if L.shape[1] < 4:
            return 0.0, 0.0, 0.0
        pL = (L.real ** 2 + L.imag ** 2).astype(np.float32)
        pR = (R.real ** 2 + R.imag ** 2).astype(np.float32)
        pTot = pL + pR
        S = L - R
        pS = (S.real ** 2 + S.imag ** 2).astype(np.float32)
        s_share = pS / np.maximum(2.0 * pTot, 1e-20)

        band_e = pTot.mean(axis=0)
        peak_ref = float(np.percentile(band_e, 90))
        if peak_ref <= 1e-18:
            return 0.0, 0.0, 0.0
        live = band_e > (peak_ref * 10.0 ** (-35.0 / 10.0))

        mag = np.sqrt(pTot)
        falling = mag[:, 1:] < mag[:, :-1] * (10.0 ** (-0.5 / 20.0))
        rising = mag[:, 1:] >= mag[:, :-1] * (10.0 ** (0.2 / 20.0))
        s1 = s_share[:, 1:]
        fc = falling.sum(axis=0)
        rc = rising.sum(axis=0)
        valid = live[1:] & (fc >= 16) & (rc >= 16)
        if not valid.any():
            return 0.0, 0.0, 0.0

        m_fall = np.where(fc > 0, (s1 * falling).sum(axis=0) / np.maximum(fc, 1), 0.0)
        m_rise = np.where(rc > 0, (s1 * rising).sum(axis=0) / np.maximum(rc, 1), 0.0)
        jump = np.maximum(0.0, m_fall - m_rise)

        a_p = float(np.exp(-dt / 0.025))
        pS_sm = ss.lfilter([1.0 - a_p], [1.0, -a_p], pS, axis=1).astype(np.float32)
        pS_db = 10.0 * np.log10(np.maximum(pS_sm, 1e-20))
        s_floor = _log_power_floor_db(pS_sm, fb, half_oct_exp=0.30)
        s_ex = np.maximum(0.0, pS_db[:, 1:] - s_floor[:, 1:] - 5.5)
        tail_comb = np.where(
            fc > 0,
            (s_ex * falling * (s1 > 0.15)).sum(axis=0) / np.maximum(fc, 1),
            0.0,
        )

        hit = ((jump >= 0.155) | (tail_comb >= 0.22)) & valid
        whole = float(np.mean(hit[valid]))
        peak, at_s = _worst_window(hit, valid, dt, win_s=15.0)
        return whole, peak, at_s
    return source._remember(("detect", "phasiness_profile"), make)


def grain_windows(source):
    """Per 15 s stretch of the song: (centre_db, level_db, share), where
    share is the part of the centre's 4-8 kHz energy the Vocal grain fix's
    grain step takes, centre_db how much more of the 1-4 kHz energy sits in
    the centre than the sides (a lead vocal sits in the centre), and
    level_db the stretch's level against the song's loud parts."""
    from scipy import signal as ss

    from ..repair import vocal_grain as vg

    def make():
        sr = source.sr
        x = np.asarray(source.audio, dtype=np.float64)
        x = x[:, None] if x.ndim == 1 else x
        if x.shape[1] == 1:
            x = np.repeat(x, 2, axis=1)
        mid, side = x.mean(axis=1), (x[:, 0] - x[:, 1]) / 2.0
        if mid.size < vg.NPER:
            return []
        st = vg.steps(mid, sr)
        core = (st.f >= vg.BAND_HZ[0]) & (st.f <= vg.BAND_HZ[1])
        cb = core[st.band]
        P0 = st.power[core]
        before = P0 * st.g1[core] ** 2 * st.g2[cb] ** 2      # what the grain step works on
        e0 = P0.sum(axis=0)
        taken = (before * (1.0 - st.g3[cb] ** 2)).sum(axis=0)
        f = np.fft.rfftfreq(vg.NPER, 1.0 / sr)

        def power(sig):
            return np.abs(ss.stft(sig, fs=sr, nperseg=vg.NPER, noverlap=vg.NPER - vg.HOP)[2]) ** 2

        Pm, Ps = power(mid), power(side)
        n = min(Pm.shape[1], e0.size)
        e0, taken = e0[:n], taken[:n]
        vb = (f >= 1000.0) & (f <= 4000.0)
        em, es = Pm[vb, :n].sum(axis=0), Ps[vb, :n].sum(axis=0)
        per = int(round(GRAIN_WINDOW_S * sr / vg.HOP))
        loud = np.percentile(em, 90) + 1e-20
        out = []
        for k in range(0, n - per + 1, per):
            s = slice(k, k + per)
            out.append((float(10 * np.log10((em[s].sum() + 1e-20) / (es[s].sum() + 1e-20))),
                        float(10 * np.log10(em[s].mean() / loud + 1e-20)),
                        float(taken[s].sum() / (e0[s].sum() + 1e-20))))
        return out
    return source._remember(("detect", "grain_windows"), make)


def grain_db(windows) -> Optional[float]:
    """The song's grain score from its stretches: leave out the first and
    last and the quiet ones, keep the half where the voice is most in the
    centre, and take the middle share among them, as dB taken."""
    w = [x for x in windows[1:-1] if x[1] >= GRAIN_LOUD_DB]
    if not w:
        return None
    mid = float(np.median([x[0] for x in w]))
    shares = [x[2] for x in w if x[0] >= mid]
    share = float(np.median(shares))
    return -10.0 * float(np.log10(max(1e-6, 1.0 - share)))


def grain_peak(source) -> tuple[float, float]:
    """(worst_db, at_s) across loud centre-vocal 15 s stretches."""
    wins = grain_windows(source)
    if not wins:
        return 0.0, 0.0
    indexed = [(i, x) for i, x in enumerate(wins) if x[1] >= GRAIN_LOUD_DB]
    if not indexed:
        return 0.0, 0.0
    mid = float(np.median([x[0] for _, x in indexed]))
    vocal_wins = [(i, x) for i, x in indexed if x[0] >= mid]
    if not vocal_wins:
        vocal_wins = indexed
    best_i, best_x = max(vocal_wins, key=lambda pair: pair[1][2])
    db = -10.0 * float(np.log10(max(1e-6, 1.0 - best_x[2])))
    return round(db, 1), round(best_i * GRAIN_WINDOW_S, 1)


def grain(source) -> Reading:
    v = grain_db(grain_windows(source))
    if v is None or GRAIN_SOME_DB is None:
        return Reading(round(v or 0.0, 1), "dB", "")
    return Reading(round(v, 1), "dB", _level(v, GRAIN_SOME_DB, GRAIN_A_LOT_DB))


def sibilance(source) -> Reading:
    share = acting_share(source, "sibilance")
    return Reading(round(100 * share, 1), "%", _level(share, SIBILANCE_SOME, SIBILANCE_A_LOT))


def harshness(source) -> Reading:
    share = acting_share(source, "harshness")
    return Reading(round(100 * share, 1), "%", _level(share, HARSHNESS_SOME, HARSHNESS_A_LOT))


def shimmer(source) -> Reading:
    share = shimmer_profile(source)[0]
    return Reading(round(100 * share, 1), "%", _level(share, SHIMMER_SOME, SHIMMER_A_LOT))


def sheen(source) -> Reading:
    share = sheen_profile(source)[0]
    return Reading(round(100 * share, 1), "%", _level(share, SHEEN_SOME, SHEEN_A_LOT))


def phasiness(source) -> Reading:
    share = phasiness_profile(source)[0]
    return Reading(round(100 * share, 1), "%", _level(share, PHASINESS_SOME, PHASINESS_A_LOT))


# The slow detectors, in the order the job runs them, with what each
# finding says.
SLOW = (
    ("shimmer", shimmer, "Metallic shimmer wash rides in the mids ({v:.0f} % of the song)"),
    ("sheen", sheen, "Glassy sheen or fizz rides on the highs ({v:.0f} % of the song)"),
    ("phasiness", phasiness, "Swirly, phasey tails appear in the highs ({v:.0f} % of the song)"),
    ("grain", grain, "Sharp grain rides on the voice ({v:.1f} dB in 4-8 kHz)"),
    ("sibilance", sibilance, "Harsh \u201cs\u201d sounds stick out {v:.0f} % of the song"),
    ("harshness", harshness, "The 2-5 kHz range sticks out {v:.0f} % of the song"),
)


def slow(source, step: Optional[Callable[[str, float], None]] = None) -> Dict[str, Reading]:
    """Every slow detector's reading for the song. `step(card, fraction)`
    hears how far it has got and may raise to stop."""
    out: Dict[str, Reading] = {}
    for i, (card, fn, _) in enumerate(SLOW):
        if step is not None:
            step(card, i / len(SLOW))
        out[card] = fn(source)
    if step is not None:
        step("", 1.0)
    return out
