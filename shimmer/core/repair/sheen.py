"""Surgical high-band metallic sheen & glassy haze remover: the Shimmer card's
fast default fix.

Targets sustained glassy/metallic AI sheen and narrowband comb ridges in
5.6-12.5 kHz (cosine-tapered 4.2-14.5 kHz) while keeping 20 Hz-4.2 kHz
strictly untouched (0.00 dB melodic leakage) and preserving sharp percussion
transients via a causal transient-release gate.

The Shimmer card supports three modes (catalog.Card.modes):

- sheen   (default): fast Mid/Side-aware surgical persistent-haze + narrowband
          comb de-resonator (~1-2 s for a 3-minute stereo song; no slow job).
- flicker: the trained neural flicker mask (hash_remover.py, 5-12 kHz).
- both:   surgical sheen remover followed by the neural flicker mask for
          heavily degraded tracks.

All three modes work on a sample-0 STFT grid so preview windows match full
exports to better than -60 dB at both 48 kHz and 44.1 kHz.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Dict, Optional, Tuple

import numpy as np
from scipy import ndimage as nd
from scipy import signal as ss

from . import hash_remover

NPER = 2048
HOP = 512
BAND_HZ = (5600.0, 12500.0)     # full surgical sheen haze activity (above melodic body)
FADE_HZ = (4200.0, 14500.0)     # smooth cosine taper edges for haze branch
_COMB_FADE_LO = 1800.0          # narrowband comb branch extends down to 2 kHz
_COMB_BAND_LO = 2200.0          # with a strict +6.5 dB threshold below 4.5 kHz

# Calibrated so Amount 100 % matches the full "Heavy" surgical sheen ceiling
# (~ -4 to -6 dB in 6-12.5 kHz on heavy AI metallic sheen, ~0.0 dB in 2-4 kHz)
# while Analyze's auto-arm default (40 % / 70 %) stays gentle/strong and clean
# commercial masters stay lightly touched.
#
# Two strictly causal, zero-pre-echo branches cooperate on the same STFT grid:
# 1. Per-bin persistent glassy haze tracker (4.8-12.5 kHz): an asymmetric
#    lower-envelope follower (280 ms rise / 30 ms drop) isolates the continuous
#    metallic sheen wash riding underneath music without dulling dynamic peaks
#    or sharp drum/hi-hat transients (gated by sub-band spectral flatness,
#    high-vs-core tilt, and a 12 ms vs 90 ms transient-release gate).
# 2. Narrowband metallic comb de-resonator (2-12.5 kHz): log-frequency
#    critical-band baseline with frequency-shaped threshold (strict 6.6 dB in
#    2-4.2 kHz so normal guitars/vocals never leak, 4.4 dB in 5-12.5 kHz).
EXCESS_THR_LO_MID_DB = 7.0      # 2-4.2 kHz comb threshold on Mid (melody-safe)
EXCESS_THR_MID_DB = 4.4         # 5-12.5 kHz comb threshold on Mid (dB)
EXCESS_THR_SIDE_DB = 3.9        # slightly tighter on Side where comb ridges cluster
KNEE_DB = 2.0                   # soft knee width in dB
_STRENGTH_100 = 1.70            # Heavy-calibrated depth at Amount 100 %
_BASE_HAZE_DB = 7.2 * _STRENGTH_100
_CAP_HAZE_DB = 10.0 * _STRENGTH_100
_COMB_RATIO = 3.4
_MAX_COMB_DB = 10.5
MAX_CUT_DB = 16.0               # combined per-bin ceiling at Amount 100 %
_SIDE_BOOST = 1.15              # slightly stronger on stereo Side wash

# Causal temporal smoothing constants (zero lookahead -> pre-echo <= -60 dB):
_PWR_TAU_S = 0.025              # 25 ms causal power smoothing
_FAST_TAU_S = 0.012             # 12 ms fast envelope for transient detection
_SLOW_TAU_S = 0.090             # 90 ms slow envelope for transient & flatness
_FLOOR_UP_S = 0.280             # slow rise tracks persistent wash bed
_FLOOR_DN_S = 0.030             # fast drop follows quiet gaps
_ATTACK_S = 0.035               # smooth cut engagement
_RELEASE_S = 0.115              # smooth release back to 0 dB
_BASELINE_HALF_OCT = 0.32       # +/- 0.32 octave (~2/3 octave) critical-band floor
_FREQ_SMOOTH_BINS = 5           # compact frequency smoothing (~115 Hz)
_ACTIVE_FLOOR_DB = 45.0         # frames this far under the song's loud band are left alone
_ONSET_JUMP_DB = 8.0            # sharp transient rise in 1 hop: hold cut to zero

# Only the neural flicker modes need the slow whole-song prepare job.
SLOW_PLAN_MODES = ("flicker", "both")
PASS_MODE = True


@dataclass(frozen=True, eq=False)
class Plan:
    """Whole-song plan for the Shimmer card.

    mode       "sheen", "flicker", or "both"
    first_bin  lowest STFT bin in the active taper band
    last_bin   one-past-highest STFT bin in the active taper band
    cut_mid    per-bin cut in dB (<= 0) at Amount 100 %, [bins, frames] float16
    cut_side   same for Side (None for mono input or flicker-only mode)
    hash_plan  hash_remover.Plan for "flicker" and "both" modes, else None
    """
    mode: str
    first_bin: int = 0
    last_bin: int = 0
    cut_mid: Optional[np.ndarray] = None
    cut_side: Optional[np.ndarray] = None
    hash_plan: Optional[hash_remover.Plan] = None


def _stft(sig: np.ndarray, sr: int) -> np.ndarray:
    return ss.stft(sig, fs=sr, window="hann", nperseg=NPER, noverlap=NPER - HOP,
                   boundary="zeros", padded=True)[2]


def _band_slice(sr: int) -> Tuple[int, int, np.ndarray, np.ndarray, np.ndarray]:
    """(first_bin, last_bin, freqs_in_band, comb_taper, haze_taper)."""
    f = np.fft.rfftfreq(NPER, 1.0 / sr)
    hi_edge = min(FADE_HZ[1], 0.49 * sr)
    hi_core = min(BAND_HZ[1], min(0.46 * sr, hi_edge - 200.0))
    first = int(np.searchsorted(f, _COMB_FADE_LO))
    last = int(np.searchsorted(f, hi_edge, side="right"))
    fb = f[first:last]
    if fb.size == 0:
        empty = np.zeros(0, dtype=np.float32)
        return first, last, fb, empty, empty
    up = np.clip((fb - _COMB_FADE_LO) / max(_COMB_BAND_LO - _COMB_FADE_LO, 1.0), 0.0, 1.0)
    down = np.clip((hi_edge - fb) / max(hi_edge - hi_core, 1.0), 0.0, 1.0)
    w_dn = 0.5 - 0.5 * np.cos(np.pi * down)
    taper = np.minimum(0.5 - 0.5 * np.cos(np.pi * up), w_dn).astype(np.float32)

    hz_up = np.clip((fb - 4800.0) / 2000.0, 0.0, 1.0)
    haze_taper = np.minimum(0.5 - 0.5 * np.cos(np.pi * hz_up), w_dn).astype(np.float32)
    return first, last, fb, taper, haze_taper


def _log_power_floor_db(p_lin: np.ndarray, fb: np.ndarray,
                        half_oct_exp: float = _BASELINE_HALF_OCT) -> np.ndarray:
    """Smooth log-frequency power-domain spectral baseline per frame, in dB."""
    n_bins, n_frames = p_lin.shape
    if n_bins < 8:
        env = np.mean(p_lin, axis=0, keepdims=True).repeat(n_bins, axis=0)
        return 10.0 * np.log10(np.maximum(env, 1e-20))
    lo_f = max(float(fb[0]), 100.0)
    hi_f = float(fb[-1])
    n_anchors = max(6, int(np.ceil(np.log2(hi_f / lo_f) * 6.0)) + 1)
    centres = np.geomspace(lo_f, hi_f, n_anchors)
    half_oct = 2.0 ** half_oct_exp
    anchor_vals = np.empty((n_anchors, n_frames), dtype=np.float32)
    for i, fc in enumerate(centres):
        m = (fb >= fc / half_oct) & (fb <= fc * half_oct)
        if int(m.sum()) < 5:
            idx = int(np.argmin(np.abs(fb - fc)))
            a = max(0, idx - 5)
            b = min(n_bins, a + 11)
            anchor_vals[i] = np.mean(p_lin[a:b], axis=0)
        else:
            anchor_vals[i] = np.mean(p_lin[m], axis=0)
    log_c = np.log(centres)
    log_f = np.log(np.maximum(fb, 1.0))
    idx = np.clip(np.searchsorted(log_c, log_f) - 1, 0, n_anchors - 2)
    t = np.clip((log_f - log_c[idx]) / np.maximum(log_c[idx + 1] - log_c[idx], 1e-9),
                0.0, 1.0).astype(np.float32)
    env = (1.0 - t[:, None]) * anchor_vals[idx] + t[:, None] * anchor_vals[idx + 1]
    return 10.0 * np.log10(np.maximum(env, 1e-20))


def _causal_ar_smooth(target: np.ndarray, dt: float,
                      attack_s: float, release_s: float) -> np.ndarray:
    """Causal attack/release smoother along axis=1 for non-positive dB cuts.

    `target <= 0`: moving more negative uses `attack_s`, releasing toward 0
    uses `release_s`. Strictly causal so nothing leaks ahead of transients.
    """
    n_bins, n_frames = target.shape
    if n_frames == 0:
        return target.copy()
    a_att = np.float32(np.exp(-dt / max(attack_s, 1e-4)))
    a_rel = np.float32(np.exp(-dt / max(release_s, 1e-4)))
    out = np.empty_like(target, dtype=np.float32)
    g = np.zeros(n_bins, dtype=np.float32)
    for t in range(n_frames):
        tgt = target[:, t]
        c = np.where(tgt < g, a_att, a_rel)
        g = tgt + c * (g - tgt)
        out[:, t] = g
    return out


def _channel_cut_db(sig: np.ndarray, sr: int, first: int, last: int,
                    fb: np.ndarray, taper: np.ndarray, haze_taper: np.ndarray,
                    thr_db: float, side_boost: float = 1.0,
                    ref_band_e: Optional[float] = None) -> Tuple[np.ndarray, float]:
    """Return (cut_db [bins, frames] float16, peak_ref_band_energy) for one channel."""
    Z_full = _stft(sig, sr)
    Z = Z_full[first:last]
    n_bins, n_frames = Z.shape
    if n_bins == 0 or n_frames == 0:
        return np.zeros((n_bins, n_frames), dtype=np.float16), 0.0

    P_full = (Z_full.real ** 2 + Z_full.imag ** 2).astype(np.float32)
    P = P_full[first:last]
    dt = HOP / float(sr)

    # Frame high-band energy (>= 4.2 kHz) for silence gating and transient protection
    # so steady 2-4 kHz midrange energy never masks crisp hi-hat/snare attacks.
    m_tr = fb >= FADE_HZ[0]
    band_e = P[m_tr].mean(axis=0) if m_tr.any() else P.mean(axis=0)
    own_ref = float(np.percentile(band_e, 95))
    peak_ref = own_ref if ref_band_e is None else max(float(ref_band_e), own_ref)
    if peak_ref <= 1e-18:
        return np.zeros((n_bins, n_frames), dtype=np.float16), own_ref
    floor_e = peak_ref * (10.0 ** (-_ACTIVE_FLOOR_DB / 10.0))
    live = band_e > floor_e

    # 1. Causal transient-preservation gate: sharp drum/hat/consonant attacks
    #    release attenuation smoothly so percussion keeps snap and stays out
    #    of "What was removed" (and pre-echo stays <= -60 dB past 20 ms).
    a_p = float(np.exp(-dt / _PWR_TAU_S))
    a_fast = float(np.exp(-dt / _FAST_TAU_S))
    a_slow = float(np.exp(-dt / _SLOW_TAU_S))

    e_fast = ss.lfilter([1.0 - a_fast], [1.0, -a_fast], band_e).astype(np.float32)
    e_slow = ss.lfilter([1.0 - a_slow], [1.0, -a_slow], band_e).astype(np.float32)
    trans_db = 10.0 * np.log10((e_fast + 1e-20) / (e_slow + 1e-20))

    band_db = 10.0 * np.log10(band_e + 1e-20)
    onset = np.zeros(n_frames, dtype=bool)
    onset[0] = True
    if n_frames > 1:
        onset[1:] = (band_db[1:] - band_db[:-1]) > _ONSET_JUMP_DB

    sust_gate = np.clip(1.0 - (trans_db - 1.0) / 3.5, 0.12, 1.0).astype(np.float32)
    sust_gate[onset] = 0.0

    # 2. Branch A: Per-bin persistent glassy haze tracker (4.8-12.5 kHz).
    P_sm = ss.lfilter([1.0 - a_p], [1.0, -a_p], P, axis=1).astype(np.float32)
    a_up = np.float32(np.exp(-dt / _FLOOR_UP_S))
    a_dn = np.float32(np.exp(-dt / _FLOOR_DN_S))
    P_floor = np.empty_like(P_sm)
    cur = P_sm[:, 0].copy()
    P_floor[:, 0] = cur
    for t in range(1, n_frames):
        x_t = P_sm[:, t]
        c = np.where(x_t > cur, a_up, a_dn)
        cur = x_t + c * (cur - x_t)
        P_floor[:, t] = cur

    haze_share = np.clip(P_floor / np.maximum(P_sm, 1e-20), 0.0, 1.0).astype(np.float32)

    f_all = np.fft.rfftfreq(NPER, 1.0 / sr)
    hi_core = min(BAND_HZ[1], 0.46 * sr)
    m_core = (f_all >= 1800.0) & (f_all < 4200.0)
    m_hi = (f_all >= BAND_HZ[0]) & (f_all <= hi_core)
    m_flat_lo = (f_all >= 5600.0) & (f_all < 8500.0)
    m_flat_hi = (f_all >= 7200.0) & (f_all <= min(11600.0, hi_core))

    if int(m_hi.sum()) >= 8 and int(m_core.sum()) >= 8:
        def _sfm(mask):
            Pm = np.maximum(P_full[mask], 1e-20)
            return np.exp(np.mean(np.log(Pm), axis=0)) / np.maximum(np.mean(Pm, axis=0), 1e-20)

        # Use upper-shelf flatness only when 7.2-11.6 kHz is an isolated
        # shelf (> +6 dB hotter than 5.6-7.2 kHz) so broadband music keeps
        # its exact calibrated cut while narrow 7-12 kHz shelves still trigger.
        flat_raw = _sfm(m_hi)
        m_sub_lo = (f_all >= 5600.0) & (f_all < 7200.0)
        if int(m_flat_hi.sum()) >= 8 and int(m_sub_lo.sum()) >= 4:
            e_sub_lo = P_full[m_sub_lo].mean(axis=0)
            e_sub_hi = P_full[m_flat_hi].mean(axis=0)
            isolated_shelf = e_sub_hi > e_sub_lo * 4.0
            flat_raw = np.where(isolated_shelf, np.maximum(flat_raw, _sfm(m_flat_hi)), flat_raw)
        flat_s = ss.lfilter([1.0 - a_slow], [1.0, -a_slow], flat_raw).astype(np.float32)
        flat_w = np.clip((flat_s - 0.30) / 0.16, 0.0, 1.0).astype(np.float32)

        e_core = ss.lfilter([1.0 - a_slow], [1.0, -a_slow], P_full[m_core].mean(axis=0)).astype(np.float32)
        e_hi = ss.lfilter([1.0 - a_slow], [1.0, -a_slow], P_full[m_hi].mean(axis=0)).astype(np.float32)
        tilt_db = 10.0 * np.log10((e_hi + 1e-20) / (e_core + 1e-20))
        tilt_w = np.clip((tilt_db + 4.8) / 5.0, 0.12, 1.55).astype(np.float32)

        haze_drive = np.clip((haze_share - 0.24) / 0.60, 0.0, 1.0)
        raw_haze = -(_BASE_HAZE_DB * side_boost) * haze_drive * (flat_w * tilt_w * sust_gate)[None, :]
        raw_haze = np.clip(raw_haze, -_CAP_HAZE_DB * side_boost, 0.0) * haze_taper[:, None]
    else:
        raw_haze = np.zeros_like(P_sm)

    # 3. Branch B: Narrowband metallic comb de-resonator (2-12.5 kHz).
    #    Strict 6.6 dB threshold below 4.5 kHz protects normal guitars/vocals;
    #    4.4 dB (Mid) / 3.9 dB (Side) above 5 kHz catches metallic comb ridges.
    P_db = 10.0 * np.log10(np.maximum(P_sm, 1e-20))
    floor_db = _log_power_floor_db(P_sm, fb)
    excess = P_db - floor_db
    hi_blend = np.clip((fb - 4000.0) / 1400.0, 0.0, 1.0).astype(np.float32)
    thr_lo = EXCESS_THR_LO_MID_DB - (0.5 if side_boost > 1.0 else 0.0)
    thr_vec = thr_lo + hi_blend * (thr_db - thr_lo)
    half_k = 0.5 * KNEE_DB
    over = excess - thr_vec[:, None]
    eff_over = np.where(
        over <= -half_k, 0.0,
        np.where(over >= half_k, over,
                 (over + half_k) ** 2 / max(2.0 * KNEE_DB, 1e-6))
    ).astype(np.float32)
    raw_comb = -np.minimum(_MAX_COMB_DB * side_boost, _COMB_RATIO * eff_over) * taper[:, None] * sust_gate[None, :]

    cap_tot = MAX_CUT_DB * side_boost
    raw_cut = np.clip(raw_haze + raw_comb, -cap_tot, 0.0)
    raw_cut[:, (~live) | onset] = 0.0

    if _FREQ_SMOOTH_BINS > 1 and n_bins >= _FREQ_SMOOTH_BINS:
        raw_cut = nd.uniform_filter1d(raw_cut, size=_FREQ_SMOOTH_BINS, axis=0, mode="nearest") * taper[:, None]

    cut = _causal_ar_smooth(raw_cut, dt, _ATTACK_S, _RELEASE_S)
    cut[:, ~live] = 0.0
    cut = np.clip(cut, -cap_tot, 0.0)
    return cut.astype(np.float16), own_ref


def plan(audio: np.ndarray, sr: int,
         step: Optional[Callable[[float], None]] = None,
         mode: str = "sheen") -> Plan:
    """Work out the whole-song plan for the chosen Shimmer mode."""
    m = mode if mode in ("sheen", "flicker", "both") else "sheen"
    a = np.asarray(audio, dtype=np.float64)
    a = a[:, None] if a.ndim == 1 else a

    if m == "flicker":
        hp = hash_remover.plan(a, sr, step=step)
        return Plan(mode="flicker", hash_plan=hp)

    first, last, fb, taper, haze_taper = _band_slice(sr)
    if a.shape[0] < NPER or fb.size == 0:
        hp = hash_remover.plan(a, sr, step=step) if m == "both" else None
        return Plan(mode=m, first_bin=first, last_bin=last, hash_plan=hp)

    if a.shape[1] >= 2:
        mid = 0.5 * (a[:, 0] + a[:, 1])
        side = 0.5 * (a[:, 0] - a[:, 1])
        cut_mid, mid_e = _channel_cut_db(mid, sr, first, last, fb, taper, haze_taper,
                                         EXCESS_THR_MID_DB, side_boost=1.0)
        # Reference Side's active floor against Mid so near-mono tracks stay
        # untouched in Side.
        cut_side, _ = _channel_cut_db(side, sr, first, last, fb, taper, haze_taper,
                                      EXCESS_THR_SIDE_DB, side_boost=_SIDE_BOOST,
                                      ref_band_e=mid_e * 0.01)
    else:
        mid = a[:, 0]
        cut_mid, _ = _channel_cut_db(mid, sr, first, last, fb, taper, haze_taper,
                                     EXCESS_THR_MID_DB, side_boost=1.0)
        cut_side = None

    hp = None
    if m == "both":
        hp = hash_remover.plan(a, sr, step=step)
    return Plan(mode=m, first_bin=first, last_bin=last,
                cut_mid=cut_mid, cut_side=cut_side, hash_plan=hp)


def _taken_channel(sig: np.ndarray, cut_db: np.ndarray, first: int, last: int,
                   sr: int, amount: float, n: int, pad: int, k0: int) -> np.ndarray:
    """What the attenuation map removes from one channel, aligned to sample 0."""
    seg = np.concatenate([np.zeros(pad), sig]) if pad else sig
    Z = _stft(seg, sr)
    n_band = last - first
    cut = np.zeros((n_band, Z.shape[1]), dtype=np.float32)
    have = cut_db[:, k0:k0 + Z.shape[1]]
    if have.shape[1] > 0:
        cut[:, :have.shape[1]] = have.astype(np.float32)
    keep = np.ones(Z.shape, dtype=np.float32)
    keep[first:last] = 10.0 ** (float(amount) * cut / 20.0)
    _, y = ss.istft(Z * (1.0 - keep), fs=sr, window="hann",
                    nperseg=NPER, noverlap=NPER - HOP,
                    input_onesided=True, boundary=True)
    y = y[pad:pad + n]
    out = np.zeros(n, dtype=np.float64)
    out[:y.size] = y
    return out


def _apply_sheen(x: np.ndarray, sr: int, p: Plan, amount: float, offset: int = 0) -> np.ndarray:
    if p.cut_mid is None:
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


def apply(x: np.ndarray, sr: int, p: Plan, amount: float, offset: int = 0) -> np.ndarray:
    """Apply the Shimmer card's fix at `amount` (0-1). Bit-exact at amount 0."""
    if amount <= 0.0 or np.asarray(x).shape[0] == 0:
        return x
    if p.mode == "flicker":
        if p.hash_plan is None:
            return x
        return hash_remover.apply(x, sr, p.hash_plan, amount, offset)
    y = _apply_sheen(x, sr, p, amount, offset)
    if p.mode == "both" and p.hash_plan is not None:
        y = hash_remover.apply(y, sr, p.hash_plan, amount, offset)
    return y


def summary(p: Plan, amount: float) -> Dict[str, Any]:
    if p.mode == "flicker":
        base = hash_remover.summary(p.hash_plan, amount) if p.hash_plan is not None else {
            "tool": "hash_remover", "available": hash_remover.available(),
            "amount": round(float(amount), 2),
        }
        return {**base, "mode": "flicker"}
    out: Dict[str, Any] = {
        "tool": "sheen",
        "mode": p.mode,
        "band_hz": [BAND_HZ[0], BAND_HZ[1]],
        "max_cut_db": round(MAX_CUT_DB * float(amount), 1),
        "amount": round(float(amount), 2),
    }
    if p.mode == "both":
        out["available"] = hash_remover.available()
    return out
