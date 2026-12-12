"""Surgical 1.0-4.5 kHz mid-band shimmer & vocoder wash remover: the Shimmer
card's core fix.

Targets sustained, phase-incoherent metallic "shhh" wash in Mid and
phase-decorrelated metallic swirl in Side across 1.0-4.5 kHz (cosine-tapered
0.75-5.6 kHz) while keeping < 750 Hz and > 5.6 kHz strictly untouched (0.00 dB
round-trip loss) and preserving:
  - Singing vocals (including vibrato) and harmonic instruments via a 3-frame
    (~32 ms) instantaneous-frequency phase stability tracker, local spectral
    flatness gate, and narrowband harmonic peak protection.
  - Crisp drum hits, guitar plucks, and vocal consonants via a percussive
    spectral/temporal median ratio and broadband onset hold.

Three ear-calibrated anchor curves (Gentle = 40 %, Strong = 70 %, Heavy = 100 %)
are computed once in plan() from shared STFT features (~1 s for a 3-minute
stereo song) and smoothly interpolated in apply() on a sample-0 STFT grid, so
windowed previews match full exports to better than -60 dB and Amount changes
require zero re-planning.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Dict, Optional, Tuple

import numpy as np
from scipy import ndimage as nd
from scipy import signal as ss

NPER = 2048
HOP = 512
BAND_HZ = (1000.0, 4500.0)
FADE_HZ = (750.0, 5600.0)
MAX_CUT_DB = 22.0               # Mid ceiling at Heavy (Amount 100 %)
MAX_SIDE_CUT_DB = 28.0          # Side ceiling at Heavy (Amount 100 %)

# Anchor positions matching the Gentle / Strong / Heavy quick-strength pills.
GENTLE_AMOUNT = 0.40
STRONG_AMOUNT = 0.70
HEAVY_AMOUNT = 1.00

_TIER_CFGS = (
    # Gentle (Amount 40 %)
    dict(
        amount=0.58, max_db_mid=9.0, max_db_side=14.0,
        sfm_lo=0.38, sfm_hi=0.72, ph_hi=0.79, ph_lo=0.42,
        prob_lo=0.14, prob_hi=0.68, decorr_thr=0.58,
    ),
    # Strong (Amount 70 %)
    dict(
        amount=0.85, max_db_mid=15.0, max_db_side=21.0,
        sfm_lo=0.35, sfm_hi=0.68, ph_hi=0.81, ph_lo=0.43,
        prob_lo=0.12, prob_hi=0.64, decorr_thr=0.61,
    ),
    # Heavy (Amount 100 %)
    dict(
        amount=1.00, max_db_mid=22.0, max_db_side=28.0,
        sfm_lo=0.32, sfm_hi=0.64, ph_hi=0.83, ph_lo=0.44,
        prob_lo=0.10, prob_hi=0.60, decorr_thr=0.64,
    ),
)

_ACTIVE_FLOOR_DB = 50.0


@dataclass(frozen=True, eq=False)
class Plan:
    """Whole-song plan for the Shimmer (1.0-4.5 kHz) card.

    first_bin / last_bin  STFT bin slice covering FADE_HZ
    cut_mid               (3, bins, frames) float16 attenuation in dB (<= 0)
                          for [gentle, strong, heavy]
    cut_side              same for Side (None for mono input)
    """
    first_bin: int = 0
    last_bin: int = 0
    cut_mid: Optional[np.ndarray] = None
    cut_side: Optional[np.ndarray] = None


def _smoothstep(x: np.ndarray, edge0: float, edge1: float) -> np.ndarray:
    t = np.clip((x - edge0) / max(edge1 - edge0, 1e-12), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _stft(sig: np.ndarray, sr: int) -> np.ndarray:
    return ss.stft(
        sig, fs=sr, window="hann", nperseg=NPER, noverlap=NPER - HOP,
        boundary="zeros", padded=True,
    )[2]


def _band_slice(sr: int) -> Tuple[int, int, np.ndarray, np.ndarray]:
    """(first_bin, last_bin, freqs_in_band, smooth_band_taper)."""
    f = np.fft.rfftfreq(NPER, 1.0 / sr)
    hi_edge = min(FADE_HZ[1], 0.49 * sr)
    hi_core = min(4400.0, max(BAND_HZ[0] + 200.0, hi_edge - 400.0))
    first = int(np.searchsorted(f, FADE_HZ[0]))
    last = int(np.searchsorted(f, hi_edge, side="right"))
    fb = f[first:last]
    if fb.size == 0:
        return first, last, fb, np.zeros(0, dtype=np.float32)
    w_lo = _smoothstep(fb, FADE_HZ[0], 1020.0)
    w_hi = 1.0 - _smoothstep(fb, hi_core, hi_edge)
    taper = (w_lo * w_hi).astype(np.float32)
    return first, last, fb, taper


def _channel_features(
    Z_full: np.ndarray,
    first: int,
    last: int,
    fb: np.ndarray,
) -> Dict[str, np.ndarray]:
    """Compute shared phase-stability, flatness, tonal & transient features once."""
    # Pad +/- 7 bins around [first:last] so median/uniform filters have real context
    pad_lo = max(0, first - 8)
    pad_hi = min(Z_full.shape[0], last + 8)
    Z_pad = Z_full[pad_lo:pad_hi]
    i0 = first - pad_lo
    i1 = i0 + (last - first)

    mag_pad = np.abs(Z_pad).astype(np.float64) + 1e-12
    pwr_pad = mag_pad * mag_pad
    log_p_pad = 10.0 * np.log10(pwr_pad + 1e-18)

    # 1. Vibrato-safe 3-frame temporal phase stability (~32 ms at 48 kHz)
    Z_b = Z_full[first:last]
    n_bins, n_frames = Z_b.shape
    if n_frames >= 3:
        dphi = np.angle(Z_b[:, 1:] * np.conj(Z_b[:, :-1]))
        ddphi = np.zeros((n_bins, n_frames), dtype=np.float64)
        ddphi[:, 2:] = dphi[:, 1:] - dphi[:, :-1]
        u_dd = np.exp(1j * ddphi)
        ph_stab = np.abs(
            nd.uniform_filter1d(u_dd.real, 3, axis=1)
            + 1j * nd.uniform_filter1d(u_dd.imag, 3, axis=1)
        )
    else:
        ph_stab = np.ones((n_bins, n_frames), dtype=np.float64)

    # 2. Local spectral flatness (7-bin ~164 Hz window)
    gm = np.exp(nd.uniform_filter1d(np.log(pwr_pad + 1e-18), 7, axis=0))[i0:i1]
    am = nd.uniform_filter1d(pwr_pad + 1e-18, 7, axis=0)[i0:i1]
    local_sfm = np.clip(gm / (am + 1e-18), 0.0, 1.0)

    # 3. Spectral peak protection (protect harmonic partials > +3.5..8 dB above continuum)
    freq_med_db = nd.median_filter(log_p_pad, size=(15, 1))[i0:i1]
    prom_db = log_p_pad[i0:i1] - freq_med_db
    tonal_protect = _smoothstep(prom_db, 3.5, 8.0) * _smoothstep(ph_stab, 0.45, 0.75)

    # 4. Transient / percussive protection
    time_med = nd.median_filter(mag_pad[i0:i1], size=(1, 15))
    freq_med_lin = nd.median_filter(mag_pad, size=(15, 1))[i0:i1]
    p_over_h = freq_med_lin / (time_med + 1e-12)
    is_perc_bin = _smoothstep(p_over_h, 1.15, 1.85)

    bm = (fb >= BAND_HZ[0]) & (fb <= BAND_HZ[1])
    pwr_b = pwr_pad[i0:i1]
    if np.any(bm):
        band_env = np.sqrt(np.mean(pwr_b[bm], axis=0)) + 1e-12
    else:
        band_env = np.sqrt(np.mean(pwr_b, axis=0)) + 1e-12
    band_slow = nd.uniform_filter1d(band_env, 12) + 1e-12
    onset = _smoothstep(band_env / band_slow, 1.35, 2.2)
    onset_hold = nd.maximum_filter1d(onset, size=5)
    trans_protect = np.maximum(is_perc_bin, 0.78 * onset_hold[None, :])

    # Active-frame gate: leave near-silent frames untouched
    band_e = np.mean(pwr_b[bm], axis=0) if np.any(bm) else np.mean(pwr_b, axis=0)
    peak_e = float(np.percentile(band_e, 95)) if band_e.size else 0.0
    live = band_e > max(peak_e * 10.0 ** (-_ACTIVE_FLOOR_DB / 10.0), 1e-18)

    return {
        "ph_stab": ph_stab,
        "local_sfm": local_sfm,
        "tonal_protect": tonal_protect,
        "trans_protect": trans_protect,
        "live": live,
        "band_e": band_e,
    }


def _tier_cuts(
    feats: Dict[str, np.ndarray],
    taper: np.ndarray,
    is_side: bool,
    coh: Optional[np.ndarray] = None,
    ref_band_e: Optional[np.ndarray] = None,
) -> np.ndarray:
    """Compute (3, n_bins, n_frames) float16 attenuation maps in dB (<= 0)."""
    ph_stab = feats["ph_stab"]
    local_sfm = feats["local_sfm"]
    tonal_protect = feats["tonal_protect"]
    trans_protect = feats["trans_protect"]
    live = feats["live"]
    if ref_band_e is not None:
        live = live & (feats["band_e"] > ref_band_e * 0.002)

    w_band = taper[:, None].astype(np.float64)
    n_bins, n_frames = ph_stab.shape
    out = np.zeros((3, n_bins, n_frames), dtype=np.float16)

    for idx, cfg in enumerate(_TIER_CFGS):
        incoh = _smoothstep(cfg["ph_hi"] - ph_stab, 0.0, cfg["ph_hi"] - cfg["ph_lo"])
        sfm_gate = _smoothstep(local_sfm, cfg["sfm_lo"], cfg["sfm_hi"])
        sust_incoh = nd.uniform_filter1d(incoh, 9, axis=1)

        if is_side:
            if coh is not None:
                decorr = _smoothstep(cfg["decorr_thr"] - coh, 0.0, 0.34)
                swirl = (
                    decorr
                    * _smoothstep(cfg["ph_hi"] + 0.04 - ph_stab, 0.0, 0.40)
                    * (0.40 + 0.60 * sfm_gate)
                )
            else:
                swirl = 0.0
            prob = np.maximum(sust_incoh * (0.35 + 0.65 * sfm_gate), 0.94 * swirl)
            prob = prob * (1.0 - 0.86 * tonal_protect) * (1.0 - 0.60 * trans_protect)
            max_db = cfg["max_db_side"]
        else:
            prob = (
                sust_incoh
                * sfm_gate
                * (1.0 - 0.94 * tonal_protect)
                * (1.0 - 0.88 * trans_protect)
            )
            prob = _smoothstep(prob, cfg["prob_lo"], cfg["prob_hi"])
            max_db = cfg["max_db_mid"]

        prob = nd.uniform_filter1d(prob, 3, axis=0)
        prob = nd.uniform_filter1d(prob, 5, axis=1)

        att_db = -cfg["amount"] * max_db * w_band * prob
        att_db[:, ~live] = 0.0
        out[idx] = np.clip(att_db, -max_db, 0.0).astype(np.float16)

    return out


def plan(
    audio: np.ndarray,
    sr: int,
    step: Optional[Callable[[float], None]] = None,
) -> Plan:
    """Work out the whole-song 1.0-4.5 kHz Shimmer plan once per song & rate."""
    a = np.asarray(audio, dtype=np.float64)
    a = a[:, None] if a.ndim == 1 else a
    first, last, fb, taper = _band_slice(sr)
    if a.shape[0] < NPER or fb.size == 0:
        return Plan(first_bin=first, last_bin=last)

    if a.shape[1] >= 2:
        ZL = _stft(a[:, 0], sr)
        ZR = _stft(a[:, 1], sr)
        ZM = 0.5 * (ZL + ZR)
        ZS = 0.5 * (ZL - ZR)

        cross = ZL[first:last] * np.conj(ZR[first:last])
        uc = cross / (np.abs(cross) + 1e-18)
        coh = np.abs(
            nd.uniform_filter1d(uc.real, 13, axis=1)
            + 1j * nd.uniform_filter1d(uc.imag, 13, axis=1)
        )

        feats_m = _channel_features(ZM, first, last, fb)
        cut_mid = _tier_cuts(feats_m, taper, is_side=False)
        if step is not None:
            step(0.55)
        feats_s = _channel_features(ZS, first, last, fb)
        cut_side = _tier_cuts(
            feats_s, taper, is_side=True, coh=coh, ref_band_e=feats_m["band_e"]
        )
    else:
        ZM = _stft(a[:, 0], sr)
        feats_m = _channel_features(ZM, first, last, fb)
        cut_mid = _tier_cuts(feats_m, taper, is_side=False)
        cut_side = None

    if step is not None:
        step(1.0)
    return Plan(first_bin=first, last_bin=last, cut_mid=cut_mid, cut_side=cut_side)


def _interp_cut(cuts: np.ndarray, amount: float, k0: int, n_frames: int) -> np.ndarray:
    """Interpolate (3, bins, total_frames) smoothly at `amount` (0..1)."""
    a = float(np.clip(amount, 0.0, 1.0))
    n_band = cuts.shape[1]
    out = np.zeros((n_band, n_frames), dtype=np.float32)
    sl = slice(k0, k0 + n_frames)
    c0 = cuts[0, :, sl]
    if c0.shape[1] == 0:
        return out
    m = c0.shape[1]
    if a <= GENTLE_AMOUNT:
        t = a / GENTLE_AMOUNT
        out[:, :m] = t * c0.astype(np.float32)
    elif a <= STRONG_AMOUNT:
        t = (a - GENTLE_AMOUNT) / (STRONG_AMOUNT - GENTLE_AMOUNT)
        c1 = cuts[1, :, sl].astype(np.float32)
        out[:, :m] = (1.0 - t) * c0.astype(np.float32) + t * c1
    else:
        t = (a - STRONG_AMOUNT) / (HEAVY_AMOUNT - STRONG_AMOUNT)
        c1 = cuts[1, :, sl].astype(np.float32)
        c2 = cuts[2, :, sl].astype(np.float32)
        out[:, :m] = (1.0 - t) * c1 + t * c2
    return out


def _taken_channel(
    sig: np.ndarray,
    cuts: np.ndarray,
    first: int,
    last: int,
    sr: int,
    amount: float,
    n: int,
    pad: int,
    k0: int,
) -> np.ndarray:
    """What the attenuation map removes from one channel, aligned to sample 0."""
    seg = np.concatenate([np.zeros(pad), sig]) if pad else sig
    Z = _stft(seg, sr)
    cut = _interp_cut(cuts, amount, k0, Z.shape[1])
    keep = np.ones(Z.shape, dtype=np.float32)
    keep[first:last] = 10.0 ** (cut / 20.0)
    _, y = ss.istft(
        Z * (1.0 - keep), fs=sr, window="hann",
        nperseg=NPER, noverlap=NPER - HOP,
        input_onesided=True, boundary=True,
    )
    y = y[pad:pad + n]
    out = np.zeros(n, dtype=np.float64)
    out[:y.size] = y
    return out


def apply(
    x: np.ndarray,
    sr: int,
    p: Plan,
    amount: float,
    offset: int = 0,
) -> np.ndarray:
    """Apply the Shimmer (1.0-4.5 kHz) fix at `amount` (0-1). Bit-exact at 0."""
    if amount <= 0.0 or p.cut_mid is None:
        return x
    a = np.asarray(x, dtype=np.float64)
    was_1d = a.ndim == 1
    a2 = a[:, None] if was_1d else a
    n, off = a2.shape[0], int(offset)
    if n == 0:
        return x
    pad = off % HOP
    k0 = (off - pad) // HOP
    if a2.shape[1] >= 2 and p.cut_side is not None:
        mid = 0.5 * (a2[:, 0] + a2[:, 1])
        side = 0.5 * (a2[:, 0] - a2[:, 1])
        rm = _taken_channel(mid, p.cut_mid, p.first_bin, p.last_bin, sr, amount, n, pad, k0)
        rs = _taken_channel(side, p.cut_side, p.first_bin, p.last_bin, sr, amount, n, pad, k0)
        out = a2.copy()
        out[:, 0] -= rm + rs
        out[:, 1] -= rm - rs
        return out
    rm = _taken_channel(a2[:, 0], p.cut_mid, p.first_bin, p.last_bin, sr, amount, n, pad, k0)
    y = a2.copy()
    y[:, 0] -= rm
    return y[:, 0] if was_1d else y


def summary(p: Plan, amount: float) -> Dict[str, Any]:
    a = float(np.clip(amount, 0.0, 1.0))
    if a <= GENTLE_AMOUNT:
        max_cut = 9.0 * 0.58 * (a / GENTLE_AMOUNT)
    elif a <= STRONG_AMOUNT:
        t = (a - GENTLE_AMOUNT) / (STRONG_AMOUNT - GENTLE_AMOUNT)
        max_cut = (1.0 - t) * (9.0 * 0.58) + t * (15.0 * 0.85)
    else:
        t = (a - STRONG_AMOUNT) / (HEAVY_AMOUNT - STRONG_AMOUNT)
        max_cut = (1.0 - t) * (15.0 * 0.85) + t * MAX_CUT_DB
    return {
        "tool": "mid_shimmer",
        "band_hz": [BAND_HZ[0], BAND_HZ[1]],
        "max_cut_db": round(max_cut, 1),
        "amount": round(a, 2),
    }
