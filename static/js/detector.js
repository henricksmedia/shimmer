// detector.js — AI Detector tab: 3-step local scanner, Simple A/B Compare, and clean-only export.

import {
    browseFolder,
    cleanCombOnlyStream,
    prepareCombAudition,
    revealPath,
    scanCombFolderStream,
    scanCombUpload,
} from './api.js';

const LAST_FOLDER_KEY = 'shimmer.detector.lastFolder';

const VERDICT_META = {
    strong:   { label: 'Strong',   full: 'Strong AI artifacts', cls: 'b-strong',   rank: 4, bar: '#f87171' },
    moderate: { label: 'Moderate', full: 'Moderate artifacts',  cls: 'b-moderate', rank: 3, bar: '#fbbf24' },
    faint:    { label: 'Faint',    full: 'Faint trace',         cls: 'b-faint',    rank: 2, bar: '#38bdf8' },
    none:     { label: 'Clean',    full: 'Clean',               cls: 'b-none',     rank: 1, bar: '#4ade80' },
    error:    { label: 'Error',    full: 'Error',               cls: 'b-error',    rank: 0, bar: '#f87171' },
};

function esc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function fmtSigned(v, digits = 2) {
    if (v == null || !Number.isFinite(Number(v))) return '—';
    const n = Number(v);
    return `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(digits)}`;
}

function fmtDur(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const total = Math.max(0, Math.round(sec));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
}

function joinDefaultOutDir(folder) {
    const clean = (folder || '').trim().replace(/[\\/]+$/, '');
    if (!clean) return '<folder>\\_Comb_Cleaned';
    const sep = clean.includes('/') && !clean.includes('\\') ? '/' : '\\';
    return `${clean}${sep}_Comb_Cleaned`;
}

