# End-to-End Signal Verification Contract (Internal Technical Brief)

> **Audience:** Shimmer engineers and AI coding agents. This document is an
> internal verification spec, not end-user Help copy.

This brief defines the invariants that connect **AI Fingerprint Shield**
cleaning, **Live Preview**, **Final Export (`Processed`)**, **Removed
audition (`Key 3`)**, and **Spectrogram single-signal soloing** so there are
zero silent gaps between what Shimmer reports, what the user hears during
audition, and what lands in the exported master.

---

## 1. The 4-Point End-to-End Verification Contract

Any change to `shimmer/core/analyze/comb.py`, `shimmer/core/repair/comb.py`,
`shimmer/core/render.py`, `shimmer/api/comb.py`, `shimmer/api/render.py`, or
`static/js/visualizer.js` MUST uphold all four invariants:

### Invariant 1 — Exact Conservation (`Original == Cleaned + Removed`)
- In `shimmer/core/render.py` (`render(..., with_removed=True)`), the Stage-2
  residual is always computed by exact sample subtraction in `float64` before
  casting to `float32`:
  ```python
  removed = (np.asarray(seg[start - a:end - a], dtype=np.float64)
             - np.asarray(fixed[start - a:end - a], dtype=np.float64)).astype(np.float32)
  ```
- **Target tolerance:** `max |Original - (Cleaned + Removed)| <= 1e-6`
  (observed on real 48 kHz tracks: `~1.9e-9`, `-174 dB`).
- **Rule:** Never synthesize or re-estimate `Removed` from a separate filter
  bank or second pass. Every sample subtracted from `Original` during Stage 2
  must be identical to what lands in `Removed`.

### Invariant 2 — Post-Master Survival (`Processed` Stays Clean)
- Mastering stages (Tone EQ, Tilt, Glue, Tape Saturation, 25 Hz High-Pass,
  Peak Shaper, True-Peak Limiter) run *after* Stage-2 cleanup.
- **Verification requirement:** Every detected AI grid tooth and off-grid
  whistle must remain suppressed near the local spectral floor (`<= +1.5 dB`
  excess, typically `-1.0` to `+0.1 dB`) in the **post-mastered** `Processed`
  audio — not only right after `clean_comb()`.
- **Preview / Export parity:** Both `POST /api/preview` and `POST /api/process`
  call the exact same `core.render(...)` function with the same lead-in / tail
  settling window (`LEAD_IN_S = 1.0`, `TAIL_S = 0.5`).
- **Mid-only air guard (`shimmer/core/master/tone.py`):** When AI Fingerprint
  Shield cleaned an AI-flagged track (`ai_shield_active=True`), positive Tone
  EQ / Tilt boosts above `4 kHz` are restricted to **Mid only** (`Side <= 0 dB`)
  so mastering loudness and air never re-exaggerate stereo high-band artifacts.
  On non-AI tracks (`ai_shield_active=False`), behavior is unchanged (`0.000 dB`
  difference).

### Invariant 3 — Scope Distinction (`Monitor -> Removed` vs Spectrogram Solo)
Engineers and AI agents debugging "why does `Removed` sound different from
clicking a Spectrogram tag?" must check the scope difference first:

| Audition Surface | Source Signal | Scope | Gain / Normalization |
|---|---|---|---|
| **Monitor → Removed (`Key 3`)** | `Rendered.removed` (`Original - Fixed`, Stage 2) | **Combined sum** of *all* active Stage-2 fixes (AI Fingerprint Shield + Fixed tones + any active broadband cards such as Shimmer, High Sheen, Sibilance, Harshness) | Shipped **unboosted** from server; client Web Audio `GainNode` applies up to `+24 dB`, strictly peak-capped at `0.95` (`-0.45 dBFS`) |
| **Spectrogram Click-Tag Solo** | `GET /api/session/{session_id}/comb-signal/{idx}` (`isolate_removed_signal`) | **One single** AI Fingerprint Shield frequency band (`±12–28 Hz` Tukey FFT slice) extracted from `Original - CombCleaned` | Ear-safe normalized server-side to `-24 dBFS` RMS / `-10.5 dBFS` peak (up to `+42 dB`), `>= 25 dB` cross-tag rejection (typical `~148 dB` purity) |
| **AI Detector Isolated Signals** | `POST /api/comb-audition` | Same per-signal isolation from `Original - CombCleaned` | Same ear-safe normalization |

