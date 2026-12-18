"""One loudness meter and one true-peak meter.

The old engine had seven spectrum measures and a true-peak meter that read a
mono mix, so it under-read peaks whenever the channels differed
(docs/ARCHITECTURE.md §10). Everything that reports or limits a level reads
it from here: the limiter, the report and the release check.

- loudness: integrated loudness, ITU-R BS.1770 with its gating, by the
  reference implementation (pyloudnorm).
- true_peak_db: the louder channel, oversampled 8x. BS.1770 asks for at
  least 4x. At 4x the old limiter's -1.0 dBTP read -0.78 at 16x, so this
  meter reads at 8x, within 0.1 dB of 16x.
"""
from __future__ import annotations

import numpy as np
from scipy.signal import resample_poly

OVERSAMPLE = 8
_BLOCK = 1 << 16          # input samples per block, so memory stays small
_PAD = 256                # extra input samples on each side of a block


def _channels(x: np.ndarray) -> np.ndarray:
    a = np.asarray(x, dtype=np.float64)
    return a[:, None] if a.ndim == 1 else a


def loudness(x: np.ndarray, sr: int) -> float:
    """Integrated loudness in LUFS. -inf for silence, or for audio shorter
    than one 400 ms gating block."""
    import pyloudnorm as pyln
    a = _channels(x)
    if a.shape[0] < int(0.4 * sr) or not np.any(a):
        return float("-inf")
    return float(pyln.Meter(int(sr)).integrated_loudness(a))


def _oversampled_peak(ch: np.ndarray, factor: int) -> float:
    """Peak of one channel after oversampling, block by block. Each block is
    upsampled with some context either side, and only its own span is kept,
    so blocks join seamlessly."""
    n = len(ch)
    peak = 0.0
    for s in range(0, n, _BLOCK):
        e = min(n, s + _BLOCK)
        a, b = max(0, s - _PAD), min(n, e + _PAD)
        up = resample_poly(ch[a:b], factor, 1)
        lo = (s - a) * factor
        peak = max(peak, float(np.max(np.abs(up[lo:lo + (e - s) * factor]))))
    return peak


def true_peak_db(x: np.ndarray, sr: int) -> float:
    """True peak of the louder channel, in dBTP. -inf for silence."""
    a = _channels(x)
    if a.shape[0] == 0:
        return float("-inf")
    peak = float(np.max(np.abs(a)))                 # never below the sample peak
    for c in range(a.shape[1]):
        peak = max(peak, _oversampled_peak(a[:, c], OVERSAMPLE))
    return float(20.0 * np.log10(peak)) if peak > 0 else float("-inf")


def sample_peak_db(x: np.ndarray) -> float:
    """Sample peak of the louder channel, in dBFS. -inf for silence."""
    peak = float(np.max(np.abs(_channels(x)))) if np.size(x) else 0.0
    return float(20.0 * np.log10(peak)) if peak > 0 else float("-inf")


def short_term_max_with_time(x: np.ndarray, sr: int, win_s: float = 3.0,
                             hop_s: float = 0.1) -> tuple[float, float]:
    """Return (max_short_term_lufs, start_time_s) for the loudest 3 s window
    (EBU R128 / BS.1770 K-weighted). `start_time_s` is 0.0 for short clips."""
    import pyloudnorm as pyln

    a = _channels(x)
    n = a.shape[0]
    win = max(1, int(round(win_s * sr)))
    if n < int(0.4 * sr) or not np.any(a):
        return float("-inf"), 0.0
    meter = pyln.Meter(int(sr))
    # Apply the exact K-weighting biquad stages from pyloudnorm
    filt = a.copy()
    for _name, f in meter._filters.items():
        for ch in range(filt.shape[1]):
            filt[:, ch] = f.apply_filter(filt[:, ch])
    # BS.1770 channel weights: 1.0 for L/R/C (first 3), 1.41 for surrounds
    n_ch = filt.shape[1]
    ch_w = np.ones(n_ch, dtype=np.float64)
    if n_ch >= 5:
        ch_w[3:5] = 1.41
    pwr = np.sum((filt ** 2) * ch_w[None, :], axis=1)
    if n <= win:
        mean_p = float(np.mean(pwr))
        lufs_v = float(-0.691 + 10.0 * np.log10(mean_p)) if mean_p > 1e-18 else float("-inf")
        return lufs_v, 0.0
    hop = max(1, int(round(hop_s * sr)))
    csum = np.concatenate([[0.0], np.cumsum(pwr)])
    starts = np.arange(0, n - win + 1, hop)
    means = (csum[starts + win] - csum[starts]) / float(win)
    best_idx = int(np.argmax(means))
    best = float(means[best_idx])
    lufs_v = float(-0.691 + 10.0 * np.log10(best)) if best > 1e-18 else float("-inf")
    return lufs_v, float(starts[best_idx] / float(sr))


def short_term_max_lufs(x: np.ndarray, sr: int, win_s: float = 3.0,
                        hop_s: float = 0.1) -> float:
    """Maximum 3-second short-term K-weighted loudness (LUFS-S max, EBU R128)."""
    lufs_v, _ = short_term_max_with_time(x, sr, win_s=win_s, hop_s=hop_s)
    return lufs_v


