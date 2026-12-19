// api.js — Thin wrappers around the FastAPI endpoints.
// Keeps all URL and response-shape knowledge in one place.

async function apiError(res, endpoint, fallback) {
    let msg = fallback || `Request failed (${res.status})`;
    try {
        const text = await res.text();
        if (text) {
            try {
                const body = JSON.parse(text);
                if (body && typeof body.detail === 'string') msg = body.detail;
                else msg = text;
            } catch (_) {
                msg = text;
            }
        }
    } catch (_) {
        // keep fallback
    }
    const err = new Error(msg);
    err.status = res.status;
    err.endpoint = endpoint;
    return err;
}

export async function fetchPresets() {
    const res = await fetch('/api/presets');
    if (!res.ok) throw await apiError(res, '/api/presets', 'Failed to load presets');
    return res.json();
}

export async function fetchSettings() {
    const res = await fetch('/api/settings');
    if (!res.ok) return {};
    return res.json();
}

export async function saveSettings(payload) {
    await fetch('/api/settings', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
    });
}

export async function submitProcess(file, paramsBody, outputFormat, preserveVolume,
                                    trimSilence, trim, saveFolder = '', sessionId = '', {signal} = {}) {
    const form = new FormData();
    if (file instanceof Blob) form.append('file', file);
    // The song's session: the server exports from it, with anything loaded
    // there (a reference track, or a Review Queue local file). The file is the
    // fallback when the session has expired.
    if (sessionId) form.append('session_id', sessionId);
    form.append('params', JSON.stringify(paramsBody));
    form.append('output_format', outputFormat);
    form.append('preserve_volume', preserveVolume ? 'true' : 'false');
    form.append('trim_silence', trimSilence ? 'true' : 'false');
    // Explicit in/out points from the Trim view. Sent only when set, so an
    // untouched track keeps the exact request it sent before this existed.
    if (trim && trim.inS > 0) form.append('trim_in_s', String(trim.inS));
    if (trim && trim.outS != null) form.append('trim_out_s', String(trim.outS));
    if (trim && trim.fadeInS > 0) {
        form.append('fade_in_s', String(trim.fadeInS));
        if (trim.fadeInShape) form.append('fade_in_shape', String(trim.fadeInShape));
        if (Number.isFinite(trim.fadeInTension)) form.append('fade_in_tension', String(trim.fadeInTension));
    }
    if (trim && trim.fadeOutS > 0) {
        form.append('fade_out_s', String(trim.fadeOutS));
        if (trim.fadeOutShape) form.append('fade_out_shape', String(trim.fadeOutShape));
        if (Number.isFinite(trim.fadeOutTension)) form.append('fade_out_tension', String(trim.fadeOutTension));
    }
    // "Save to folder": the server copies the export there as the run
    // ends. Sent only when the user chose a folder for this run.
    if (saveFolder) form.append('save_folder', saveFolder);
    const res = await fetch('/api/process', {method: 'POST', body: form, signal});
    if (!res.ok) throw await apiError(res, '/api/process', `Process failed (${res.status})`);
    return res.json();  // { job_id }
}

export async function cancelJob(jobId) {
    if (!jobId) return {cancelled: false};
    try {
        const res = await fetch(`/api/cancel/${encodeURIComponent(jobId)}`, {method: 'POST'});
        return res.ok ? res.json() : {cancelled: false};
    } catch (_) {
        return {cancelled: false};
    }
}