- **Why a user may hear broadband audio in `Key 3`:** If Sibilance, High Sheen,
  or Shimmer cards are active alongside AI Fingerprint Shield, their broadband
  energy sits `15–25 dB` louder than surgical comb notches inside the combined
  `Removed` buffer, masking the thin whistle tones. Clicking a Spectrogram tag
  isolates each AI tone independently without broadband masking.

### Invariant 4 — Audibility Parity Without Baking Gain Into Exports
- When *only* AI Fingerprint Shield is active, surgical comb + off-grid whistle
  notches remove very narrow spikes, so raw `Original - Fixed` typically sits
  around `-43` to `-46 dBFS` RMS (peak `-27` to `-30 dBFS`).
- **Never bake boost into disk exports:** `core.export(...)` writes `removed`
  at unity gain (`0 dB` boost) so downloaded diff files preserve exact
  mathematical subtraction against `Original`.
- **Client-side monitoring boost (`static/js/visualizer.js`):**
  - `REMOVED_BOOST_DB = 24` raises Shield-only `Removed` playback into the
    `-19` to `-22 dBFS` RMS range so removed AI tones are clearly audible on
    `Key 3` (comparable to Spectrogram solo loudness).
  - `safeRemovedBoostDb(buf)` clamps boost to
    `clamp(0, 24, 20 * log10(0.95 / peak))` across **all three** playback paths:
    1. Loop preview (`prev.removedBoostDb`)
    2. Progressive full-song stream (`stream.removedBoostDb`, taking the
       minimum safe gain across loaded chunks)
    3. Post-export full file playback (`fullRemovedBoostDb`, initialized
       conservatively at `14 dB` and updated immediately when the decoded
       buffer finishes loading)

---

## 2. Signal Flow Map

```
Original audio (sess.source / file)
  │
  ├─► Stage 2 Fixes (core.render):
  │     Fixed tones ─► AI Fingerprint Shield (comb_clean) ─► Broadband cards
  │     │
  │     ├─► fixed ──► Stage 3–6 (Tone w/ Mid-only air guard >4kHz, EQ, Glue, Tape, Limiter)
  │     │               └──► Processed (Live Preview & Final Export)
  │     │
  │     └─► removed = seg - fixed  (exact float64 subtraction, unboosted on disk)
  │                     └──► Monitor -> Removed (Key 3, client-side peak-capped +24 dB)
  │
  └─► Spectrogram Tag Solo (GET /api/session/{id}/comb-signal/{idx}):
        comb_diff = Original - clean_comb(Original)
        ──► isolate_removed_signal(comb_diff, target_hz, half_bw_hz)
        ──► Ear-safe normalized mono/stereo WAV (single frequency only)
```

---

## 3. Clean-Audio Protection & Safety Floor

- **Bit-exact bypass on non-AI recordings:** `detect_comb()` requires all four
  detector gates to pass before `clean_comb()` activates. On clean human studio
  recordings, `clean_comb()` returns the original buffer (`out is x`),
  `ai_shield_active` stays `False`, and zero notches or air guards are applied.
- **Off-grid whistle repair guard:** `_collect_offgrid_whistles_stereo()` in
  `shimmer/core/analyze/comb.py` is repair-only — it never triggers detection
  on its own and runs only after a track passes all four primary AI comb gates.
  Real 12-TET musical pitches are protected by `_cents_off_12tet()` and narrow
  FWHM / harmonic-dominance checks.
- **Perceptual damage check:** Every change to comb/whistle repair must keep
  BS.1387 perceptual damage (`measure_damage`) near zero (`< 0.08 sones` added
  or missing on reference AI tracks, `0.000` on clean tracks).

---

## 4. Regression & Audit Commands

Run these before shipping any change touching cleanup, rendering, or audition:

```powershell
# Core comb/whistle removal, 12-TET preservation, Mid-only air guard, bypass
.venv\Scripts\python.exe -m pytest tests/core/test_core_comb.py tests/core/test_core_notch_guard.py -v

# Session per-frequency Spectrogram solo isolation (>= 25 dB separation)
.venv\Scripts\python.exe -m pytest tests/api/test_comb_routes.py -v

# Privacy & line-ending hygiene
.venv\Scripts\python.exe -m pytest tests/test_privacy.py -v
```

When auditing a real audio track manually, verify all four checkpoints:
1. `max |Original - (Cleaned + Removed)| < 1e-6`
2. Each Spectrogram tag drops to `<= +1.5 dB` excess after Shield *and* after
   full mastering (`Processed`)
3. Each Spectrogram solo endpoint peaks at the exact clicked `hz` with high
   stop-band purity (`>= 25 dB` separation from sibling tags)
4. Clean human reference tracks return `bypass=True` (`0` edits)
