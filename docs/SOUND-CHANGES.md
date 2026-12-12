# Sound changes since 1.1.1

Every change that alters what an export sounds like, with its numbers. This
becomes the 2.0.0 changelog (REBUILD-TRACKER Step 7). The rules behind it
are in `ARCHITECTURE.md` §19.1 item 1: a ported piece is first copied
unchanged and nulled against 1.1.1, then each fix lands on its own and is
listed here.

**Status words:**

- **Built:** the engine has it.
- **Live:** exports use it. That happens when a route moves to the new core.

## Ported unchanged (nulled against 1.1.1)

| Piece | Null | Date |
|---|---|---|
| Peak shaper and true-peak limiter | Bit-exact on both test mixes, at -1.0 and -1.5 dBTP | 2026-09-12 |
| Silence trim | Bit-exact; same cut, 1.930 s before and 2.730 s after | 2026-09-12 |
| Edge-glitch scan and in/out trim | Identical findings; trim bit-exact | 2026-09-12 |
| Fixed-tone scan, notch plan and notch repair | Identical lines and plan; repair bit-exact | 2026-09-12 |
| Bandwidth cutoff and 1/3-octave spectrum | Identical | 2026-09-12 |
| File fingerprint (SHA-1) | Identical, so Remix projects and the stem cache still match | 2026-09-12 |
| Report spectra and stereo correlation | Identical | 2026-09-12 |
| Release check | Identical verdicts and checks | 2026-09-12 |
| Mastering tone curve (target, tilt, intensity; computed and applied) | Bit-exact in four cases, including tilt only and a 13 kHz cutoff. Applied after the notch, as in 1.1.1. Kept as 1.1.1's overlap-add: it already meets the preview-match and pre-echo rules, and a linear-phase FIR would have changed the sound | 2026-09-12 |

## Report changes (numbers shown, not sound)

| Change | Before (1.1.1) | After |
|---|---|---|
| Upload analysis true peak | Read from a mono mix at 4x: -5.92 dBTP on the test render | The louder channel at 8x: -5.47 dBTP. 1.1.1 read 0.45 dB low |
| Peak-to-loudness ratio in the report | 11.98 dB on the test render, from the mono-mix true peak | 12.43 dB, from the per-channel true peak |
| How each service plays the file (release check) | Amazon, Tidal and Deezer said a quiet track is "turned up" | They play it as is; only Spotify and Apple turn quiet tracks up. Checked against sources, MASTERING-SOURCES.md §2 |
| Suggested EQ's check on the loudest 20 s | True peak read from a mono mix at 4x | Per channel at 8x. The plans are identical on 12 test tracks; only the check's numbers move. On a cut-only plan for a ringing tone, the peak-to-loudness shift reads 1.07 dB, where 1.1.1 read 0.69, so the line now says the limiter works about 1.1 dB harder |
| Bass in mono (release check) | Not checked. The mono check read the whole mix, so out-of-phase bass under an in-phase top passed | A new row: how far the bass below 100 Hz drops when played in mono. Warns past -3 dB, which is a negative correlation in the bass, the "steady negative reading" the sources flag (MASTERING-SOURCES.md §5). Measurement only; 0.46 s on a 4-minute song |

## Fixes

