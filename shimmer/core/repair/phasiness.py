"""Side-channel phase & tail stabilizer: the Phasiness card's fix.

Targets inter-channel phase decorrelation and Side-channel comb chatter on
decaying reverb tails and cymbals across 2.5-12 kHz (tapered 2-14 kHz),
leaving the Mid channel bit-exact untouched and preserving clean stereo width.

How it works:
  1. Measures the song's own coherent stereo baseline on rising/attack bins
     (`s_base`, median single-frame Side share `|S|^2 / (0.5*(|L|^2+|R|^2))`
     on rising active bins). Genuinely wide clean stereo mixes are wide on
     attacks too, so their tail excess above `s_base` stays near zero.
  2. Computes per-bin phase-only L/R coherence `|E[u_LR]|` (where
     `u_LR = L*conj(R) / (|L|*|R|)`) so loud coherent attacks do not mask
     phase collapse in quieter exponentially decaying tails.
  3. On decaying tail bins (`fast < slow` causal envelope) where coherence
     drops below `COH_THR` and Side share jumps above `s_base` (phase loss
     dumping Mid into Side) or Side carries narrow comb spikes, applies gentle
     Side-only attenuation up to `MAX_CUT_DB` with causal attack/release and
     onset protection (< -60 dB pre-echo past 20 ms).

Mono inputs return the input array unchanged (bit-exact). Frames sit on a
sample-0 HOP grid so preview windows match full exports to better than -60 dB.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Optional, Tuple

import numpy as np
from scipy import ndimage as nd
from scipy import signal as ss

from .sheen import _causal_ar_smooth, _log_power_floor_db

NPER = 2048
HOP = 512
BAND_HZ = (2500.0, 12000.0)     # full phase-stabilizer band
FADE_HZ = (2000.0, 14000.0)     # smooth cosine taper edges

# Constants calibrated on 10 clean masters (2 in assets/reference/ and 8 in
# sources/distrokid-*.wav) via shimmer/perceptual.py (< 0.03 sones worst-case
# per-channel at Amount 100 %, 0.0000 mono) and shimmer/side_effects.py
# (< 0.20 dB worst-case stereo width change).
COH_THR = 0.60                  # phase-only L/R coherence ceiling for instability
SIDE_JUMP_THR = 0.16            # Side share jump above attack baseline in tails
SIDE_EXCESS_THR_DB = 6.5        # Side narrowband comb excess threshold in tails
MAX_CUT_DB = 4.5                # maximum Side-only attenuation at Amount 100 %

_COH_TAU_S = 0.025              # causal phase-only coherence smoothing
_FAST_ENV_S = 0.015             # short decay-tracking envelope
_SLOW_ENV_S = 0.140             # peak-hold release to detect decaying tails
_TAIL_DROP_DB = 2.0             # dB below peak-hold envelope to count as a decaying tail
_TAIL_SPAN_DB = 4.0             # dB span for full tail weight
_ATTACK_S = 0.018
_RELEASE_S = 0.060
_FREQ_SMOOTH_BINS = 3
_ACTIVE_FLOOR_DB = 45.0
_ONSET_JUMP_DB = 9.0


@dataclass(frozen=True, eq=False)
class Plan:
    """Whole-song Side-channel attenuation plan for Phasiness.

    first_bin  lowest STFT bin in the active taper band
    last_bin   one-past-highest STFT bin in the active taper band
    cut_side   per-bin Side attenuation in dB (<= 0) at Amount 100 %,
               [bins, frames] float16, or None for mono / short audio
    """
    first_bin: int = 0
    last_bin: int = 0
    cut_side: Optional[np.ndarray] = None


def _stft(sig: np.ndarray, sr: int) -> np.ndarray:
    return ss.stft(sig, fs=sr, window="hann", nperseg=NPER, noverlap=NPER - HOP,
                   boundary="zeros", padded=True)[2]


def _band_slice(sr: int) -> Tuple[int, int, np.ndarray, np.ndarray]:
    f = np.fft.rfftfreq(NPER, 1.0 / sr)
    hi_edge = min(FADE_HZ[1], 0.49 * sr)
    hi_core = min(BAND_HZ[1], hi_edge - 200.0)
    first = int(np.searchsorted(f, FADE_HZ[0]))
    last = int(np.searchsorted(f, hi_edge, side="right"))
    fb = f[first:last]
    if fb.size == 0:
        return first, last, fb, np.zeros(0, dtype=np.float32)
    up = np.clip((fb - FADE_HZ[0]) / max(BAND_HZ[0] - FADE_HZ[0], 1.0), 0.0, 1.0)
    down = np.clip((hi_edge - fb) / max(hi_edge - hi_core, 1.0), 0.0, 1.0)
    w_up = 0.5 - 0.5 * np.cos(np.pi * up)
    w_dn = 0.5 - 0.5 * np.cos(np.pi * down)
    taper = np.minimum(w_up, w_dn).astype(np.float32)
    return first, last, fb, taper


def _causal_peak_hold(x: np.ndarray, dt: float, release_s: float) -> np.ndarray:
    """Fast-attack, slow-release causal peak envelope along axis=1.

    Tracks hits instantly so decaying reverb/cymbal tails register immediately
    after an attack instead of waiting 100 ms for a slow EMA to catch up."""
    n_bins, n_frames = x.shape
    if n_frames == 0:
        return x.copy()
    a_rel = np.float32(np.exp(-dt / max(release_s, 1e-4)))
    out = np.empty_like(x, dtype=np.float32)
    env = np.zeros(n_bins, dtype=np.float32)
    for t in range(n_frames):
        cur = x[:, t]
        env = np.maximum(cur, env * a_rel)
        out[:, t] = env
    return out


def _causal_ema(x: np.ndarray, dt: float, tau_s: float) -> np.ndarray:
    a = float(np.exp(-dt / max(tau_s, 1e-4)))
    return ss.lfilter([1.0 - a], [1.0, -a], x, axis=1)


def plan(audio: np.ndarray, sr: int) -> Plan:
    """Compute the whole-song Side-channel phase-stabilizer plan."""
    a = np.asarray(audio, dtype=np.float64)
    if a.ndim < 2 or a.shape[1] < 2:
        return Plan()
    first, last, fb, taper = _band_slice(sr)
    if a.shape[0] < NPER or fb.size == 0:
        return Plan(first, last, None)

    L = _stft(a[:, 0], sr)[first:last]
    R = _stft(a[:, 1], sr)[first:last]
    n_bins, n_frames = L.shape
    if n_bins == 0 or n_frames == 0:
        return Plan(first, last, None)

    dt = HOP / float(sr)
    pL = (L.real ** 2 + L.imag ** 2).astype(np.float32)
    pR = (R.real ** 2 + R.imag ** 2).astype(np.float32)
    pTot = 0.5 * (pL + pR)

    # Silence gate and sharp-onset protection on total band power.
    band_e = pTot.mean(axis=0)
    peak_ref = float(np.percentile(band_e, 95))
    if peak_ref <= 1e-18:
        return Plan(first, last, None)
    live = band_e > peak_ref * (10.0 ** (-_ACTIVE_FLOOR_DB / 10.0))

    band_db = 10.0 * np.log10(band_e + 1e-20)
    onset = np.zeros(n_frames, dtype=bool)
    onset[0] = True
    if n_frames > 1:
        onset[1:] = (band_db[1:] - band_db[:-1]) > _ONSET_JUMP_DB

    # Phase-only causal L/R complex coherence: normalize L*conj(R) per frame
    # before smoothing so loud coherent attacks never mask quieter phasey tails.
    c_re = (L.real * R.real + L.imag * R.imag).astype(np.float32)
    c_im = (L.imag * R.real - L.real * R.imag).astype(np.float32)
    c_mag = np.sqrt(c_re ** 2 + c_im ** 2) + 1e-12
    u_re_sm = _causal_ema(c_re / c_mag, dt, _COH_TAU_S).astype(np.float32)
    u_im_sm = _causal_ema(c_im / c_mag, dt, _COH_TAU_S).astype(np.float32)
    coh = np.clip(np.sqrt(u_re_sm ** 2 + u_im_sm ** 2), 0.0, 1.0)

    # Decaying tail weight per bin: fast-attack / slow-release peak envelope vs
    # short-time energy so tails register immediately after an attack while
    # rising attacks have drop_db == 0 (untouched).
    e_fast = np.maximum(_causal_ema(pTot, dt, _FAST_ENV_S), 1e-20).astype(np.float32)
    e_peak = np.maximum(_causal_peak_hold(pTot, dt, _SLOW_ENV_S), 1e-20).astype(np.float32)
    drop_db = 10.0 * np.log10(e_peak / e_fast)
    tail_w = np.clip((drop_db - _TAIL_DROP_DB) / _TAIL_SPAN_DB, 0.0, 1.0).astype(np.float32)

    # Single-frame Side share per bin (0 = in-phase, 0.5 = random, 1 = out-of-phase),
    # normalized BEFORE causal smoothing so decays are never swamped by attacks.
    S = 0.5 * (L - R)
    pS = (S.real ** 2 + S.imag ** 2).astype(np.float32)
    s_raw = np.clip(pS / np.maximum(pTot, 1e-20), 0.0, 1.0)
    s_share = _causal_ema(s_raw, dt, _COH_TAU_S).astype(np.float32)

    # Song's coherent stereo baseline: median raw Side share on rising bins.
    if n_frames > 1:
        mag = np.sqrt(pTot)
        rising = np.zeros(pTot.shape, dtype=bool)
        rising[:, 1:] = (mag[:, 1:] >= mag[:, :-1] * (10.0 ** (0.2 / 20.0))) & live[None, 1:]
        rise_vals = s_raw[rising]
        s_base = float(np.median(rise_vals)) if rise_vals.size >= 32 else float(np.median(s_raw[:, live]))
    else:
        s_base = float(np.median(s_raw))

    side_jump = np.clip((s_share - s_base - SIDE_JUMP_THR) / 0.25, 0.0, 1.0).astype(np.float32)
    incoh = np.clip((COH_THR - coh) / max(COH_THR, 1e-6), 0.0, 1.0).astype(np.float32)

    # Narrowband Side comb spikes above critical-band power floor.
    pS_sm = np.maximum(_causal_ema(pS, dt, 0.025), 1e-20).astype(np.float32)
    pS_db = 10.0 * np.log10(pS_sm)
    s_floor = _log_power_floor_db(pS_sm, fb, half_oct_exp=0.28)
    spike_w = np.clip((pS_db - s_floor - SIDE_EXCESS_THR_DB) / 5.0, 0.0, 1.0).astype(np.float32)

    # Stabilize decaying tail bins where phase coherence collapses AND Side
    # jumps above the song's coherent attack baseline (or carries comb spikes).
    instab = np.clip(1.0 * side_jump + 0.65 * spike_w, 0.0, 1.0)
    drive = tail_w * incoh * instab

    raw_cut = (-MAX_CUT_DB * drive * taper[:, None]).astype(np.float32)
    raw_cut[:, (~live) | onset] = 0.0

    if _FREQ_SMOOTH_BINS > 1 and n_bins >= _FREQ_SMOOTH_BINS:
        raw_cut = nd.uniform_filter1d(raw_cut, size=_FREQ_SMOOTH_BINS, axis=0, mode="nearest")
        raw_cut *= taper[:, None]

    cut = _causal_ar_smooth(raw_cut, dt, _ATTACK_S, _RELEASE_S)
    cut[:, ~live] = 0.0
    cut = np.clip(cut, -MAX_CUT_DB, 0.0)
    return Plan(first, last, cut.astype(np.float16))


def _taken_side(side: np.ndarray, cut_db: np.ndarray, first: int, last: int,
                sr: int, amount: float, n: int, pad: int, k0: int) -> np.ndarray:
    seg = np.concatenate([np.zeros(pad), side]) if pad else side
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


def apply(x: np.ndarray, sr: int, p: Plan, amount: float, offset: int = 0) -> np.ndarray:
    """Stabilize high-band Side phase chatter at `amount` (0-1).

    Returns `x` untouched (bit-exact) for mono inputs, Amount 0, or empty plan.
    Mid channel is strictly unchanged.
    """
    a_in = np.asarray(x)
    if amount <= 0.0 or p.cut_side is None or a_in.ndim < 2 or a_in.shape[1] < 2 or a_in.shape[0] == 0:
        return x
    a = np.asarray(x, dtype=np.float64)
    n, off = a.shape[0], int(offset)
    pad = off % HOP
    k0 = (off - pad) // HOP
    side = 0.5 * (a[:, 0] - a[:, 1])
    rs = _taken_side(side, p.cut_side, p.first_bin, p.last_bin, sr, amount, n, pad, k0)
    out = a.copy()
    out[:, 0] -= rs
    out[:, 1] += rs
    return out


def summary(p: Plan, amount: float) -> Dict[str, Any]:
    return {
        "tool": "phase_stabilizer",
        "band_hz": [BAND_HZ[0], BAND_HZ[1]],
        "max_cut_db": round(MAX_CUT_DB * float(amount), 1),
        "amount": round(float(amount), 2),
    }