export function initDetectorTab() {
    const $ = (id) => document.getElementById(id);

    // Step 1
    const step1Card     = $('det-step-1');
    const folderInput   = $('det-folder-input');
    const browseBtn     = $('det-browse-btn');
    const recursiveChk  = $('det-recursive-chk');
    const scanBtn       = $('det-scan-btn');
    const dropBtn       = $('det-drop');
    const fileInput     = $('det-file-input');
    const progressWrap  = $('det-progress-wrap');
    const progressText  = $('det-progress-text');
    const progressPct   = $('det-progress-pct');
    const progressFill  = $('det-progress-fill');
    const errorEl       = $('det-error');

    // Empty guide & Step 2
    const emptyEl         = $('det-empty');
    const resultsSection  = $('det-results-section');
    const searchInput     = $('det-search');
    const sortSelect      = $('det-sort');
    const clearBtn        = $('det-clear-btn');
    const tableWrap       = $('det-table-wrap');
    const filterEmptyEl   = $('det-filter-empty');
    const tbody           = $('det-tbody');

    // Simple A/B drawer
    const abCard        = $('det-ab-card');
    const abTitle       = $('det-ab-title');
    const abSub         = $('det-ab-sub');
    const abDelta       = $('det-ab-delta');
    const abClose       = $('det-ab-close');
    const abRemSub      = $('det-ab-rem-sub');
    const abWaveWrap    = $('det-ab-wave-wrap');
    const abWaveCanvas  = $('det-ab-wave');
    const abPlayBtn     = $('det-ab-play');
    const abBackBtn     = $('det-ab-back');
    const abFwdBtn      = $('det-ab-fwd');
    const abClock       = $('det-ab-clock');
    const abLoopChk     = $('det-ab-loop');
    const abBoostSel    = $('det-ab-boost');
    const abArmBtns     = Array.from(document.querySelectorAll('.det-arm-btn[data-ab-arm]'));

    // Step 3 (Sticky Export Bar)
    const cleanBar          = $('det-clean-bar');
    const cleanSummary      = $('det-clean-summary');
    const outDisplay        = $('det-out-display');
    const outBrowseBtn      = $('det-out-browse-btn');
    const cleanAllBtn       = $('det-clean-all-btn');
    const openOutBtn        = $('det-open-out-btn');
    const cleanProgWrap     = $('det-clean-progress');
    const cleanProgText     = $('det-clean-progress-text');
    const cleanProgPct      = $('det-clean-progress-pct');
    const cleanProgFill     = $('det-clean-progress-fill');

    if (!folderInput || !tbody) return;

    const statEls = {
        all:      $('det-stat-all'),
        flagged:  $('det-stat-flagged'),
        strong:   $('det-stat-strong'),
        moderate: $('det-stat-moderate'),
        faint:    $('det-stat-faint'),
        none:     $('det-stat-none'),
    };
    const pillBtns = Array.from(document.querySelectorAll('.det-pill[data-filter]'));

    try {
        const saved = localStorage.getItem(LAST_FOLDER_KEY);
        if (saved && !folderInput.value) folderInput.value = saved;
    } catch (_) {}

    let rows = [];
    let activeFilter = 'all';
    let expandedId = null;
    let listeningRowId = null;
    let activeScan = null;
    let activeClean = null;
    let customOutDir = '';
    let lastCleanOutDir = '';
    let nextId = 1;

    const ab = {
        ctx: null,
        buffers: null,
        sources: null,
        gains: null,
        arm: 'orig',
        playing: false,
        loading: false,
        startedAt: 0,
        offset: 0,
        duration: 0,
        peaks: [],
        autoBoostDb: 18,
        raf: 0,
        loadSeq: 0,
    };

    function showError(msg) {
        if (!errorEl) return;
        errorEl.textContent = msg || '';
        errorEl.hidden = !msg;
    }

    function setScanProgress(text, pct, showBar) {
        if (progressText) {
            progressText.textContent = text || '';
            progressText.hidden = !text;
        }
        if (progressPct) {
            progressPct.textContent = pct != null ? `${pct}%` : '';
            progressPct.hidden = pct == null;
        }
        if (progressFill && pct != null) progressFill.style.width = `${pct}%`;
        if (progressWrap) progressWrap.hidden = !showBar;
    }

    function setScanning(on) {
        if (scanBtn) {
            scanBtn.textContent = on ? 'Stop scan' : 'Scan folder';
            scanBtn.classList.toggle('btn-secondary', on);
            scanBtn.classList.toggle('btn-primary', !on);
        }
        if (browseBtn) browseBtn.disabled = on;
        if (folderInput) folderInput.disabled = on;
        if (recursiveChk) recursiveChk.disabled = on;
    }

    function updateOutDisplay() {
        if (!outDisplay) return;
        const dest = customOutDir || lastCleanOutDir || joinDefaultOutDir(folderInput.value);
        outDisplay.textContent = dest;
        outDisplay.title = dest;
    }

    function updateStats() {
        const counts = { all: rows.length, flagged: 0, strong: 0, moderate: 0, faint: 0, none: 0 };
        for (const r of rows) {
            const v = r.error ? 'error' : (r.result?.verdict || 'none');
            if (v in counts) counts[v] += 1;
            if (!r.error && r.result?.detected) counts.flagged += 1;
        }
        for (const [k, el] of Object.entries(statEls)) {
            if (el) el.textContent = String(counts[k] ?? 0);
        }
        pillBtns.forEach((b) => b.classList.toggle('active', b.dataset.filter === activeFilter));

        const hasRows = rows.length > 0;
        if (emptyEl) emptyEl.hidden = hasRows;
        if (resultsSection) resultsSection.hidden = !hasRows;

        const hasLocal = rows.some((r) => !!r.path);
        const flaggedLocal = rows.filter((r) => !r.error && r.path && r.result?.detected);
        const cleanedCount = rows.filter((r) => !!r.cleaned_after).length;

        if (cleanBar) cleanBar.hidden = !hasLocal;
        updateOutDisplay();

        if (cleanSummary) {
            if (flaggedLocal.length === 0) {
                cleanSummary.textContent = 'All scanned tracks are clean — nothing needs cleaning';
            } else if (cleanedCount > 0 && cleanedCount >= flaggedLocal.length) {
                cleanSummary.textContent = `Cleaned ${cleanedCount} track${cleanedCount === 1 ? '' : 's'} (vocoder artifacts only · originals untouched)`;
            } else {
                cleanSummary.textContent = `${flaggedLocal.length} track${flaggedLocal.length === 1 ? '' : 's'} flagged · removes vocoder artifacts only (no mastering or EQ)`;
            }
        }
        if (cleanAllBtn && !activeClean) {
            cleanAllBtn.textContent = flaggedLocal.length
                ? `Clean all ${flaggedLocal.length} flagged`
                : 'No flagged tracks';
            cleanAllBtn.disabled = flaggedLocal.length === 0;
        }
        if (openOutBtn) openOutBtn.hidden = !lastCleanOutDir;
    }

    function filteredRows() {
        const q = (searchInput?.value || '').trim().toLowerCase();
        const mode = sortSelect?.value || 'severity';
        let list = rows.filter((r) => {
            const v = r.error ? 'error' : (r.result?.verdict || 'none');
            if (activeFilter === 'detected') {
                if (v !== 'strong' && v !== 'moderate') return false;
            } else if (activeFilter !== 'all' && v !== activeFilter) {
                return false;
            }
            if (q && !(r.name || '').toLowerCase().includes(q)
                  && !(r.rel_path || '').toLowerCase().includes(q)) {
                return false;
            }
            return true;
        });
        if (mode === 'severity') {
            list = list.slice().sort((a, b) => {
                const sa = a.error ? -1 : Number(a.result?.score ?? 0);
                const sb = b.error ? -1 : Number(b.result?.score ?? 0);
                return sb - sa;
            });
        } else if (mode === 'name') {
            list = list.slice().sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        }
        return list;
    }

    function explainRow(r) {
        if (r.error) return `Could not decode file: ${r.error}`;
        const res = r.result || {};
        if (res.detected) {
            const sp = res.spacing_hz ? `${Number(res.spacing_hz).toFixed(1)} Hz` : 'periodic';
            return `Found a steady ${sp} neural-vocoder comb across 1–8 kHz (${res.teeth_1_8k}/${res.teeth_1_8k_total} narrow peaks). Cleaning levels only those peaks and leaves the rest of your mix untouched.`;
        }
        if (res.verdict === 'faint') {
            return 'Only a faint trace was found — below the auto-clean line, so Shimmer leaves this track untouched.';
        }
        return 'No neural-vocoder comb pattern detected across 1–8 kHz. Shimmer skips this track automatically.';
    }

    function renderTable() {
        updateStats();
        const list = filteredRows();
        if (tableWrap) tableWrap.hidden = list.length === 0;
        if (filterEmptyEl) filterEmptyEl.hidden = !(rows.length > 0 && list.length === 0);
        if (!list.length) {
            tbody.innerHTML = '';
            return;
        }
        const html = [];
        for (const r of list) {
            const v = r.error ? 'error' : (r.result?.verdict || 'none');
            const meta = VERDICT_META[v] || VERDICT_META.none;
            const res = r.result || {};
            const score = r.error ? 0 : Number(res.score ?? 0);

            const subParts = [];
            if (r.rel_path && r.rel_path !== r.name) subParts.push(r.rel_path);
            if (r.sr) subParts.push(`${(r.sr / 1000).toFixed(1).replace(/\.0$/, '')} kHz`);
            if (r.duration_s) subParts.push(fmtDur(r.duration_s));

            const isListening = listeningRowId === r.id && abCard && !abCard.hidden;
            const listenLabel = !isListening
                ? 'Listen'
                : (ab.loading ? 'Loading…' : (ab.playing ? 'Pause' : 'Play'));
            const listenCls = isListening ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm';
            const listenBtn = r.path
                ? `<button type="button" class="${listenCls}" data-act="ab" data-id="${r.id}" title="Play and compare Original, Cleaned, and Removed">${listenLabel}</button>`
                : '';
            const cleanBtn = (r.path && res.detected)
                ? `<button type="button" class="btn btn-secondary btn-sm" data-act="clean" data-id="${r.id}" title="Export a vocoder-cleaned copy of this track (no mastering)">Clean</button>`
                : '';
            const openBtn = r.path
                ? `<button type="button" class="btn btn-ghost btn-sm" data-act="master" data-id="${r.id}" title="Open this track in Master">Master</button>`
                : '';
            const revealBtn = r.path
                ? `<button type="button" class="btn btn-ghost btn-sm" data-act="reveal" data-id="${r.id}" title="${r.cleaned_out_path ? 'Show cleaned file in Explorer' : 'Show file in Explorer'}">${r.cleaned_out_path ? 'Show cleaned' : 'Folder'}</button>`
                : '';

            const cleanedTag = r.cleaned_after
                ? `<div class="det-cleaned-pill">✓ Cleaned → ${esc((VERDICT_META[r.cleaned_after.verdict] || VERDICT_META.none).label)} (${Number(r.cleaned_after.score ?? 0).toFixed(1)})</div>`
                : '';

            html.push(`
                <tr class="det-row${isListening ? ' is-listening' : ''}" data-id="${r.id}">
                    <td><span class="det-badge ${meta.cls}" title="${esc(meta.full)}">${esc(meta.label)}</span></td>
                    <td>
                        <div class="det-track-name">${esc(r.name)}</div>
                        ${subParts.length ? `<div class="det-track-sub">${esc(subParts.join(' · '))}</div>` : ''}
                        ${cleanedTag}
                    </td>
                    <td class="det-score-cell">
                        <div>${r.error ? '—' : score.toFixed(1)}</div>
                        <div class="det-meter"><i style="width:${Math.max(0, Math.min(100, score)).toFixed(0)}%;background:${meta.bar};"></i></div>
                    </td>
                    <td><div class="det-actions">${listenBtn}${cleanBtn}${openBtn}${revealBtn}</div></td>
                </tr>
            `);

            if (expandedId === r.id) {
                const gridTxt = res.spacing_hz ? `${Number(res.spacing_hz).toFixed(1)} Hz` : '—';
                const teethTxt = `${res.teeth_1_8k ?? 0}/${res.teeth_1_8k_total ?? 0}`;
                const excessTxt = `${fmtSigned(res.mid_net_db)} / ${fmtSigned(res.side_net_db)} dB`;
                const ac = res.hull_ac || {};
                const acTxt = `${Number(ac['1x'] ?? 0).toFixed(2)} / ${Number(ac['2x'] ?? 0).toFixed(2)}`;
                const peaks = (res.top_teeth_hz || []).map((h) => `${(Number(h) / 1000).toFixed(2)} kHz`);
                const hiPct = Number.isFinite(res.hit_frac_8_20k)
                    ? `${Math.round(res.hit_frac_8_20k * 100)}% active`
                    : '';
                html.push(`
                    <tr class="det-detail-row">
                        <td colspan="4">
                            <div>${esc(explainRow(r))}</div>
                            ${!r.error ? `
                                <div class="det-detail-grid">
                                    <span><b>Grid:</b> ${esc(gridTxt)}</span>
                                    <span><b>1–8 kHz peaks:</b> ${esc(teethTxt)}</span>
                                    <span><b>Mid / Side:</b> ${esc(excessTxt)}</span>
                                    <span><b>Max peak:</b> ${fmtSigned(res.mid_max_db, 1)} dB</span>
                                    <span><b>Hull AC:</b> ${esc(acTxt)}</span>
                                    ${hiPct ? `<span><b>8–20 kHz:</b> ${esc(hiPct)}</span>` : ''}
                                </div>
                                ${peaks.length ? `<div class="det-peaks">Strongest peaks: ${esc(peaks.join(' · '))}</div>` : ''}
                            ` : ''}
                        </td>
                    </tr>
                `);
            }
        }
        tbody.innerHTML = html.join('');
    }

    // ── Step 3: Clean-only export stream ────────────────────────────────
    function stopCleanOnly() {
        if (activeClean) {
            activeClean.abort();
            activeClean = null;
        }
        if (cleanAllBtn) {
            cleanAllBtn.classList.remove('btn-secondary');
            cleanAllBtn.classList.add('btn-primary');
        }
        updateStats();
    }

    function runCleanOnly(paths) {
        if (activeClean) {
            stopCleanOnly();
            if (cleanProgText) cleanProgText.textContent = 'Cleaning stopped.';
            return;
        }
        if (!paths || !paths.length) return;
        showError('');
        if (cleanProgWrap) cleanProgWrap.hidden = false;
        if (cleanProgText) cleanProgText.textContent = `Cleaning 0 of ${paths.length}…`;
        if (cleanProgPct) cleanProgPct.textContent = '0%';
        if (cleanProgFill) cleanProgFill.style.width = '0%';
        if (cleanAllBtn) {
            cleanAllBtn.textContent = 'Stop cleaning';
            cleanAllBtn.disabled = false;
            cleanAllBtn.classList.remove('btn-primary');
            cleanAllBtn.classList.add('btn-secondary');
        }
        const rootFolder = folderInput.value.trim();
        activeClean = cleanCombOnlyStream(
            { paths, root_folder: rootFolder, output_folder: customOutDir },
            {
                onMessage: (msg) => {
                    if (msg.type === 'start' && msg.output_folder) {
                        lastCleanOutDir = msg.output_folder;
                        updateOutDisplay();
                        if (openOutBtn) openOutBtn.hidden = false;
                    } else if (msg.type === 'file') {
                        const pct = msg.total ? Math.round((msg.index / msg.total) * 100) : 100;
                        if (cleanProgText) cleanProgText.textContent = `Cleaned ${msg.index} of ${msg.total} · ${msg.name}`;
                        if (cleanProgPct) cleanProgPct.textContent = `${pct}%`;
                        if (cleanProgFill) cleanProgFill.style.width = `${pct}%`;
                        const target = rows.find((r) => r.path === msg.path);
                        if (target && !msg.error && !msg.skipped && msg.after) {
                            target.cleaned_after = msg.after;
                            target.cleaned_out_path = msg.out_path || '';
                        }
                        renderTable();
                    } else if (msg.type === 'done') {
                        if (msg.output_folder) lastCleanOutDir = msg.output_folder;
                        updateOutDisplay();
                        if (cleanProgText) {
                            cleanProgText.textContent = `Done: ${msg.cleaned} cleaned, ${msg.skipped} skipped in ${msg.elapsed_s}s`;
                        }
                        if (cleanProgPct) cleanProgPct.textContent = '100%';
                        if (cleanProgFill) cleanProgFill.style.width = '100%';
                        if (openOutBtn) openOutBtn.hidden = false;
                    }
                },
                onError: (err) => {
                    showError(err.message || 'Clean-only failed.');
                    stopCleanOnly();
                },
                onDone: () => {
                    activeClean = null;
                    stopCleanOnly();
                },
            },
        );
    }

    // ── Simple 1/2/3 A/B Compare Player (Web Audio gapless 3-deck) ──────
    function ensureAudioCtx() {
        if (!ab.ctx) {
            const AC = window.AudioContext || window.webkitAudioContext;
            ab.ctx = new AC();
        }
        if (ab.ctx.state === 'suspended') ab.ctx.resume().catch(() => {});
        return ab.ctx;
    }

    function currentBoostLinear() {
        const val = abBoostSel ? abBoostSel.value : 'auto';
        const db = val === 'auto' ? ab.autoBoostDb : Number(val || 0);
        return Math.pow(10, (Number.isFinite(db) ? db : 0) / 20);
    }

    function abPos() {
        if (!ab.playing || !ab.ctx) return ab.offset;
        const raw = ab.offset + (ab.ctx.currentTime - ab.startedAt);
        if (ab.duration > 0) {
            if (abLoopChk && abLoopChk.checked) return ((raw % ab.duration) + ab.duration) % ab.duration;
            return Math.min(ab.duration, raw);
        }
        return raw;
    }

    function stopABNodes() {
        if (ab.sources) {
            for (const s of Object.values(ab.sources)) {
                try { s.onended = null; s.stop(); } catch (_) {}
            }
        }
        ab.sources = null;
        ab.gains = null;
        ab.playing = false;
        if (ab.raf) { cancelAnimationFrame(ab.raf); ab.raf = 0; }
        if (abPlayBtn) abPlayBtn.textContent = 'Play';
    }

    function applyABGains(immediate = false) {
        if (!ab.gains || !ab.ctx) return;
        const now = ab.ctx.currentTime;
        const ramp = immediate ? 0.002 : 0.015;
        for (const key of ['orig', 'clean', 'removed']) {
            const g = ab.gains[key];
            if (!g) continue;
            const target = key === ab.arm ? (key === 'removed' ? currentBoostLinear() : 1.0) : 0.0;
            g.gain.cancelScheduledValues(now);
            g.gain.setValueAtTime(g.gain.value, now);
            g.gain.linearRampToValueAtTime(target, now + ramp);
        }
    }

    function setABArm(arm) {
        ab.arm = arm;
        abArmBtns.forEach((b) => b.classList.toggle('active', b.dataset.abArm === arm));
        applyABGains(false);
        drawABWave();
    }

    function drawABWave() {
        if (!abWaveCanvas) return;
        const dpr = window.devicePixelRatio || 1;
        const w = abWaveCanvas.clientWidth || 600;
        const h = abWaveCanvas.clientHeight || 60;
        if (abWaveCanvas.width !== Math.round(w * dpr) || abWaveCanvas.height !== Math.round(h * dpr)) {
            abWaveCanvas.width = Math.round(w * dpr);
            abWaveCanvas.height = Math.round(h * dpr);
        }
        const ctx = abWaveCanvas.getContext('2d');
        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, w, h);
        const peaks = ab.peaks || [];
        const pos = abPos();
        const frac = ab.duration > 0 ? Math.max(0, Math.min(1, pos / ab.duration)) : 0;
        const activeColor = ab.arm === 'clean' ? '#f5a524' : ab.arm === 'removed' ? '#f0526b' : '#8ea3c1';
        if (peaks.length) {
            const bw = w / peaks.length;
            const midY = h / 2;
            for (let i = 0; i < peaks.length; i++) {
                const bh = Math.max(2, peaks[i] * (h - 10));
                const x = i * bw;
                ctx.fillStyle = (i / peaks.length) <= frac ? activeColor : 'rgba(255,255,255,0.18)';
                ctx.fillRect(x + 0.5, midY - bh / 2, Math.max(1, bw - 1), bh);
            }
        }
        const px = frac * w;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(px - 1, 0, 2, h);
        ctx.restore();
        if (abClock) abClock.textContent = `${fmtDur(pos)} / ${fmtDur(ab.duration)}`;
    }

    function startABPlayback(fromOffset) {
        if (!ab.buffers) return;
        const ctx = ensureAudioCtx();
        stopABNodes();
        ab.offset = Math.max(0, Math.min(Math.max(0, ab.duration - 0.05), fromOffset));
        const loop = !!(abLoopChk && abLoopChk.checked);
        ab.sources = {};
        ab.gains = {};
        const t0 = ctx.currentTime + 0.015;
        for (const key of ['orig', 'clean', 'removed']) {
            const src = ctx.createBufferSource();
            src.buffer = ab.buffers[key];
            src.loop = loop;
            const gain = ctx.createGain();
            gain.gain.value = 0;
            src.connect(gain);
            gain.connect(ctx.destination);
            src.start(t0, ab.offset);
            ab.sources[key] = src;
            ab.gains[key] = gain;
        }
        ab.sources.orig.onended = () => {
            if (!loop && ab.playing) {
                ab.offset = 0;
                stopABNodes();
                drawABWave();
                renderTable();
            }
        };
        ab.startedAt = t0;
        ab.playing = true;
        applyABGains(true);
        if (abPlayBtn) abPlayBtn.textContent = 'Pause';
        renderTable();
        const tick = () => {
            if (!ab.playing) return;
            drawABWave();
            ab.raf = requestAnimationFrame(tick);
        };
        ab.raf = requestAnimationFrame(tick);
    }

    function toggleABPlay() {
        if (!ab.buffers) return;
        if (ab.playing) {
            ab.offset = abPos();
            stopABNodes();
            drawABWave();
            renderTable();
        } else {
            startABPlayback(ab.offset);
        }
    }

    function seekAB(newSec, autoPlay = false) {
        if (!ab.buffers || !ab.duration) return;
        const clamped = Math.max(0, Math.min(ab.duration - 0.05, newSec));
        if (ab.playing || autoPlay) {
            startABPlayback(clamped);
        } else {
            ab.offset = clamped;
            drawABWave();
        }
    }

    async function openSimpleAB(row) {
        if (!abCard || !row || !row.path) return;
        // Clicking Listen on the already-loaded track toggles Play/Pause immediately.
        if (listeningRowId === row.id && !abCard.hidden && ab.buffers && !ab.loading) {
            toggleABPlay();
            return;
        }
        // Unlock AudioContext synchronously during the user's click so auto-play works.
        ensureAudioCtx();
        const seq = ++ab.loadSeq;
        listeningRowId = row.id;
        ab.loading = true;
        stopABNodes();
        ab.buffers = null;
        ab.offset = 0;
        ab.duration = 0;
        ab.peaks = [];
        abCard.hidden = false;
        if (abTitle) abTitle.textContent = row.name;
        if (abSub) {
            abSub.classList.remove('is-error');
            abSub.textContent = 'Preparing synced Original, Cleaned, and Removed audio…';
        }
        if (abDelta) abDelta.hidden = true;
        if (abPlayBtn) { abPlayBtn.disabled = true; abPlayBtn.textContent = 'Loading…'; }
        drawABWave();
        renderTable();
        abCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

        try {
            const info = await prepareCombAudition({
                path: row.path,
                cleanedPath: row.cleaned_out_path || '',
            });
            if (seq !== ab.loadSeq) return;
            ab.duration = Number(info.duration_s || 0);
            ab.peaks = info.peaks || [];
            ab.autoBoostDb = Number(info.auto_boost_db ?? 18);
            const b = info.before || {};
            const a = info.after || {};
            if (abDelta) {
                const aLbl = (VERDICT_META[a.verdict] || VERDICT_META.none).label;
                abDelta.textContent = `${Number(b.score ?? 0).toFixed(1)} → ${aLbl} (${Number(a.score ?? 0).toFixed(1)})`;
                abDelta.hidden = false;
            }
            if (abRemSub) {
                abRemSub.textContent = `Only what was removed (${info.removed_rel_db} dB · auto +${ab.autoBoostDb.toFixed(0)} dB)`;
            }
            if (abSub) abSub.textContent = 'Decoding 3 synced tracks…';
            drawABWave();

            const ctx = ensureAudioCtx();
            const [bOrig, bClean, bRem] = await Promise.all(
                ['orig', 'clean', 'removed'].map(async (k) => {
                    const resp = await fetch(info.urls[k]);
                    if (!resp.ok) throw new Error(`Failed to load ${k}`);
                    const arr = await resp.arrayBuffer();
                    return ctx.decodeAudioData(arr);
                }),
            );
            if (seq !== ab.loadSeq) return;
            ab.loading = false;
            ab.buffers = { orig: bOrig, clean: bClean, removed: bRem };
            ab.duration = bOrig.duration || ab.duration;
            if (abPlayBtn) abPlayBtn.disabled = false;
            if (abSub) {
                abSub.textContent = 'Press 1 Original · 2 Cleaned · 3 Removed · Space Play/Pause · ←/→ ±5s';
            }
            setABArm('orig');
            startABPlayback(0);
        } catch (err) {
            if (seq !== ab.loadSeq) return;
            ab.loading = false;
            if (abSub) {
                abSub.classList.add('is-error');
                abSub.textContent = err.message || 'Could not prepare A/B audio.';
            }
            if (abPlayBtn) { abPlayBtn.disabled = true; abPlayBtn.textContent = 'Play'; }
            renderTable();
        }
    }

    // ── Event wiring ────────────────────────────────────────────────────
    abArmBtns.forEach((b) => b.addEventListener('click', () => setABArm(b.dataset.abArm)));
    if (abPlayBtn) abPlayBtn.addEventListener('click', toggleABPlay);
    if (abBackBtn) abBackBtn.addEventListener('click', () => seekAB(abPos() - 5));
    if (abFwdBtn) abFwdBtn.addEventListener('click', () => seekAB(abPos() + 5));
    if (abLoopChk) abLoopChk.addEventListener('change', () => { if (ab.playing) startABPlayback(abPos()); });
    if (abBoostSel) abBoostSel.addEventListener('change', () => applyABGains(false));
    if (abClose) {
        abClose.addEventListener('click', () => {
            stopABNodes();
            listeningRowId = null;
            if (abCard) abCard.hidden = true;
            renderTable();
        });
    }
    if (abWaveWrap) {
        abWaveWrap.addEventListener('click', (e) => {
            if (!ab.duration) return;
            const rect = abWaveWrap.getBoundingClientRect();
            const f = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
            seekAB(f * ab.duration, true);
        });
    }
    document.addEventListener('keydown', (e) => {
        if (document.body.dataset.tab !== 'detector' || !abCard || abCard.hidden) return;
        const tag = (e.target && e.target.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
        if (e.key === '1') { e.preventDefault(); setABArm('orig'); }
        else if (e.key === '2') { e.preventDefault(); setABArm('clean'); }
        else if (e.key === '3') { e.preventDefault(); setABArm('removed'); }
        else if (e.code === 'Space') { e.preventDefault(); toggleABPlay(); }
        else if (e.key === 'ArrowLeft') { e.preventDefault(); seekAB(abPos() - 5); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); seekAB(abPos() + 5); }
    });
    document.querySelectorAll('.tab[data-tab]').forEach((t) => {
        t.addEventListener('click', () => {
            if (t.dataset.tab !== 'detector' && ab.playing) {
                ab.offset = abPos();
                stopABNodes();
                drawABWave();
            }
        });
    });

    tbody.addEventListener('click', async (ev) => {
        const btn = ev.target.closest('button[data-act]');
        if (btn) {
            ev.stopPropagation();
            const id = Number(btn.dataset.id);
            const row = rows.find((r) => r.id === id);
            if (!row || !row.path) return;
            if (btn.dataset.act === 'ab') {
                openSimpleAB(row);
            } else if (btn.dataset.act === 'clean') {
                runCleanOnly([row.path]);
            } else if (btn.dataset.act === 'master') {
                document.dispatchEvent(new CustomEvent('shimmer:open-local-path', {
                    detail: { path: row.path, name: row.name },
                }));
            } else if (btn.dataset.act === 'reveal') {
                try { await revealPath(row.cleaned_out_path || row.path); } catch (_) {}
            }
            return;
        }
        const tr = ev.target.closest('tr.det-row');
        if (!tr) return;
        const id = Number(tr.dataset.id);
        expandedId = expandedId === id ? null : id;
        renderTable();
    });

    pillBtns.forEach((b) => {
        b.addEventListener('click', () => {
            activeFilter = b.dataset.filter || 'all';
            renderTable();
        });
    });
    if (searchInput) searchInput.addEventListener('input', renderTable);
    if (sortSelect) sortSelect.addEventListener('change', renderTable);
    if (folderInput) folderInput.addEventListener('input', updateOutDisplay);

    if (clearBtn) {
        clearBtn.addEventListener('click', () => {
            stopABNodes();
            if (abCard) abCard.hidden = true;
            listeningRowId = null;
            rows = [];
            expandedId = null;
            activeFilter = 'all';
            lastCleanOutDir = '';
            showError('');
            setScanProgress('', null, false);
            if (cleanProgWrap) cleanProgWrap.hidden = true;
            renderTable();
        });
    }

    if (browseBtn) {
        browseBtn.addEventListener('click', async () => {
            browseBtn.disabled = true;
            showError('');
            try {
                const picked = await browseFolder({
                    initialDir: folderInput.value.trim(),
                    title: 'Select folder to scan for AI vocoder artifacts',
                });
                if (picked) {
                    folderInput.value = picked;
                    customOutDir = '';
                    lastCleanOutDir = '';
                    try { localStorage.setItem(LAST_FOLDER_KEY, picked); } catch (_) {}
                    updateOutDisplay();
                }
            } catch (err) {
                showError(err.message || 'Could not open folder picker — paste a folder path directly.');
            } finally {
                browseBtn.disabled = false;
            }
        });
    }

    if (outBrowseBtn) {
        outBrowseBtn.addEventListener('click', async () => {
            outBrowseBtn.disabled = true;
            try {
                const picked = await browseFolder({
                    initialDir: customOutDir || folderInput.value.trim(),
                    title: 'Select output folder for cleaned tracks',
                });
                if (picked) {
                    customOutDir = picked;
                    updateOutDisplay();
                }
            } catch (err) {
                showError(err.message || 'Could not open folder picker.');
            } finally {
                outBrowseBtn.disabled = false;
            }
        });
    }

    if (cleanAllBtn) {
        cleanAllBtn.addEventListener('click', () => {
            if (activeClean) { runCleanOnly([]); return; }
            const paths = rows.filter((r) => !r.error && r.path && r.result?.detected).map((r) => r.path);
            runCleanOnly(paths);
        });
    }

    if (openOutBtn) {
        openOutBtn.addEventListener('click', async () => {
            if (lastCleanOutDir) {
                try { await revealPath(lastCleanOutDir); } catch (_) {}
            }
        });
    }

    function stopFolderScan() {
        if (activeScan) {
            activeScan.abort();
            activeScan = null;
        }
        setScanning(false);
    }

    if (scanBtn) {
        scanBtn.addEventListener('click', () => {
            if (activeScan) {
                stopFolderScan();
                setScanProgress(`Stopped (${rows.length} scanned)`, null, false);
                return;
            }
            const folder = folderInput.value.trim();
            if (!folder) {
                showError('Pick or paste a folder path first.');
                return;
            }
            try { localStorage.setItem(LAST_FOLDER_KEY, folder); } catch (_) {}
            showError('');
            stopABNodes();
            if (abCard) abCard.hidden = true;
            listeningRowId = null;
            rows = [];
            expandedId = null;
            activeFilter = 'all';
            lastCleanOutDir = '';
            if (cleanProgWrap) cleanProgWrap.hidden = true;
            renderTable();
            setScanning(true);
            setScanProgress('Starting folder scan…', 0, true);

            activeScan = scanCombFolderStream(
                { folder, recursive: !!(recursiveChk && recursiveChk.checked) },
                {
                    onMessage: (msg) => {
                        if (msg.type === 'start') {
                            if (msg.total === 0) {
                                setScanProgress('No audio files found in that folder.', 100, false);
                            } else {
                                setScanProgress(`Scanning 0 of ${msg.total}…`, 0, true);
                            }
                        } else if (msg.type === 'file') {
                            rows.push({ id: nextId++, ...msg });
                            const pct = msg.total ? Math.round((msg.index / msg.total) * 100) : 100;
                            setScanProgress(`Scanning ${msg.index} of ${msg.total} · ${msg.name}`, pct, true);
                            renderTable();
                        } else if (msg.type === 'done') {
                            setScanProgress(
                                `Scanned ${msg.total} track${msg.total === 1 ? '' : 's'} in ${msg.elapsed_s}s · ${msg.detected} flagged`,
                                null,
                                false,
                            );
                        }
                    },
                    onError: (err) => {
                        showError(err.message || 'Folder scan failed.');
                        setScanProgress('', null, false);
                        stopFolderScan();
                    },
                    onDone: () => {
                        activeScan = null;
                        setScanning(false);
                    },
                },
            );
        });
    }

    async function scanSingleFiles(fileList) {
        const files = Array.from(fileList || []).filter(Boolean);
        if (!files.length) return;
        showError('');
        for (let i = 0; i < files.length; i++) {
            const f = files[i];
            const pct = Math.round((i / files.length) * 100);
            setScanProgress(`Scanning ${i + 1} of ${files.length} · ${f.name}`, pct, true);
            try {
                const res = await scanCombUpload(f);
                rows.unshift({ id: nextId++, ...res, rel_path: f.name, path: '' });
            } catch (err) {
                rows.unshift({ id: nextId++, name: f.name, rel_path: f.name, path: '', error: err.message });
            }
            renderTable();
        }
        setScanProgress(`Scanned ${files.length} file${files.length === 1 ? '' : 's'}.`, null, false);
    }

    if (dropBtn && fileInput) {
        dropBtn.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', () => {
            scanSingleFiles(fileInput.files);
            fileInput.value = '';
        });
    }

    // Allow dropping files anywhere onto Step 1 card
    if (step1Card) {
        step1Card.addEventListener('dragover', (e) => {
            e.preventDefault();
            step1Card.classList.add('is-over');
        });
        step1Card.addEventListener('dragleave', () => step1Card.classList.remove('is-over'));
        step1Card.addEventListener('drop', (e) => {
            e.preventDefault();
            step1Card.classList.remove('is-over');
            scanSingleFiles(e.dataTransfer?.files);
        });
    }

    renderTable();
}
