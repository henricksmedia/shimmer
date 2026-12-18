// Signature "Shimmer" Sonic Logo v2 (Web Audio API, zero external assets).
//
// Designed as a bold, unmistakable brand sound when AI Sweep finishes:
//   1. Cinematic Velvet Anchor (D3 + A3 + D4 filtered warm analog swell) — real
//      studio monitor weight that reads on both laptop speakers and headphones
//   2. Subtle Silky Air Riser (bandpassed breath sweep 1.6 -> 7.2 kHz) pulling
//      the ear smoothly into the hero chord
//   3. Iconic 3-Step "Shim-mer" Hook:
//        A5 (glass-bell strike) -> F#6 (catchy major-6th leap) ->
//        Wide Stereo Dmaj9 Hero Chord Bloom (D6 + A6 + E7) with crisp transient
//   4. Signature Cascading Octave-Up "Shimmer" Halo (C#7, D7, F#7, A7) floating
//      through a lush 1.65 s stereo shimmer-hall ConvolverNode
//   5. Mastering Bus: gentle soft-tape harmonic polish -> 75 Hz HPF -> +2.5 dB
//      5.5 kHz air shelf -> glue limiter peaking cleanly around -7 dBFS.

let sharedCtx = null;
let sharedReverbIR = null;
let sharedAirBuf = null;
let sharedSatCurve = null;
let lastPlayedAt = 0;
let unlocked = false;

function getCtx() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!sharedCtx) {
        try {
            sharedCtx = new AudioCtx();
        } catch {
            return null;
        }
    }
    return sharedCtx;
}

// Lush 1.65 s diffuse stereo shimmer-hall impulse response (16 ms pre-delay,
// silky exponential decay, warm 6.2 kHz damping so highs glow without hiss).
function getReverbIR(ctx) {
    if (sharedReverbIR && sharedReverbIR.sampleRate === ctx.sampleRate) {
        return sharedReverbIR;
    }
    const sr = ctx.sampleRate;
    const durS = 1.65;
    const len = Math.floor(sr * durS);
    const buf = ctx.createBuffer(2, len, sr);
    const preDelay = Math.floor(sr * 0.016);
    const swellLen = Math.floor(sr * 0.032);

    let seed = 0x51a7e91d;
    const rand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return (seed / 0xffffffff) * 2 - 1;
    };

    for (let ch = 0; ch < 2; ch += 1) {
        const data = buf.getChannelData(ch);
        let lp1 = 0;
        let lp2 = 0;
        const alpha = Math.min(0.72, (2 * Math.PI * 6200) / (sr + 2 * Math.PI * 6200));
        for (let i = preDelay; i < len; i += 1) {
            const k = i - preDelay;
            const t = k / sr;
            const swell = k < swellLen ? (0.5 - 0.5 * Math.cos((Math.PI * k) / swellLen)) : 1.0;
            const env = swell * (0.60 * Math.exp(-t / 0.34) + 0.40 * Math.exp(-t / 0.68));
            const n = (rand() + rand() + rand()) / 3;
            lp1 += alpha * (n - lp1);
            lp2 += alpha * (lp1 - lp2);
            data[i] = lp2 * env;
        }
    }
    sharedReverbIR = buf;
    return buf;
}

// Short stereo noise buffer for the subtle organic air-bloom into the hero chord.
function getAirBuffer(ctx) {
    if (sharedAirBuf && sharedAirBuf.sampleRate === ctx.sampleRate) {
        return sharedAirBuf;
    }
    const sr = ctx.sampleRate;
    const len = Math.floor(sr * 0.45);
    const buf = ctx.createBuffer(2, len, sr);
    let seed = 0x7c391a2b;
    const rand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return (seed / 0xffffffff) * 2 - 1;
    };
    for (let ch = 0; ch < 2; ch += 1) {
        const d = buf.getChannelData(ch);
        let prev = 0;
        for (let i = 0; i < len; i += 1) {
            // Soft pink-ish tilt for silky air
            const n = rand();
            prev = 0.82 * prev + 0.18 * n;
            d[i] = prev * 1.6;
        }
    }
    sharedAirBuf = buf;
    return buf;
}

