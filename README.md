<div align="center">

# Shimmer

### by [The Treq](https://treqmusic.com/)

**Clean up AI music artifacts. Then master for release.**

*A free, offline mastering studio built for tracks made with Suno, Udio, and other AI music tools.*

[![Release v2.8.1](https://img.shields.io/badge/Release-v2.8.1-38bdf8.svg)](https://github.com/henricksmedia/shimmer/releases/tag/v2.8.1)
[![CI](https://github.com/henricksmedia/shimmer/actions/workflows/ci.yml/badge.svg)](https://github.com/henricksmedia/shimmer/actions/workflows/ci.yml)
[![License: Shimmer License](https://img.shields.io/badge/License-Shimmer%20License-f5a524.svg)](LICENSE)
[![Python 3.11+](https://img.shields.io/badge/Python-3.11%2B-3776ab.svg)](https://www.python.org/)
[![Runs locally](https://img.shields.io/badge/Runs-100%25%20locally-4ade80.svg)](#your-music-stays-on-your-computer)

<br><br>

<img src="assets/screenshots/shimmer-home.png" alt="Shimmer mastering studio: Hero Stage waveform and spectrogram above the 3-zone signal-order board with AI Fingerprint Shield, Mastering Styles, and Loudness & Export" width="100%">

</div>

---

## The problem

You generate a track and it sounds great — until you really listen.

There's a thin, fizzy sizzle riding on top of the cymbals. The vocals have a
glassy, plastic sheen. High-pitched generator carrier tones hide up above
4–16 kHz. Turn it up on good speakers and it gets worse.

That noise is a **generation artifact**. AI music models build audio in ways
that leave behind hidden vocoder spikes, hiss, flicker, and metallic ringing.
It is not in your melody, your mix, or your performance. It was added by the
model.

Normal mastering tools can't fix it. They treat that noise as part of your
music, so they compress it, brighten it, and make it **louder**.

## What Shimmer does

Shimmer is a full-canvas **3-Zone Mastering Studio** that runs in exact signal
order — fix first, shape second, master last:

1. **Zone 1 · Cleanup** — **AI Sweep** scans your track automatically, arms
   **AI Fingerprint Shield** when hidden generator tones are present, and flags
   only the real artifacts it hears (Midrange Shimmer, High Sheen, Phasiness,
   Vocal grain, Sibilance, Harshness, Fixed tones, Low-mid build-up).
2. **Zone 2 · How should it sound?** — Pick one of **8 Mastering Styles**,
   dial in **Tone Tilt**, open the **12-Band Parametric EQ** with mastering
   presets, or match a **Reference Track** — protected by automatic
   **AI High-End Protection** so mastering never amplifies artifacts back up.
3. **Zone 3 · Loudness & Export** — Set your loudness target (or fine-tune
   **Custom LUFS**), let the **Smart Loudness Advisor** find your loudest clean
   sweet spot, edit tags cleanly, and export release-ready files with automatic
   **Release Check** and **Seed JSON** archives.

---

## What's New in 2.8 (The Complete 2.4 → 2.8 Studio Transformation)

Between `2.4` and `2.8`, Shimmer evolved from a single-column card checklist
into a complete offline mastering studio with end-to-end AI fingerprint removal,
real-time visual verification, and DAW-grade editing:

- **Rebuilt 3-Zone Master Studio & Resizable Hero Stage.** Full-canvas layout
  with a drag-resizable **Hero Stage** (**Waveform**, **AI Sweep**, **Trim &
  Fades**, **Spectrogram**, **Both**, **What Changed**) above three
  signal-order zones (**1. Cleanup**, **2. How should it sound?**, **3. Loudness
  & Export**), an **Interactive Guided Tour** (`Ctrl+K`), an always-reachable
  top-bar **Clean & Master** button, and a 1-click **native Desktop App icon**
  (`Settings` or `Create Desktop Icon.bat`).
- **AI Fingerprint Shield & Local AI Detector.** A dedicated **AI Detector**
  tab scans single tracks, albums, or targeted release subfolders (`Only inside
  folder`, e.g. `distribute`) 100% locally with a 4-gate detector — zero
  uploads, zero rate limits. Removes both primary-grid comb tones and off-grid
  high-pitched AI whistles while auto-bypassing bit-exact on clean human
  recordings. Unified glowing Shield branding runs across Zone 1, the live
  Master export modal, and the final **Verified Clean** export receipt, plus
  3 safe batch clean-only save modes (`_AI_Cleaned`, atomic update-in-place
  with `_originals\` archive, or `_cleaned`) and a **Before → After Cleanup
  Report**.
- **Spectrogram AI Signals Overlay & Continuous Click-to-Solo.** Upgraded
  `2048`-pt Spectrogram with a log-frequency ruler, track-aware horizontal
  laser lines, human-audible-first frequency tags (coral on Original, emerald
  `✓` on Processed, cyan on Removed), and **continuous click-to-solo** synced
  with the Transport playhead, clock, `Space` play/pause, and click-to-seek
  directly on the Master canvas (and inside AI Detector A/B), paired with an
  upgraded peak-safe `+24 dB` **3 Removed** audition monitor.
- **Smarter Cleanup & AI High-End Protection.** Split shimmer removal into
  **Midrange Shimmer (`1–4.5 kHz`)** + **High Sheen (`5–12.5 kHz`)**, added a
  **Phasiness (`2.5–12 kHz`)** phase stabilizer, one-click **Gentle / Strong /
  Heavy** strength pills, a **Smart AI Cleanup** macro bar (`Off / Light / Auto
  / Strong` + `Try N suggested`), and **AI High-End Protection**: automatic
  **Mid-only air guard (`> 4 kHz`)** on AI-flagged tracks, cleanup-aware Tone
  EQ, and 1-click **Safe Air**.
- **8 Mastering Styles, Dual-Stage Limiter & Smart Loudness Advisor.**
  Choose from **Standard Polish**, **Warm Analog**, **Crisp & Punchy**,
  **Vocal Clarity**, **Wide Cinematic**, **Transparent**, **Match Reference**
  (with live **Key `4` Reference A/B** & **Match Ref LUFS**), and **No
  Mastering**. Backed by a dual-stage program-dependent true-peak limiter,
  **Custom LUFS (`−16` to `−6`)**, Genre Loudness Ranges, and Zone 3's
  **Smart Loudness Advisor** (`Ease back to −X.X LUFS`, `Cut sub-bass`,
  `Hear chorus`, `Undo`).
- **3×–5× Faster Full-Song Live Audition & Studio 12-Band EQ Launch Card.**
  Streams your **full processed song** automatically with whole-song stage
  caching, a 1.5-second edit grace window, non-blocking ambient screen shimmer
  + top-center status HUD, and 0 ms live **Trim & Fades**, **Tone Tilt**, and
  **12-Band Parametric EQ** — launched from a glowing **Studio EQ Launch Card**
  with a **live mini frequency-curve scope** right in Zone 2, featuring 24
  goal-first dual-audience presets (**Vocals & Clarity** at the top, plain
  English + exact `[Hz / dB / Q]` specs), **30-step Undo & Redo** (`Ctrl+Z` /
  `Ctrl+Y`), **Stack** mode, and **My Presets**.
- **DAW-Grade Trim & Fades, Lossless Tag Editor & Persistent Workflow.**
  Color-coded Head/Tail Trim Studio with click-to-play, drag-to-loop, 25-step
  Undo (`Ctrl+Z`), level-dip snap pins, and opt-in Auto-Start/Auto-End; a
  **Lossless Tag & Rename Editor** (zero re-encoding, batch rename, inline Done
  Banner fix); automatic **AI generator tag stripping**; **Recipe Seeds
  (`#a3f9c21b`) + Seed JSON archives**; auto-saved **Master Drafts**; and
  **Review Queue (`.json`)** with automatic Save-Back.
- **Release Master Card, Export Destination Control & Studio Polish.** Finish
  every master with a bespoke **Release Master Card** showcasing your track
  title, artist, album, track #, year, genre, embedded tag proof, clickable
  `#seed` copy, and Studio Lacquer Disc emblem. Pick where finished masters go
  right above **Clean & Master** (**Save to**: `Ask when ready`, `Browser
  Downloads (auto)`, recent folders, or **Choose a folder…**, plus finish-line
  **Save to folder…** → **Show in folder**), backed by a **Global Single-Audio
  Lock** across all 5 players, **Two-Tier plain-English + Technical
  Diagnostics** error cards, an in-app **Help → Mastering styles** guide, live
  **version + build number** in the sidebar and launcher console, bespoke
  Shimmer vector glyphs, and a toggleable **Signature Shimmer Sonic Logo**
  (`Settings → Sound`).

Full release history and sound measurements: [CHANGELOG.md](CHANGELOG.md) and
[docs/SOUND-CHANGES.md](docs/SOUND-CHANGES.md).

---

## Hear exactly what you're removing

This is the part most cleanup tools don't give you.

Shimmer lets you listen to **up to four synced decks**, switching instantly
with the number keys while the song plays:

| Key | Track | What you hear |
|:---:|-------|---------------|
| `1` | **Original** | Your untouched upload |
| `2` | **Processed** | Cleaned, shaped, and mastered |
| `3` | **Removed** | *Only what Stage 2 cleanup took out* — safely boosted (up to `+24 dB`, peak-capped) for monitoring only |
| `4` | **Reference** | Your loaded reference track (when using **Match Reference**), loudness-matched for instant comparison |

**`3` Removed** is your built-in safety check: it should sound like hiss, fizz,
high-pitched whistles, or harsh `"s"` sounds — not vocals or snare hits. Want
to hear one single removed AI frequency by itself? Switch the Hero Stage to
**Spectrogram** (or click **`Spectrogram ↗`** on the Shield card) and click
any frequency tag (`8.0 kHz`, `14.8 kHz`, etc.) to solo that exact tone
in-place.

Out of the box, **2 Processed** plays at its true mastered loudness. Whenever
you want to judge tone without volume fooling your ears, tick
**Loudness-matched A/B** — it turns down the louder side for monitoring only
(e.g. `Processed −3.4 dB`) and never touches your export.

<p align="center">
<img src="assets/screenshots/shimmer-spectrogram.png" alt="Shimmer Spectrogram AI Signals overlay: 2048-point FFT spectrogram with left-edge log frequency ruler, laser lines, and clickable right-edge frequency tags" width="100%">
</p>

---

## Quick start

New to Shimmer, or to mastering? Follow the step-by-step [Getting started guide](docs/GETTING-STARTED.md),
or click **Tour** (`Ctrl+K`) inside the app for an interactive walkthrough.

### Windows

1. **[Download the latest release](https://github.com/henricksmedia/shimmer/releases/latest)**
   → grab `Source code (zip)`, then unzip it somewhere permanent (not your
   Downloads folder).
2. **Double-click `start.bat`** (or run `Create Desktop Icon.bat` — or click
   **Add Shimmer icon to Desktop** in **Settings** — to pin a native Shimmer
   shortcut to your Desktop).
3. **Wait.** Your browser opens on its own when Shimmer is ready. Drop a
   track in and go.

**What happens on that first launch:** Shimmer needs a free helper called
[uv](https://docs.astral.sh/uv/) to install itself. If you don't have it,
`start.bat` offers to install it for you — just press Enter. It then builds
its own private Python environment and downloads the audio libraries
(up to 200 MB). After an update, it installs again if the list of
libraries changed.

Budget **5–10 minutes for the first run**. After that, Shimmer starts in a
few seconds. Nothing is installed system-wide. The app's libraries go in a
`.venv` folder next to the app, and deleting the Shimmer folder removes
them. Your saved settings and recipes are kept in `%APPDATA%\Shimmer`.

> Windows may warn you about running a downloaded file. Click **More info →
> Run anyway**. You can read every line of `start.bat` in a text editor
> first — it's plain text with a comment on each step.

### macOS / Linux

```bash
git clone https://github.com/henricksmedia/shimmer.git
cd shimmer
./start.sh
```

(Or download the [latest release](https://github.com/henricksmedia/shimmer/releases/latest),
unzip, and run `./start.sh` from that folder.)

That's it. `start.sh` does the same thing as the Windows launcher: it sets up
[uv](https://docs.astral.sh/uv/) if you don't have it (asking first), builds a
private environment, installs the audio libraries, then opens your browser
once the server is actually ready.

Same expectation as Windows — **5–10 minutes the first time**, seconds after
that. The libraries go in a `.venv` folder next to the app; delete the
Shimmer folder to uninstall. Saved settings are in `~/.config/shimmer`.

<details>
<summary>Prefer to do it by hand?</summary>

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python -m uvicorn shimmer.server:app --port 7860
```

Then open <http://localhost:7860>.
</details>

Everything works the same as on Windows, with two differences worth knowing:

- **Stem separation runs on the CPU.** GPU acceleration currently looks for
  an NVIDIA card, so on Apple Silicon the Remix tab still works — it's just
  slower. Results are cached per track, so you only wait once.
- **The Batch tab's "Browse…" buttons need Tk.** Most Python installs include
  it. If the picker doesn't open, type or paste the folder path into the box
  instead — that works everywhere. (Homebrew users: `brew install python-tk`.)

Windows is the most-tested platform simply because that's what it was built
on. If you hit a macOS or Linux issue,
[please open an issue](https://github.com/henricksmedia/shimmer/issues) — bug
reports from other platforms are genuinely useful.

### Updating from an earlier version

Get 2.8.1 the same way you installed Shimmer (a new release zip, or `git pull`
in your clone), then launch it as before.

- **A git clone keeps itself up to date.** `start.bat` and `start.sh` check
  GitHub each time they start, and move a clone on `main` forward to the newest
  release. They leave a clone alone when it has unsaved changes or no network,
  and a zip download is never touched. To try a branch without that, use
  `start-test.bat` (or `start-test.sh`): it runs that copy as it is, on port
  7870, with its own settings.
- **The libraries update themselves** whenever dependencies change.
- **Your saved settings, drafts, recipes, and stem cache carry over.**

### One optional extra

WAV, FLAC, and OGG work right away. MP3 and M4A also need
[ffmpeg](https://ffmpeg.org/):

| | |
|---|---|
| Windows | `winget install ffmpeg` |
| macOS | `brew install ffmpeg` |
| Linux | `apt install ffmpeg` |

### If something goes wrong

- **"uv was not found"** → say yes to the install prompt, or install it
  yourself (`winget install --id=astral-sh.uv -e` on Windows,
  `brew install uv` on macOS), then launch again.
- **The window closes instantly** → open a terminal in the Shimmer folder and
  run the launcher from there so you can read the error.
- **macOS: "permission denied"** → run `chmod +x start.sh`, then `./start.sh`
  again. Or just run `bash start.sh`.
- **An error card pops up in the app** → read the plain-English fix first, or
  expand **Technical details → Copy details** to paste into an issue or AI
  troubleshooting chat.
- **Still stuck?** [Open an issue](https://github.com/henricksmedia/shimmer/issues)
  and paste what the error or terminal window says.

---

## Your first master, in 3 steps

**1. Drop your track in.** WAV, MP3, FLAC, OGG, or M4A. Every new track starts
clean and neutral (or offers a 1-click **Restore Settings / Restore Draft**
banner if you've worked on it before).

**2. Let AI Sweep scan, then audition live.** **AI Sweep** runs automatically:
- Arms **AI Fingerprint Shield** if hidden generator frequencies are present
  (showing the detected frequencies on Zone 1 and on the **Spectrogram**).
- Arms any clear artifact fixes in **Zone 1 · Cleanup**, surfaces optional
  borderline spots in **Worth a quick listen** with exact timestamps and
  1-click **Jump & try**, and proposes a clean **Suggested EQ**.
- **Full-song Live Audition** streams in the background automatically — press
  `1`, `2`, `3` anytime to compare **Original**, **Processed**, and
  **Removed** while dialing in **Zone 2 · How should it sound?** and
  **Zone 3 · Loudness & Export** (with **Smart Loudness Advisor**).

**3. Click Clean & Master.** A cancelable progress modal tracks every stage
live (including the **AI Fingerprint Shield** spectrum sweep when active),
plays the Shimmer completion chime when done, and finishes on the **Download**
step with:
- **Verified Clean** before → after AI Fingerprint Shield receipt
- **What changed** chart, loudness / true peak / PLR / correlation metrics, and
  streaming platform playback predictions (Spotify, Apple Music, YouTube, etc.)
- **Release check** verdict ("Ready to upload" or exact items to review)
- **Edit title / rename** lossless quick fix + saved **Recipe Seed** JSON

<p align="center">
<img src="assets/screenshots/shimmer-final-modal.png" alt="Shimmer Master Ready modal: unified AI Fingerprint Shield Verified Clean card with before-and-after flattened spectrum, cleared frequency chips, active fix summary, loudness and true-peak receipt, and download actions" width="92%">
</p>

---

## What's inside

### Zone 1 · Cleanup — AI Fingerprint Shield & 9 targeted tools

AI Sweep arms only what it measures; cards AI Sweep picked glow cyan, cards
you added glow amber, and mild optional hints appear as dashed purple chips
with jump timestamps. Every active fix offers **Gentle (40%)**, **Strong
(70%)**, and **Heavy (100%)** pills alongside a fine-tune slider and the
**Smart AI Cleanup** (`Off / Light / Auto / Strong` + `Try N suggested`) bar.

| Tool | What it targets | Engine | Notes |
|---|---|---|---|
| **AI Fingerprint Shield** | Hidden `800 Hz–20.2 kHz` vocoder comb grids & off-grid high-pitched whistles | 4-gate detector + `q85` surgical comb/whistle cleaner | On by default; **bit-exact bypass** on clean human recordings |
| **Shimmer** (`1–4.5 kHz`) | Metallic `"shhh"` midrange wash & swirl on vocals, guitars, synths | Phase-incoherent spectral cleaner | Protects vocal vibrato & drum attacks |
| **High Sheen** (`5–12.5 kHz`) | Glassy top-end cymbal fizz, comb ridges, neural flicker | High-band spectral de-noise | Non-overlapping with Midrange Shimmer |
| **Phasiness** (`2.5–12 kHz`) | Watery, warbly Side-channel reverb tail chatter | Side-channel phase stabilizer | Leaves center vocal/kick untouched |
| **Vocal grain** | Grainy hiss riding on the center voice (`4–8 kHz`) | Voice de-noise | Tuned for lead vocal clarity |
| **Fixed tones** | Steady whistles or whines across the song | Surgical notch filter | Deduplicated with AI Fingerprint Shield |
| **Sibilance** | Harsh, spitty `"s"` and `"sh"` sounds (`4.5–10 kHz`) | Dynamic de-esser | Full in Mid, half in Side; up to 6.5 dB |
| **Harshness** | Piercing upper mids (`2–5 kHz`) | Dynamic EQ | Cuts only when upper mids spike |
| **Low-mid build-up** | Muddy, boxy warmth (`200–500 Hz`) | Dynamic EQ | Cuts only when low-mids pile up |

Every fix's maximum strength is bounded by measurement (`<= 0.10` sones on a
BS.1387 hearing model on clean audio — see [docs/STEP6-FIXES.md](docs/STEP6-FIXES.md)
and [docs/DETECTORS.md](docs/DETECTORS.md)).

### Zone 2 · How should it sound? — 8 Mastering Styles, EQ & AI High-End Protection

- **8 Mastering Styles (Pick by Scenario):**

  | What your track needs | Pick this style | What it does under the hood |
  |---|---|---|
  | **Lift buried vocals** without making cymbals harsh | **Vocal Clarity** | **Mid-only EQ** cuts boxy low-mids (`−0.8 dB @ 300 Hz`) and lifts center vocal presence (`+1.2 dB @ 3 kHz`) while keeping stereo sides clean; gentler `1.3:1` mid compression lets the voice breathe. (Need `> +2 dB` separation? Lift the **Vocals** stem in **Remix** first.) |
  | **Balanced all-around master** for most tracks | **Standard Polish** | Gentle Tone EQ, 3-band **multiband** + `1.8:1` **glue bus** (`150 Hz` sidechain HPF so kick/bass don't pump), `30%` oversampled **tape saturation** (`> 120 Hz`), and tight mono bass. |
  | **Soften thin or brittle digital highs** | **Warm Analog** | Richer `55%` **harmonic tape drive** and deeper `2.0:1` glue compression to thicken mids and round off sharp treble. |
  | **Add drum snap & punch** | **Crisp & Punchy** | Slower `45 ms` **transient attack** lets kick and snare punch through before compression clamps down, plus tighter mono bass (`< 130 Hz`) and cleaner `18%` tape drive. |
  | **Open up a narrow or boxed-in mix** | **Wide Cinematic** | **Mid/Side stereo widening** (`+1.8 dB` body width) with a **phase-correlation guard** so mono playback stays solid, plus gentle `1.5:1` dynamics for swells. |
  | **Keep your exact mix dynamics** | **Transparent** | **Tone EQ** + **true-peak limiter** only — zero compression, tape color, or stereo widening. |
  | **Match a pro commercial track** | **Match Reference** | Shapes your **tonal curve** toward any loaded reference track (`±3 dB` safe cap), with optional glue/tape, **Match Ref LUFS**, and live **Key `4` Reference A/B**. |
  | **Cleanup only** (exporting for a DAW or engineer) | **No Mastering** | Runs Zone 1 cleanup, AI Fingerprint Shield, Trim & Fades, and manual EQ only; preserves original volume. |
- **AI High-End Protection & Safe Air:** Whenever AI Fingerprint Shield cleans
  an AI-flagged track, Shimmer automatically keeps positive Tone EQ / Tilt
  boosts above `4 kHz` in **Mid only** (`Stereo Side <= 0 dB`), guards
  Auto-Pick from pushing into `Bright`, and warns inline if manual EQ or
  `Bright` tilt risks lifting high-band artifacts — with 1-click **Safe Air**
  (and **Undo**).
- **12-Band Parametric EQ & Suggested EQ:** Open the centered EQ studio modal
  from Zone 2's prominent **Studio EQ Launch Card** (with a **live mini
  frequency-curve scope** showing your real curve, active band count, and
  preset name at a glance) or the matching `12-Band EQ` header button. Drag
  points at 0 ms live latency, scroll to adjust Q, double-click to add/remove
  bands, pick from 24 goal-first dual-audience presets (**Vocals & Clarity**
  first — *Brighter, clearer vocals*, *Vocal forward*, *Fuller vocals & mids*,
  *Silky top-end air* — plus Corrective, Mastering, and Genre presets showing
  both plain-English outcome and exact `[Hz / dB / Q]` specs), stack presets,
  save **My Presets**, or apply **Suggested EQ** moves planned per genre
  family.

### Zone 3 · Loudness & Export — Dual-Stage Limiter & Smart Loudness Advisor

- **Loudness Targets + Custom LUFS:** Pick **Commercial (`−9 LUFS`)**,
  **Balanced (`−11 LUFS`)**, or **Streaming standard (`−14 LUFS`)**, or dial in
  any **Custom LUFS (`−16` to `−6`)** with **Pop / Rock**, **Hip-Hop**, and
  **EDM** range guides.
- **Dual-Stage Program-Dependent True-Peak Limiter:** A 25 Hz linear low-cut
  flows into a smooth sustained leveler, a 4× oversampled linked peak shaper,
  and an 8× oversampled dual-release brickwall limiter (`+16 dB` cleaner
  bass+vocal distortion under heavy push).
- **Smart Loudness Advisor:** Reads each song's loudest chorus (`LUFS-S max`),
  total gain reduction, and dynamic punch (`PLR`) to show a live **Punchy /
  Loud / Squashed** verdict — plus 1-click **Ease back to −X.X LUFS** (lowers
  your Fine target to the loudest `0.5 LUFS` step where drums stay punchy),
  **Cut sub-bass (`35 Hz`)** when bloated sub-bass chokes the limiter, **Hear
  chorus**, and **Undo**.
- **Save-To Destination Control:** Choose **`Ask when ready`** (preview the
  final export receipt first, then save where you want), **`Browser Downloads
  (auto)`**, a remembered recent folder, or **`Choose a folder…`** directly
  above **Clean & Master** (synced with **Settings → Downloads**). At the
  finish line, click **`Save to folder…`** to copy directly to any folder on
  disk without overwriting existing files, then **`Show in folder`**.

#### Export formats

| Format | Details | True-peak ceiling |
|---|---|---|
| WAV 24-bit (default) | Your song's own sample rate | −1.0 dBTP |
| WAV 16-bit 44.1 kHz | The release copy, with TPDF dither | −1.0 dBTP |
| FLAC | 24-bit | −1.0 dBTP |
| FLAC 16-bit 44.1 kHz | Same audio as 16-bit WAV, about half the size | −1.0 dBTP |
| MP3 | 320 kbps, 48 kHz max | −2.0 dBTP |
| OGG Vorbis | Quality 0.8 | −2.0 dBTP |
| M4A (AAC) | 256 kbps | −2.0 dBTP |

Every 16-bit export gets TPDF dither, and every lossy export (MP3, OGG, M4A)
is decoded and checked after encoding so codec overshoot never exceeds the
true-peak ceiling.

### Trim & Fades Studio

Switch the Hero Stage to **Trim & Fades** for color-coded **Head · Fade In**
(teal) and **Tail · Fade Out** (amber) editing with a collapsible Whole Song
navigator, live playheads on both waveforms, single-click anywhere to play
from that millisecond, click-and-drag to loop any section live, 25-step Undo
(`Ctrl+Z`), level-dip snap pins, 10 ms micro-fades on hard cuts, and strictly
opt-in **Auto-Start / Auto-End** silence/glitch detection.

### Local AI Detector Tab

Scan individual files, albums, or targeted release subfolders (`Only inside
folder`, e.g. `distribute`) 100% locally. Select rows with checkboxes, inspect
each track with inline **`1` Original · `2` Cleaned · `3` Removed** A/B and
clickable per-frequency solo chips, clean past mastered tracks *without*
re-mastering using 3 safe save modes (`_AI_Cleaned`, atomic update-in-place
with `_originals\` backup archive, or `_cleaned`), and review/copy the
**Before → After Cleanup Report**.

### Lossless Tag & Rename Editor, Recipe Seeds & Review Queue

- **Lossless Tag & Rename Editor:** Edit Title, Track #, Artist, Album, Year,
  Genre, ISRC, and `01 - Title` filenames on finished WAV, FLAC, MP3, OGG, and
  M4A files in-place with **zero audio re-encoding** (accessible from the left
  menu or directly from the export Done Banner).
- **Automatic Generator-Tag Stripping:** Strips third-party AI generator
  comments from exported audio tags by default (opt-in keep switch in
  **Settings**).
- **Recipe Seeds (`#a3f9c21b`), Seed JSON Archives & Auto-Saved Drafts:** Every
  export saves its complete recipe in `%APPDATA%\Shimmer\recipes\` and
  `<save_folder>\_Shimmer_Seeds\`; pre-export edits auto-save as restorable
  drafts so you never lose work if you close a tab.
- **Review Queue (`.json`):** Step through an entire album track by track in
  the Master tab with per-track pre-armed fixes, hotspot jumps, checkmarks, and
  automatic Save-Back to disk.

### Remix: split the song into stems

Break a finished track into **vocals, drums, bass, and other** (or six stems
with guitar and piano), then mix the parts in a lane mixer, one row per stem
with its own waveform:

- **Mute, solo, fader and pan** on every lane
- **Formant**, **Saturation**, **Doubler**, and **Reverb** per lane
- A **Residual** lane holding whatever the separator dropped, so the untouched
  mix nulls back to your original
- Quick mixes: instrumental, acapella, vocal lift

Pick a quality: **Fast** (~9 s on an RTX 4070 SUPER), **Best** (~22 s),
**6 stems**, **Ultra**, or **Studio** (Mel-Band RoFormer vocal model + Best).
Stems are cached per track and quality, your mix saves automatically, and
exports pass through the exact same mastering engine as the Master tab.

**Models and licences.** Shimmer ships no separation model. Each split
downloads its model the first time you pick it into `stem_cache/` and works
offline after that. Every model offered may be used on music you release and
sell:

| Split | Model | Author | Licence |
|---|---|---|---|
| Fast, Best, 6 stems, Ultra | htdemucs, htdemucs_ft, htdemucs_6s, hdemucs_mmi | Meta Platforms (Demucs) | MIT |
| Studio | Mel-Band RoFormer vocal model, then htdemucs_ft | Kimberley Jensen; Meta | MIT |

Full details and links are in [NOTICE](NOTICE).

### Batch: a whole folder or album at once

Point Shimmer at a folder and let it process every track through the Master
tab's exact render and export pipeline — including **AI Fingerprint Shield**,
auto-detection, **Suggested EQ**, tags, and **Release check**.

**Album mode** measures every track first and applies one shared gain so the
loudest single hits your target while quieter ballads keep their natural
relative volume across the record.

### Signal Chain tab

A live map of every stage your audio passes through, in exact order: Read,
Trim, Sample rate, Fixes (including AI Fingerprint Shield), Tone (including
Mid-only air guard), EQ, Master, Export, and Report — built directly from the
rules `render()` executes.

---

## How it works

Every tab sends your song through one function, `render()`, in exact signal
order:

1. **Sample rate.** If the chosen format requires a different rate (e.g.
   44.1 kHz for 16-bit release copies), resampling happens first so the
   limiter ceiling holds accurately.
2. **Fixes (Stage 2).** Fixed tones notches → **AI Fingerprint Shield**
   (`800 Hz–20.2 kHz`, bit-exact auto-bypass on clean tracks) → Midrange
   Shimmer → High Sheen → Phasiness → Vocal grain → Sibilance → Harshness →
   Low-mid build-up. `Removed` is captured here by exact float64 subtraction
   (`Original - Fixed`).
3. **Tone & Mastering Style.** Cleanup-aware Tone EQ toward the chosen Style
   or Reference track (with automatic **Mid-only air guard `> 4 kHz`** when AI
   Fingerprint Shield cleaned an AI track).
4. **EQ & Dynamics.** Your 12-Band Parametric EQ, followed by the Style's
   multiband & glue compression, oversampled tape saturation, mono bass, and
   guarded stereo width.
5. **Level & Peaks.** 25 Hz low-cut → whole-song loudness gain → sustained
   leveler → 4× oversampled peak shaper → 8× oversampled true-peak limiter.
   (With mastering off and **Preserve volume** on: one gain back to original
   loudness.)
6. **Export & Verification.** 16-bit TPDF dither, encoding, lossy true-peak
   check, clean metadata tags (generator tags stripped by default), Seed JSON
   archive, and **Release check**.

Preview, Export, Batch, Remix, and CLI all run through this same function.

---

## Known limits

- **Clicks and crackle** currently stays off by default (`Not built yet`) while
  a zero-damage transient de-clicker is being tuned for dense mixes.
- **Batch tab** does not yet have a mid-run cancel button (Master exports and
  AI Detector scans are fully cancelable).
- **Icons fall back to text offline** when Google Material Symbols fonts
  aren't cached in the browser (the AI Detector and key SVG badges work 100%
  offline).

---

## Your music stays on your computer

Shimmer runs entirely on your machine. Your tracks are never uploaded, never
sent to a server, and never used to train anything. There are no accounts and
no subscriptions. After setup, it works without an internet connection. The
only things it fetches are web fonts (when online) and a stem separation model
the first time you pick one in Remix.

---

## FAQ

**Will this make my track sound dull?**
Not if you check **3 Removed**. Listen to it (or click any tag on the
**Spectrogram** to solo one frequency). If you hear real vocals or drums in
`Removed`, dial that card down. Every Amount slider is capped below the
perceptual damage threshold on clean studio music.

**Will AI Fingerprint Shield hurt my real, non-AI recordings?**
No. All four strict detector gates must pass before AI Fingerprint Shield
activates. On real studio recordings it auto-bypasses bit-exact (zero changes),
and Mastering, EQ, Trim & Fades, Tag Editor, and Remix all work great on
non-AI audio too.

**Do I need to know what LUFS or true peak means?**
No. Leave the target on **Commercial** (or click **Ease back to −X.X LUFS**
in the Smart Loudness Advisor if it warns your peaks are getting squashed) and
Shimmer handles it. The numbers are shown for people who want them.

**Which cleanup cards should I turn on?**
Just drop your track in — **AI Sweep** runs automatically, arms **AI
Fingerprint Shield** and any clear fixes, and lists borderline spots under
**Worth a quick listen** with jump buttons. Check **`3` Removed** anytime to
trust your ears.

**Does Shimmer send my music anywhere?**
Never. Every detector, cleaner, mastering stage, and stem model runs locally on
your computer.

**Is it really free — including for music I sell?**
Yes. Free to download, free to use, and free to use on music you release and
sell, with no royalties and no strings. The licence only covers Shimmer's
source code, never your music. See [License & credits](#license--credits)
below.

---

## For developers

Command line, for scripting and batch jobs:

```bash
python -m shimmer input.wav output.wav --target cd
python -m shimmer input.wav output.wav --fix tones=0.5 --no-auto
python -m shimmer input.wav release.wav --master --release
python -m shimmer --suggest input.mp3
python -m shimmer --comb-check "path/to/track_or_folder"
python -m shimmer --comb-clean-only "path/to/folder" --out-dir "path/to/out"
python -m shimmer --list
```

The command line runs the same render and export as the Master tab. Run
`python -m shimmer --help` for every option.

Run the test suite:

```bash
python -m pytest tests/
```

Where to read more:

- **[docs/README.md](docs/README.md)** — developer overview: sound path,
  project layout, and full docs index.
- **[docs/SIGNAL-VERIFICATION.md](docs/SIGNAL-VERIFICATION.md)** — internal
  4-point end-to-end signal verification contract (AI Fingerprint Shield,
  `Processed`, `Removed`, and Spectrogram soloing).
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — engine architecture and
  design rules.
- **[docs/API.md](docs/API.md)** — every HTTP route the screens call.
- **[docs/DETECTORS.md](docs/DETECTORS.md)** — detector thresholds and
  validation against clean studio masters.
- **[docs/SOUND-CHANGES.md](docs/SOUND-CHANGES.md)** — measured sound changes
  across versions.
- **[docs/STEP6-FIXES.md](docs/STEP6-FIXES.md)** — perceptual damage budgets
  behind each cleanup Amount slider.
- **[CHANGELOG.md](CHANGELOG.md)** — complete version history.

Architecture in brief: FastAPI backend, plain JavaScript frontend (no build
step), NumPy and SciPy for DSP. The engine lives in `shimmer/core/`, web routes
in `shimmer/api/`, the server in `shimmer/server.py`, and CLI in
`shimmer/cli.py`.

---

## Contributing

Fixes, new tools for the cards, and platform improvements are all welcome —
especially macOS and Linux bug reports, since Shimmer was built on Windows.
Open an [issue](https://github.com/henricksmedia/shimmer/issues) or a pull
request.

By sending a change, fix or idea, you let Henricks Media use, change and
license it as part of Shimmer, with no payment owed (section 4 of the
[licence](LICENSE)).

## License & credits

Shimmer is released under the [Shimmer License](LICENSE). It is not open
source: the code is public so you can read it, not so you can reuse it.

**In plain language:**

- ✅ Use it free, for anything — including **music you sell**. Anything you
  make with Shimmer is yours. The licence covers the code, never your music.
- ✅ Read the code to see how it works, and report bugs.
- ❌ Copying the code, changing it, sharing it, hosting it as a service, or
  using any part of it in other software needs a written licence from
  [Henricks Media](https://henricksmedia.com/).

Versions before 2.2.0 were released under the AGPL-3.0, and copies of those
versions stay under it.

The **Shimmer** and **The Treq** names and logos belong to Henricks Media.

Copyright, trademark, and third-party component licences are listed in
[NOTICE](NOTICE).

Built on excellent open-source work: [NumPy](https://numpy.org/) and
[SciPy](https://scipy.org/) for the DSP math,
[FastAPI](https://fastapi.tiangolo.com/) for the server,
[pyloudnorm](https://github.com/csteinmetz1/pyloudnorm) for loudness
measurement, [soundfile](https://github.com/bastibe/python-soundfile) for
audio I/O, and
[Demucs](https://github.com/facebookresearch/demucs) (Meta,
MIT) with [audio-separator](https://github.com/nomadkaraoke/python-audio-separator)
(MIT, carrying [RoFormer model code](https://github.com/lucidrains/BS-RoFormer)
by lucidrains) on [PyTorch](https://pytorch.org/) for stem separation. Each
keeps its own license.

The separation models download on first use from their authors' releases
and stay on your machine: the Demucs models by Meta (MIT) and the Mel-Band
RoFormer vocal model by
[Kimberley Jensen](https://github.com/KimberleyJensen/Mel-Band-Roformer-Vocal-Model)
(MIT). Shimmer only offers models whose license allows use on music you
release and sell; the full list, with each license, is in [NOTICE](NOTICE).

---

<div align="center">

### Built by an AI music creator, for AI music creators

I'm not a trained musician — I make music with these same AI tools. Shimmer
exists because I got tired of hearing that fizz on my own tracks, and you
shouldn't need an audio engineering background to fix it.

**[🎵 Hear my music — The Treq](https://treqmusic.com/)**

<sub>© 2026 Jeremy Henricks · [Henricks Media](https://henricksmedia.com/) · All rights reserved · [Shimmer License](LICENSE)</sub>

</div>