def loudness_health(integrated_lufs: float, short_term_max: float,
                    true_peak: float, leveler_gr_db: float = 0.0,
                    shaper_gr_db: float = 0.0,
                    limiter_gr_db: float = 0.0, *,
                    loudest_at_s: float | None = None,
                    sub_excess_db: float | None = None,
                    recommended_lufs: float | None = None) -> dict:
    """Summarize dynamic punch, limiter stress, root cause, and smart
    song-specific loudness recommendation for the Loudness Health UI."""
    plr = (float(true_peak) - float(integrated_lufs)) if (
        np.isfinite(true_peak) and np.isfinite(integrated_lufs)
    ) else 0.0
    lev = abs(float(leveler_gr_db or 0.0))
    shp = abs(float(shaper_gr_db or 0.0))
    lim = abs(float(limiter_gr_db or 0.0))
    total_gr = round(lev + shp + lim, 1)
    sub_heavy = bool(sub_excess_db is not None and float(sub_excess_db) >= 3.5)

    # Smooth 0..100 stress meter fill (0-45 clean, 46-74 pushed, 75-100 crushed)
    gr_pct = float(np.clip(total_gr / 8.5 * 100.0, 0.0, 100.0))
    plr_pct = float(np.clip((11.5 - plr) / 6.0 * 100.0, 0.0, 100.0)) if plr > 0.0 else 0.0
    stress_pct = int(round(max(gr_pct, plr_pct)))

    rec_str = f"−{abs(float(recommended_lufs)):.1f} LUFS" if recommended_lufs is not None else "Balanced (−11 LUFS)"
    cur_lufs = float(integrated_lufs) if np.isfinite(integrated_lufs) else None
    wants_easier = (
        recommended_lufs is not None
        and cur_lufs is not None
        and float(recommended_lufs) <= cur_lufs - 0.35
    )

    if total_gr >= 6.5 or (plr > 0.0 and plr < 6.5):
        stress = "crushed"
        if sub_heavy and wants_easier:
            cause = "both"
            headline = "Peaks are getting squashed"
            note = (f"Heavy sub-bass and a hot target are making the limiter cut {total_gr:.1f} dB "
                    f"on the chorus. Try cutting sub-bass or easing back to {rec_str}.")
        elif sub_heavy:
            cause = "sub_choking"
            headline = "Sub-bass is choking the limiter"
            note = (f"Deep rumble below 60 Hz is making the limiter cut {total_gr:.1f} dB on the chorus. "
                    "Cut sub-bass below 35 Hz to get punch back.")
        else:
            cause = "target_too_hot"
            headline = "Peaks are getting squashed"
            note = (
                f"The limiter is cutting {total_gr:.1f} dB on the loudest chorus, which can flatten drums. "
                + (f"This song's punchy sweet spot is {rec_str}." if wants_easier
                   else "Try cutting sub-bass below 35 Hz or listening to the chorus.")
            )
    elif total_gr >= 3.8 or (plr > 0.0 and plr < 8.0):
        stress = "pushed"
        if sub_heavy:
            cause = "sub_choking"
            headline = "Loud — watch the low end"
            note = (
                f"The limiter is working moderately ({total_gr:.1f} dB cut) and sub-bass is heavy. "
                + (f"Listen to the chorus, or ease back to {rec_str} for extra punch." if wants_easier
                   else "Cut sub-bass below 35 Hz or listen to the chorus.")
            )
        else:
            cause = "target_too_hot"
            headline = "Loud, with moderate limiting"
            note = (
                f"Competitive volume with {total_gr:.1f} dB peak cut — "
                + (f"listen to the chorus to be sure, or ease back to {rec_str} for more punch." if wants_easier
                   else "listen to the chorus to make sure drums still feel punchy.")
            )
    else:
        stress = "clean"
        cause = "sub_choking" if sub_heavy else "clean"
        headline = "Open headroom and punch"
        note = (
            f"Peaks stay open ({total_gr:.1f} dB cut). Sub-bass is a little heavy below 60 Hz if you want tighter lows."
            if sub_heavy
            else f"Peaks stay open ({total_gr:.1f} dB cut) — drums and vocals keep their punch."
        )

    out = {
        "integrated_lufs": round(float(integrated_lufs), 1) if np.isfinite(integrated_lufs) else None,
        "short_term_max_lufs": round(float(short_term_max), 1) if np.isfinite(short_term_max) else None,
        "loudest_at_s": round(float(loudest_at_s), 1) if (loudest_at_s is not None and np.isfinite(loudest_at_s)) else None,
        "true_peak_dbtp": round(float(true_peak), 2) if np.isfinite(true_peak) else None,
        "plr_db": round(plr, 1) if plr > 0.0 else None,
        "leveler_gr_db": round(-lev, 1),
        "shaper_gr_db": round(-shp, 1),
        "limiter_gr_db": round(-lim, 1),
        "total_peak_gr_db": total_gr,
        "stress": stress,
        "stress_pct": stress_pct,
        "cause": cause,
        "headline": headline,
        "stress_note": note,
        "recommended_lufs": round(float(recommended_lufs), 1) if recommended_lufs is not None else None,
    }
    if sub_excess_db is not None:
        out["sub_excess_db"] = round(float(sub_excess_db), 1)
        out["sub_heavy"] = sub_heavy
    return out