// Subtle soft-tape saturation transfer curve for rich harmonic warmth & presence.
function getSatCurve() {
    if (sharedSatCurve) return sharedSatCurve;
    const n = 1024;
    const curve = new Float32Array(n);
    const drive = 1.65;
    const norm = Math.tanh(drive);
    for (let i = 0; i < n; i += 1) {
        const x = (i * 2) / (n - 1) - 1;
        curve[i] = Math.tanh(x * drive) / norm;
    }
    sharedSatCurve = curve;
    return curve;
}

// Warm filtered analog bass/pad foundation (gives cinematic studio weight).
function triggerWarmAnchor(ctx, dryBus, wetBus, { freq, start, gain, decay = 1.35, pan = 0 }) {
    const end = start + decay + 0.12;
    const filt = ctx.createBiquadFilter();
    filt.type = 'lowpass';
    filt.frequency.setValueAtTime(620, start);
    filt.frequency.exponentialRampToValueAtTime(1950, start + 0.24);
    filt.frequency.exponentialRampToValueAtTime(480, start + decay);
    filt.Q.setValueAtTime(1.1, start);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, start);
    env.gain.linearRampToValueAtTime(gain, start + 0.028);
    env.gain.exponentialRampToValueAtTime(0.0001, start + decay);

    const panner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
    filt.connect(env);
    if (panner) {
        panner.pan.setValueAtTime(pan, start);
        env.connect(panner);
        panner.connect(dryBus);
    } else {
        env.connect(dryBus);
    }

    const wetG = ctx.createGain();
    wetG.gain.setValueAtTime(0.26, start);
    (panner || env).connect(wetG);
    wetG.connect(wetBus);

    // Triangle body + micro-detuned sine sub-layer for warm analog sheen
    const oscA = ctx.createOscillator();
    oscA.type = 'triangle';
    oscA.frequency.setValueAtTime(freq, start);
    oscA.detune.setValueAtTime(-3.0, start);
    const gA = ctx.createGain();
    gA.gain.setValueAtTime(0.55, start);
    oscA.connect(gA);
    gA.connect(filt);
    oscA.start(start);
    oscA.stop(end);

    const oscB = ctx.createOscillator();
    oscB.type = 'sine';
    oscB.frequency.setValueAtTime(freq, start);
    oscB.detune.setValueAtTime(3.0, start);
    const gB = ctx.createGain();
    gB.gain.setValueAtTime(0.55, start);
    oscB.connect(gB);
    gB.connect(filt);
    oscB.start(start);
    oscB.stop(end);
}