export async function fetchRecipe(seed) {
    const clean = String(seed || '').trim().replace(/^#/, '').toLowerCase();
    if (!clean) throw new Error('Enter an 8-character seed.');
    const res = await fetch(`/api/recipe/${encodeURIComponent(clean)}`);
    if (!res.ok) {
        let detail = `Seed #${clean} not found`;
        try {
            const body = await res.json();
            if (body && body.detail) detail = body.detail;
        } catch (_) {}
        throw new Error(detail);
    }
    return res.json(); // { recipe }
}

export async function fetchRecipesInfo() {
    try {
        const res = await fetch('/api/recipes');
        if (!res.ok) return { recipes: [], recipes_dir: '' };
        const d = await res.json();
        return {
            recipes: Array.isArray(d.recipes) ? d.recipes : [],
            recipes_dir: typeof d.recipes_dir === 'string' ? d.recipes_dir : '',
        };
    } catch (_) {
        return { recipes: [], recipes_dir: '' };
    }
}

export async function fetchRecipes() {
    const info = await fetchRecipesInfo();
    return info.recipes;
}

export function recipeDownloadUrl(seed) {
    const clean = String(seed || '').trim().replace(/^#/, '').toLowerCase();
    return `/api/recipe/${encodeURIComponent(clean)}/download`;
}

// Show a saved file in the OS file manager (the server runs on this
// machine). Used by the Download step when the location is a folder.
export async function revealPath(path) {
    const res = await fetch('/api/reveal', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({path}),
    });
    if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Reveal failed (${res.status})`);
    }
    return res.json();
}

export async function fetchMetrics(jobId) {
    const res = await fetch(`/api/metrics/${jobId}`);
    if (res.status === 202) return null;
    if (!res.ok) throw new Error('Metrics fetch failed');
    return res.json();
}

export function resultUrl(jobId, kind) {
    return `/api/result/${jobId}?kind=${encodeURIComponent(kind)}`;
}

// ─── Live preview ────────────────────────────────────────────────────
// One-time upload returns a session_id; subsequent /api/preview calls
// re-render small WAV slices in-place as the user moves sliders.

export async function uploadFile(file) {
    const form = new FormData();
    form.append('file', file);
    const res = await fetch('/api/upload', {method: 'POST', body: form});
    if (!res.ok) throw await apiError(res, '/api/upload', `Upload failed (${res.status})`);
    return res.json();  // { session_id, sample_rate, channels, duration_s, name }
}

export async function loadLocalFile(path) {
    const res = await fetch('/api/load-local', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({path}),
    });
    if (!res.ok) {
        let msg = `Could not load file (${res.status})`;
        try {
            const body = await res.json();
            if (body && body.detail) msg = body.detail;
        } catch (_) {}
        throw new Error(msg);
    }
    return res.json();
}

export async function saveQueueJson(path, queue, {keepalive = false} = {}) {
    const res = await fetch('/api/save-queue', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({path, queue}),
        keepalive: !!keepalive,
    });
    if (!res.ok) {
        let msg = `Could not save queue JSON (${res.status})`;
        try {
            const body = await res.json();
            if (body && body.detail) msg = body.detail;
        } catch (_) {}
        throw new Error(msg);
    }
    return res.json();
}

export async function scanFolderTags({folder = '', paths = null} = {}) {
    const body = folder ? {folder} : {paths: paths || []};
    const res = await fetch('/api/tags/scan', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body),
    });
    if (!res.ok) {
        let msg = `Could not read tags (${res.status})`;
        try {
            const j = await res.json();
            if (j && j.detail) msg = j.detail;
        } catch (_) {}
        throw new Error(msg);
    }
    return res.json();
}

export async function updateFilesTags(items) {
    const res = await fetch('/api/tags/update', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({items}),
    });
    if (!res.ok) {
        let msg = `Could not update tags (${res.status})`;
        try {
            const j = await res.json();
            if (j && j.detail) msg = j.detail;
        } catch (_) {}
        throw new Error(msg);
    }
    return res.json();
}

export async function updateJobTags(jobId, {tags, renameTo = null} = {}) {
    const res = await fetch(`/api/tags/job/${encodeURIComponent(jobId)}`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({tags, rename_to: renameTo}),
    });
    if (!res.ok) {
        let msg = `Could not update export tags (${res.status})`;
        try {
            const j = await res.json();
            if (j && j.detail) msg = j.detail;
        } catch (_) {}
        throw new Error(msg);
    }
    return res.json();
}

export async function createDesktopShortcut() {
    const res = await fetch('/api/desktop-shortcut', { method: 'POST' });
    if (!res.ok) {
        let msg = `Could not create Desktop icon (${res.status})`;
        try {
            const j = await res.json();
            if (j && j.detail) msg = j.detail;
        } catch (_) {}
        throw new Error(msg);
    }
    return res.json();
}

export async function saveJobToFolder(jobId, folder, kind = '') {
    const res = await fetch('/api/save-job', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({job_id: jobId, folder, ...(kind ? {kind} : {})}),
    });
    if (!res.ok) throw await apiError(res, '/api/save-job', `Could not save to folder (${res.status})`);
    return res.json();
}

// Peak envelope in dBFS over a time range of the resident session — the
// Trim view's drawing data. dB, not linear: the head artifacts this view
// exists to show sit near -50 dBFS and are invisible on a linear waveform.
// kind 'rms' for the whole-song strip, where level dips matter more than
// single peaks.
export async function fetchEnvelope(sessionId, startS, endS, points = 600, kind = 'peak') {
    const q = new URLSearchParams({
        start_s: String(startS), end_s: String(endS), points: String(points), kind,
    });
    const res = await fetch(`/api/envelope/${sessionId}?${q}`);
    if (!res.ok) throw new Error(`Envelope fetch failed (${res.status})`);
    return res.json();  // { start_s, end_s, sample_rate, db: [...] }
}

export async function dropSession(sessionId) {
    if (!sessionId) return;
    try {
        await fetch(`/api/upload/${sessionId}`, {method: 'DELETE'});
    } catch (_) { /* best-effort */ }
}

export async function renderPreview(payload, {signal} = {}) {
    // Single binary response carrying everything one render needs:
    //   [u32 json_len][json meta][u32 wav_len][processed wav][removed wav]
    const res = await fetch('/api/preview', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
        signal,
    });
    if (!res.ok) throw await apiError(res, '/api/preview', `Preview failed (${res.status})`);
    const buf = await res.arrayBuffer();
    const view = new DataView(buf);
    const jsonLen = view.getUint32(0, true);
    const meta = JSON.parse(
        new TextDecoder().decode(new Uint8Array(buf, 4, jsonLen)));
    let off = 4 + jsonLen;
    const wavLen = view.getUint32(off, true);
    off += 4;
    const processed = buf.slice(off, off + wavLen);
    const removed = buf.slice(off + wavLen);
    // meta: { duration_s, sample_rate, render_ms, start_s, end_s,
    //         lufs_original, lufs_processed }
    return {meta, processed, removed};
}

export async function suggestPreset(file, extras = {}) {
    const form = new FormData();
    if (file instanceof Blob) form.append('file', file);
    // Tone plan inputs: family, current mastering and slider overrides,
    // so the suggested EQ is judged the way the run will actually go.
    for (const [k, v] of Object.entries(extras || {})) {
        if (v != null) form.append(k, String(v));
    }
    const res = await fetch('/api/suggest', {method: 'POST', body: form});
    if (!res.ok) throw await apiError(res, '/api/suggest', 'Auto-detect failed');
    return res.json();
}

/** Re-plan the Tone step (suggested EQ) for a file with the current
 *  preset, strength, family, mastering and repair settings. */
export async function fetchTonePlan(file, fields = {}) {
    const form = new FormData();
    if (file instanceof Blob) form.append('file', file);
    for (const [k, v] of Object.entries(fields || {})) {
        if (v != null) form.append(k, String(v));
    }
    const res = await fetch('/api/tone', {method: 'POST', body: form});
    if (!res.ok) throw await apiError(res, '/api/tone', 'Tone plan failed');
    return res.json();  // { tone_plan, analysis, source_tags }
}

export async function fetchToneFamilies() {
    try {
        const res = await fetch('/api/tone/families');
        if (!res.ok) return [];
        return (await res.json()).families || [];
    } catch {
        return [];
    }
}

export async function browseFolder({initialDir, title} = {}) {
    const res = await fetch('/api/browse-folder', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
            initial_dir: initialDir || '',
            title: title || 'Select folder',
        }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.path || null;
}

// ─── Server-Sent Events helper ────────────────────────────────────────
// Returns an EventSource-like iterator but also handles JSON-parsing.

export function openSSE(url, {onMessage, onError, onDone} = {}) {
    const src = new EventSource(url);
    src.onmessage = (ev) => {
        try {
            const data = JSON.parse(ev.data);
            if (onMessage) onMessage(data);
            if (data.done || data.type === 'end') {
                src.close();
                if (onDone) onDone(data);
            }
        } catch (e) {
            if (onError) onError(e);
        }
    };
    src.onerror = (ev) => {
        if (onError) onError(ev);
        src.close();
    };
    return src;
}

export function postBatchStream(payload, {onMessage, onError, onDone} = {}) {
    // FastAPI StreamingResponse is a POST with a streaming body; we use
    // fetch + a ReadableStream reader since EventSource only supports GET.
    const ctrl = new AbortController();
    (async () => {
        try {
            const res = await fetch('/api/batch', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(payload),
                signal: ctrl.signal,
            });
            if (!res.ok) throw await apiError(res, '/api/batch/stream', `Batch failed (${res.status})`);
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buf = '';
            while (true) {
                const {value, done} = await reader.read();
                if (done) break;
                buf += decoder.decode(value, {stream: true});
                let idx;
                while ((idx = buf.indexOf('\n\n')) !== -1) {
                    const chunk = buf.slice(0, idx);
                    buf = buf.slice(idx + 2);
                    const line = chunk.split('\n').find(l => l.startsWith('data: '));
                    if (!line) continue;
                    const json = line.slice(6).trim();
                    if (!json) continue;
                    try {
                        const data = JSON.parse(json);
                        if (onMessage) onMessage(data);
                        if (data.type === 'end' && onDone) onDone(data);
                    } catch (e) {
                        if (onError) onError(e);
                    }
                }
            }
        } catch (e) {
            if (onError) onError(e);
        }
    })();
    return () => ctrl.abort();
}

export function scanCombFolderStream(payload, {onMessage, onError, onDone} = {}) {
    const ctrl = new AbortController();
    fetch('/api/comb/scan-folder', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
        signal: ctrl.signal,
    }).then(async r => {
        if (!r.ok) {
            const txt = await r.text().catch(() => '');
            let msg = `Scan failed (${r.status})`;
            try { const d = JSON.parse(txt); if (d && d.detail) msg = d.detail; } catch (_) {}
            throw new Error(msg);
        }
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        while (true) {
            const {value, done} = await reader.read();
            if (done) break;
            buf += dec.decode(value, {stream: true});
            const parts = buf.split('\n\n');
            buf = parts.pop();
            for (const p of parts) {
                const line = p.trim();
                if (!line.startsWith('data:')) continue;
                try { onMessage?.(JSON.parse(line.slice(5).trim())); } catch (_) {}
            }
        }
        onDone?.();
    }).catch(err => {
        if (err.name !== 'AbortError') onError?.(err);
    });
    return { abort: () => ctrl.abort() };
}

export async function scanCombUpload(file) {
    const fd = new FormData();
    fd.append('file', file);
    const r = await fetch('/api/comb/scan-upload', { method: 'POST', body: fd });
    if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.detail || `Scan failed (${r.status})`);
    }
    return r.json();
}

export function cleanCombOnlyStream(payload, {onMessage, onError, onDone} = {}) {
    const ctrl = new AbortController();
    fetch('/api/comb/clean-only', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
        signal: ctrl.signal,
    }).then(async r => {
        if (!r.ok) {
            const txt = await r.text().catch(() => '');
            let msg = `Clean failed (${r.status})`;
            try { const d = JSON.parse(txt); if (d && d.detail) msg = d.detail; } catch (_) {}
            if (r.status === 404 && (msg === 'Not Found' || msg.startsWith('Clean failed'))) {
                msg = 'Server update not loaded yet — close and restart Shimmer (start.bat), then try again.';
            }
            throw new Error(msg);
        }
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        while (true) {
            const {value, done} = await reader.read();
            if (done) break;
            buf += dec.decode(value, {stream: true});
            const parts = buf.split('\n\n');
            buf = parts.pop();
            for (const p of parts) {
                const line = p.trim();
                if (!line.startsWith('data:')) continue;
                try { onMessage?.(JSON.parse(line.slice(5).trim())); } catch (_) {}
            }
        }
        onDone?.();
    }).catch(err => {
        if (err.name !== 'AbortError') onError?.(err);
    });
    return { abort: () => ctrl.abort() };
}

export async function prepareCombAudition({path, cleanedPath = ''} = {}) {
    const r = await fetch('/api/comb/audition', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ path, cleaned_path: cleanedPath }),
    });
    if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        let msg = d.detail || `Audition failed (${r.status})`;
        if (r.status === 404 && (!d.detail || d.detail === 'Not Found')) {
            msg = 'A/B audio player needs a quick restart — close and re-run Shimmer (start.bat), then click Listen again.';
        }
        throw new Error(msg);
    }
    return r.json();
}