| Change | Before (1.1.1) | After | Status |
|---|---|---|---|
| Bells and shelves land on their setting | Preset shelves and bells were designed at full gain, then run forward and backward, so each landed at twice its setting: -3 dB became -6 dB | Exactly the setting: within 0.1 dB for bells, 0.2 dB for shelves (contract tests) | Built |
| Low-cut runs one way | 25 Hz zero-phase: pre-echo 32 ms ahead of a kick at -25 dB, still -53 dB beyond 20 ms; -6 dB at 25 Hz | One way: no pre-echo; -3 dB at 25 Hz | Built |
| No filter smears a hit | Any zero-phase filter | Zero-phase only where its pre-echo stays inside 20 ms; a contract test holds every filter to -60 dB beyond 20 ms | Built |
| MP3 and M4A keep every bit | Encoded from a 16-bit temp file with no dither | Encoded from 32-bit float | Built |
| Mono files stay mono | ffmpeg decode forced two channels | The file's own channel count | Built |
| A file's sample rate is never guessed | 44.1 kHz assumed when ffprobe failed | An error | Built |
| True peak is read per channel | The meter read a mono mix, so it under-read peaks whenever the channels differed | The louder channel, at 8x | Built |
| Limiter fix 1: peaks found at 8x | 4x. At 16x, the output read -0.91 (dense mix, -9 LUFS) and -0.77 to -0.78 (sparse mix) against a -1.0 ceiling | 8x, computed block by block. At 16x: -0.98 (dense) and -0.93 to -0.94 (sparse) | Built |
| Limiter fix 2: no clicks when it acts | The gain dropped within one sample at each peak: up to 0.84 dB per sample (dense mix) and 3.27-3.84 dB (sparse mix) | The gain ramps across the 2 ms lookahead: at most 0.01 dB per sample (dense) and 0.04-0.06 dB (sparse). Loudness unchanged | Built |
| Limiter fix 3: peaks stay under the ceiling | Aimed at the ceiling itself, so peaks hiding between readings passed it: -0.96 to -0.77 dBTP at 16x against -1.0 | Aims 0.17 dB under it, the most a peak can hide between 8x readings: -1.09 to -1.15 dBTP at 16x. Costs 0.01-0.04 dB of loudness | Built |
| The low-cut also removes DC | DC was removed by subtracting the whole song's average first | The 25 Hz low-cut removes it; a preview window then needs nothing from the rest of the song | Built |
| User EQ low-cut and high-cut | Run forward and backward: -6 dB at the set frequency, and pre-echo | Run one way: -3 dB at the set frequency, no pre-echo; Q still sets the resonance | Built |
| OGG export works | `save_audio` asked for 24-bit PCM inside an OGG file, which libsndfile rejects: every OGG export stopped with "Invalid combination of format, subtype and endian" | OGG Vorbis, written a block at a time. Written in one call, libsndfile's Vorbis encoder overflowed the stack on a 20 s song and killed the process | Built |
| OGG quality | libsndfile's default quality overshot by up to +2.2 dB on decoding: +0.26 dBTP, past full scale | Quality 0.8 (about 270 kbps on a dense mix), ceiling -2.0: decodes at -1.29 to -1.91 dBTP | Built |
| Lossy files never clip when played | Ceiling -1.5 dBTP for every lossy format. Decoded, M4A reached +1.24 dBTP and MP3 -0.42 | Each format's ceiling is set from measurement. Every lossy file is decoded after encoding and, if still over -1.0 dBTP, turned down by the excess and encoded again. The report says by how much | Built |
| The preview plays at the export's level | With mastering off and Preserve volume on, each preview window was matched to its own level, so a quiet verse previewed louder than it would export | One gain, worked out from the whole song, for the preview and the export alike | Live |
| The export and preview run on the new engine | The 1.x chain: tone curve, preset cleaning, de-click, static repair, mastering | Fixed tones (the notch, at full depth as before), then each Step 6 fix whose card is on (next row), 1.1.1's tone curve (with mastering on), the user EQ, then mastering. No preset cleaning. A card without a passed fix says so ("Not built yet" or "No fix yet") and changes nothing | Live on the rebuild branch |
| Sibilance, Harshness and Low-mid build-up have fixes | Presets aimed at them (`sibilance_rattle`, `harsh_veil`, `muddy_boxy`) | A card turned on runs its fix in the Fixes stage, after the notch: the de-esser for Sibilance (4.5-10 kHz, up to 7.2 dB at Amount 100 %), the dynamic EQ for Harshness (2-5 kHz, up to 5.1 dB) and for Low-mid build-up (200-500 Hz, up to 4.0 dB). Each Amount's top is set so the fix takes at most 0.10 sones from a clean song ([STEP6-FIXES.md](STEP6-FIXES.md)) | Live on the rebuild branch (2026-09-13), before their blind round |
| Shimmer has a fix | Presets aimed at it (`suno_hash`, `broadband_fizz`, `deep_scrub` and others) | A card turned on runs the spectral de-noise in the Fixes stage, after the notch. A trained model sets a gain for each bin in 1.5-16 kHz. It takes at most 0.064 sones from a clean song ([STEP6-FIXES.md](STEP6-FIXES.md)) | Live on the rebuild branch (2026-09-13), to try. It passes on one of its four fault models |
| Batch and album mode run on the new engine | 1.x's chain per file, with preset auto-detect. Album mode parked every cleaned track on disk between its two passes | The Master tab's render and export for every file, tags and release check included; a test holds a batch file equal to the engine's render. Album mode measures each track before mastering, picks one gain, then renders each track again with it. Each file's findings are logged in place of a preset guess | Live on the rebuild branch |
| The Remix export runs on the new engine | The stem sum through 1.x's full cleaning pipeline and mastering, with a preset picked by the 19-preset trial on "auto" | The stem sum through the Master tab's render and export. "Auto" applies what the remix shows (Fixed tones today); a preset turns on its card. Its preview is in the row "The Remix preview matches the export" | Live on the rebuild branch |
| The command-line tool runs on the new engine | 1.x's chain, tuned by its own flags; lossy ceilings -1.5 dBTP | The Master tab's render and export. The 84 retired flags are ignored with a note. Each format's measured ceiling (-2.0 dBTP for MP3, OGG and M4A). Mastering is still off unless asked for, as in 1.x | Live on the rebuild branch |
| Suggested EQ is judged the way the song renders | Judged after the chosen preset's full cleaning, which the new engine no longer runs | Judged after the fixes the render applies (the Fixed tones notches) and, with mastering on, the tone curve; its moves are checked through the engine's EQ | Live on the rebuild branch |
| The Remix preview matches the export | The loop's own mix, mastered with a level guessed from the original; cleanup and format not heard | At once, the loop's own mix, marked "level approximate". A few seconds later, `render()` on a window of the whole remix, cleanup and format included: the export, within 60 dB (a test). The export reuses that mix | Live on the rebuild branch |
| A FLAC release copy | FLAC only at 24-bit, the song's own rate | A new format, FLAC 16-bit 44.1 kHz with TPDF dither: the same audio as the WAV release copy, about half the size ("Crosscut": 33 MB against 48 MB) | Live on the rebuild branch |
| The tone target is an input | One built-in target, a constant | The same target by default, bit for bit (tested against 1.1.1's function). A deadband can be passed in, but is off until the bench judges it | Built |
| Reference-track matching | None | With a reference track, the tone moves toward it: 50 % of the difference, about an octave of smoothing, at most ±3 dB, level-matched first (MASTERING-SOURCES.md §4). Only when the user picks a reference | Live on the rebuild branch (Master tab, Tone target) |
| 16-bit dither at the textbook level | TPDF of +/- 1 LSB from each of two sources, twice the usual noise: 56.5 % of samples non-zero on silence | Textbook TPDF, +/- 1 LSB in total: 25 % on silence. A -100 dBFS tone still survives at -99.9 dBFS | Built |
| **2.0.1:** the peak shaper works at 4x, both channels linked | At the base rate, on each channel: at -9 LUFS its fold-back reached -25 to -44 dB against the top end, and -18 to -24 dB under a 9-13 kHz tone ([CHAIN-AUDIT.md](CHAIN-AUDIT.md) §4) | At 4x, with a steep filter on the change only: the fold-back of a 9 kHz tone sits 64 dB under it. Both channels get the same gain. Away from peaks the output is the input, sample for sample | Live |
| **2.0.1:** songs land on their loudness target | One gain from the loudness before mastering; the shaper and limiter then took 0.02-0.32 LU back (-9.09 and -9.10 LUFS on two songs at the -9 target) | The gain is checked once against the finished loudness and corrected: -9.01 on both. A full master takes about 10-18 s, against about 7 | Live |
| **2.0.1:** the tone curve never boosts past the song's cutoff | Set per band and spread between band centres, so a boost reached past the cutoff (+1.1 dB at it on one song); with no cutoff found, +2 dB went onto 16-20 kHz, mostly noise | No bin at or above 90 % of the cutoff is boosted; with none found, nothing above 16 kHz. 1.1.1's 5-12 kHz cap, equal to every boost and so never used, is gone from the built-in target | Live |
| **2.0.1:** the notch leaves held notes alone | On "Alive Again" it cut the note A7 (3514 Hz) by 15.8 dB | A line under 12 kHz, off the generator's 200 Hz grid and within 15 cents of a note, is taken for music. The grid lines found on real songs (14.2-19.2 kHz) are still cut | Live |
| **2.0.1:** 16-bit WAV rounds to the nearest step | libsndfile rounded WAV down (FLAC it rounded): 3 dB more noise and half a step of DC | Rounded to the nearest step for every format: at most half a step, no DC | Live |
| **2.0.1:** Sibilance and Harshness tops measured the way the app runs | Set on the loudest 8 s rendered as a song of its own; planned from the whole song, Harshness took 0.148 sones and Sibilance 0.107 at 100 % | Set again on whole-song plans: Sibilance up to 6.5 dB (was 7.2), Harshness up to 3.3 dB (was 5.1). Low-mid build-up was under the limit and stays | Live |
| **2.3.2:** the tone curve may boost up to +5 dB | Any band was raised by +2 dB at most, so most AI songs stayed dull: the typical library song sits 4.7 dB under the target at 8-16 kHz | Up to +5 dB, with the same target shape, cut limit (-3 dB) and cutoff guard. Blind, level-matched, mastered as Quick would: on five songs whose three versions (+2, +3.5, +5) differed, the author never picked +2, and picked +5 on four. Already-bright songs do not change | Live |
| **2.0.1:** the Vocal grain card | None | The voice de-noise, on the centre of the mix or the vocal alone. Picked by ear; its cost is well over 0.10 sones on clean songs (0.17-2.1 at 50 %), see CHANGELOG | Live, to try |
| **Midrange Shimmer (1-4.5 kHz) + High Sheen (5-12.5 kHz) split** | Single `shimmer` card targeting 5-12.5 kHz (leaving 1-4.5 kHz midrange vocoder wash untouched) | Two non-overlapping cards: **Shimmer** (`shimmer`, `mid_shimmer.py`, 1.0-4.5 kHz) strips sustained phase-incoherent metallic "shhh" wash in Mid and phase-decorrelated metallic swirl in Side while protecting vibrato vocals, harmonic peaks, and drum transients (< 750 Hz and > 5.6 kHz untouched to 0.000 dB); **High Sheen** (`sheen`, `sheen.py` + `hash_remover.py`, 5-12.5 kHz) handles glassy high-end haze, comb ridges, and optional neural flicker. Both cards expose calibrated **Gentle (40 %)**, **Strong (70 %)**, and **Heavy (100 %)** quick-strength presets alongside the fine Amount slider. | Live |
| **Dual-Stage Program-Dependent True-Peak Limiter + Custom LUFS** | Static soft clipper took up to 7.7 dB of sustained bass/chorus overload before a fixed 50 ms release limiter; only 3 rigid LUFS presets (`-9`, `-11`, `-14`) | Added a sample-0 aligned smooth sustained leveler (20 ms attack / 130 ms release) ahead of the 4x soft peak shaper so brief drum transients keep crisp shaving while sustained bass/vocals cut THD+IMD by **+16.1 dB** under +6 dB overload, followed by a program-dependent dual-release (32 ms fast / 135 ms slow) 8x true-peak brickwall limiter (preview matches export to < -140 dB, 16x true peak <= -1.0 dBTP). Added Custom LUFS (`-16` to `-6 LUFS`) with genre range guides, live Loudness Health & sub-bass headroom checks, and Key 4 Reference A/B + Match Ref LUFS. | Live |