// Crisp glass-celesta / Rhodes-crystal hero bell voice with subtle mallet attack.
function triggerHeroBell(ctx, dryBus, wetBus, opts) {
    const {
        freq,
        start,
        gain,
        attack = 0.005,
        decay = 1.15,
        pan = 0,
        wetSend = 0.48,
        detuneCents = 3.2,
        h2Gain = 0.24,
        h3Gain = 0.085,
        pingGain = 0.055,
    } = opts;

    const end = start + attack + decay + 0.1;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, start);
    env.gain.linearRampToValueAtTime(gain, start + attack);
    env.gain.exponentialRampToValueAtTime(gain * 0.42, start + attack + 0.16);
    env.gain.exponentialRampToValueAtTime(0.0001, start + attack + decay);

    const panner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
    if (panner) {
        panner.pan.setValueAtTime(pan, start);
        env.connect(panner);
        panner.connect(dryBus);
    } else {
        env.connect(dryBus);
    }

    const wetG = ctx.createGain();
    wetG.gain.setValueAtTime(wetSend, start);
    (panner || env).connect(wetG);
    wetG.connect(wetBus);

    // Rich detuned stereo pair (sine + soft triangle blend for presence on small speakers)
    const pair = [
        { type: 'sine', cents: -detuneCents, lvl: 0.46 },
        { type: 'triangle', cents: detuneCents, lvl: 0.34 },
        { type: 'sine', cents: 0, lvl: 0.30 },
    ];
    for (const p of pair) {
        const osc = ctx.createOscillator();
        osc.type = p.type;
        osc.frequency.setValueAtTime(freq, start);
        osc.detune.setValueAtTime(p.cents, start);
        const g = ctx.createGain();
        g.gain.setValueAtTime(p.lvl, start);
        osc.connect(g);
        g.connect(env);
        osc.start(start);
        osc.stop(end);
    }

    // 2nd harmonic (luminous bell shimmer)
    if (h2Gain > 0 && freq * 2 < ctx.sampleRate * 0.44) {
        const osc2 = ctx.createOscillator();
        osc2.type = 'sine';
        osc2.frequency.setValueAtTime(freq * 2, start);
        const g2 = ctx.createGain();
        g2.gain.setValueAtTime(0.0001, start);
        g2.gain.linearRampToValueAtTime(h2Gain, start + attack);
        g2.gain.exponentialRampToValueAtTime(0.0001, start + attack + decay * 0.58);
        osc2.connect(g2);
        g2.connect(env);
        osc2.start(start);
        osc2.stop(end);
    }

    // 3rd harmonic sparkle
    if (h3Gain > 0 && freq * 3 < ctx.sampleRate * 0.44) {
        const osc3 = ctx.createOscillator();
        osc3.type = 'sine';
        osc3.frequency.setValueAtTime(freq * 3, start);
        const g3 = ctx.createGain();
        g3.gain.setValueAtTime(0.0001, start);
        g3.gain.linearRampToValueAtTime(h3Gain, start + attack * 0.8);
        g3.gain.exponentialRampToValueAtTime(0.0001, start + attack + Math.min(0.32, decay * 0.32));
        osc3.connect(g3);
        g3.connect(env);
        osc3.start(start);
        osc3.stop(end);
    }

    // Crisp glassy strike transient (4.0x overtone decaying in 55 ms)
    if (pingGain > 0 && freq * 4 < ctx.sampleRate * 0.44) {
        const osc4 = ctx.createOscillator();
        osc4.type = 'sine';
        osc4.frequency.setValueAtTime(freq * 4, start);
        const g4 = ctx.createGain();
        g4.gain.setValueAtTime(0.0001, start);
        g4.gain.linearRampToValueAtTime(pingGain, start + 0.003);
        g4.gain.exponentialRampToValueAtTime(0.0001, start + 0.065);
        osc4.connect(g4);
        g4.connect(env);
        osc4.start(start);
        osc4.stop(start + 0.08);
    }
}

// Cascading octave-up "SHIMMER" halo partial with gentle stereo drift into the hall.
function triggerShimmerSparkle(ctx, dryBus, wetBus, { freq, start, gain, swell = 0.14, decay = 1.35, panStart = -0.6, panEnd = 0.6 }) {
    const end = start + swell + decay + 0.12;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, start);
    env.gain.linearRampToValueAtTime(gain, start + swell);
    env.gain.exponentialRampToValueAtTime(0.0001, start + swell + decay);

    const panner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
    if (panner) {
        panner.pan.setValueAtTime(panStart, start);
        panner.pan.linearRampToValueAtTime(panEnd, start + swell + decay * 0.7);
        env.connect(panner);
    }
    const src = panner || env;

    const dryG = ctx.createGain();
    dryG.gain.setValueAtTime(0.32, start);
    src.connect(dryG);
    dryG.connect(dryBus);

    const wetG = ctx.createGain();
    wetG.gain.setValueAtTime(0.95, start);
    src.connect(wetG);
    wetG.connect(wetBus);

    for (const cents of [-4.5, 4.5]) {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, start);
        osc.detune.setValueAtTime(cents, start);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.5, start);
        osc.connect(g);
        g.connect(env);
        osc.start(start);
        osc.stop(end);
    }
}

// Subtle cinematic air-sweep pulling into the hero chord bloom.
function triggerAirBloom(ctx, wetBus, start) {
    const src = ctx.createBufferSource();
    src.buffer = getAirBuffer(ctx);

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(1600, start);
    bp.frequency.exponentialRampToValueAtTime(7200, start + 0.28);
    bp.Q.setValueAtTime(1.6, start);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, start);
    env.gain.linearRampToValueAtTime(0.09, start + 0.24);
    env.gain.exponentialRampToValueAtTime(0.0001, start + 0.42);

    src.connect(bp);
    bp.connect(env);
    env.connect(wetBus);
    src.start(start);
    src.stop(start + 0.44);
}

export function initShimmerChime() {
    if (unlocked) return;
    const unlock = () => {
        if (unlocked) return;
        const ctx = getCtx();
        if (!ctx) return;
        if (ctx.state === 'suspended') {
            ctx.resume().catch(() => {});
        }
        unlocked = true;
    };
    window.addEventListener('pointerdown', unlock, { passive: true, once: true });
    window.addEventListener('keydown', unlock, { passive: true, once: true });
    window.addEventListener('drop', unlock, { passive: true, once: true });
}

export async function playShimmerChime({ force = false } = {}) {
    const nowMs = Date.now();
    if (!force && nowMs - lastPlayedAt < 500) return false;
    lastPlayedAt = nowMs;

    const ctx = getCtx();
    if (!ctx) return false;
    if (ctx.state === 'suspended') {
        try {
            await ctx.resume();
        } catch {
            return false;
        }
    }
    if (ctx.state !== 'running') return false;

    const t0 = ctx.currentTime + 0.015;

    // Mastering-grade output chain
    const hpf = ctx.createBiquadFilter();
    hpf.type = 'highpass';
    hpf.frequency.setValueAtTime(75, t0);
    hpf.Q.setValueAtTime(0.707, t0);

    const shaper = ctx.createWaveShaper();
    shaper.curve = getSatCurve();
    shaper.oversample = '2x';

    const air = ctx.createBiquadFilter();
    air.type = 'highshelf';
    air.frequency.setValueAtTime(5500, t0);
    air.gain.setValueAtTime(2.5, t0);

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.setValueAtTime(-10, t0);
    comp.knee.setValueAtTime(14, t0);
    comp.ratio.setValueAtTime(3.5, t0);
    comp.attack.setValueAtTime(0.003, t0);
    comp.release.setValueAtTime(0.14, t0);

    const master = ctx.createGain();
    master.gain.setValueAtTime(0.78, t0);

    const dryBus = ctx.createGain();
    dryBus.gain.setValueAtTime(0.92, t0);

    const wetBus = ctx.createGain();
    wetBus.gain.setValueAtTime(0.68, t0);

    const convolver = ctx.createConvolver();
    convolver.buffer = getReverbIR(ctx);

    dryBus.connect(hpf);
    wetBus.connect(convolver);
    convolver.connect(hpf);
    hpf.connect(shaper);
    shaper.connect(air);
    air.connect(comp);
    comp.connect(master);
    master.connect(ctx.destination);

    // 1. Velvet Studio Anchor (D3 + A3 + D4 — deep, confident weight)
    triggerWarmAnchor(ctx, dryBus, wetBus, { freq: 146.83, start: t0,        gain: 0.24, decay: 1.45, pan:  0.00 }); // D3
    triggerWarmAnchor(ctx, dryBus, wetBus, { freq: 220.00, start: t0 + 0.02, gain: 0.17, decay: 1.38, pan: -0.22 }); // A3
    triggerWarmAnchor(ctx, dryBus, wetBus, { freq: 293.66, start: t0 + 0.03, gain: 0.18, decay: 1.42, pan: +0.22 }); // D4

    // 2. Subtle organic air-sweep pulling into the hero chord
    triggerAirBloom(ctx, wetBus, t0 + 0.02);

    // 3. The Iconic "Shim-mer" 3-Step Motif:
    //    Step 1: A5 crystal strike -> Step 2: F#6 signature major-6th leap ->
    //    Step 3: Radiant Stereo Dmaj9 Hero Chord Bloom (D6 + A6 + E7)
    triggerHeroBell(ctx, dryBus, wetBus, {
        freq: 880.00, // A5
        start: t0 + 0.055,
        gain: 0.26,
        decay: 0.95,
        pan: -0.35,
        wetSend: 0.45,
        h2Gain: 0.22,
        h3Gain: 0.07,
    });
    triggerHeroBell(ctx, dryBus, wetBus, {
        freq: 1479.98, // F#6 (catchy major-6th lift)
        start: t0 + 0.155,
        gain: 0.27,
        decay: 1.15,
        pan: +0.35,
        wetSend: 0.50,
        h2Gain: 0.20,
        h3Gain: 0.06,
    });

    // Step 3 — Hero Chord Bloom at 0.275 s (hits with unmistakable presence!)
    triggerHeroBell(ctx, dryBus, wetBus, {
        freq: 1174.66, // D6 (hero root)
        start: t0 + 0.275,
        gain: 0.30,
        decay: 1.45,
        pan: 0.0,
        wetSend: 0.58,
        h2Gain: 0.26,
        h3Gain: 0.08,
        pingGain: 0.07,
    });
    triggerHeroBell(ctx, dryBus, wetBus, {
        freq: 1760.00, // A6 (wide fifth)
        start: t0 + 0.285,
        gain: 0.22,
        decay: 1.48,
        pan: -0.52,
        wetSend: 0.62,
        h2Gain: 0.18,
        h3Gain: 0.04,
        pingGain: 0.05,
    });
    triggerHeroBell(ctx, dryBus, wetBus, {
        freq: 2637.02, // E7 (luminous 9th)
        start: t0 + 0.295,
        gain: 0.17,
        decay: 1.50,
        pan: +0.52,
        wetSend: 0.66,
        h2Gain: 0.12,
        h3Gain: 0.0,
        pingGain: 0.04,
    });

    // 4. Signature Cascading Octave-Up "SHIMMER" Halo (drifting across stereo)
    triggerShimmerSparkle(ctx, dryBus, wetBus, {
        freq: 2217.46, // C#7
        start: t0 + 0.31,
        gain: 0.11,
        swell: 0.14,
        decay: 1.32,
        panStart: -0.55,
        panEnd: 0.35,
    });
    triggerShimmerSparkle(ctx, dryBus, wetBus, {
        freq: 2349.32, // D7
        start: t0 + 0.34,
        gain: 0.14,
        swell: 0.16,
        decay: 1.42,
        panStart: 0.55,
        panEnd: -0.45,
    });
    triggerShimmerSparkle(ctx, dryBus, wetBus, {
        freq: 2959.96, // F#7
        start: t0 + 0.39,
        gain: 0.095,
        swell: 0.18,
        decay: 1.45,
        panStart: -0.68,
        panEnd: 0.68,
    });
    triggerShimmerSparkle(ctx, dryBus, wetBus, {
        freq: 3520.00, // A7
        start: t0 + 0.44,
        gain: 0.08,
        swell: 0.20,
        decay: 1.48,
        panStart: 0.68,
        panEnd: -0.68,
    });

    // Cleanly release temporary nodes after the shimmer hall tail fades out
    window.setTimeout(() => {
        try {
            master.disconnect();
            convolver.disconnect();
        } catch {
            // ignore
        }
    }, 3800);

    return true;
}
