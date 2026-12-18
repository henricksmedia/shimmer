// errors.js — Two-tier error handling for Shimmer:
//   Tier 1: Plain-English headline + next step (~8th-grade reading level)
//   Tier 2: Collapsible technical details + 1-click "Copy details" formatted
//           for developers and AI debugging (exact error, file:line, stack,
//           API route/status, version, active tab).

const MAX_TOASTS = 3;
const DEDUPE_MS = 2500;
const recentKeys = new Map();

function activeTabName() {
    const btn = document.querySelector('.rail .tab.active, .rail .nav-btn.active');
    return btn ? (btn.dataset.tab || btn.textContent.trim().split('\n')[0]) : 'unknown';
}

function appVersion() {
    const el = document.querySelector('.rail-ver, #app-version, [data-shimmer-version]');
    if (el) return (el.dataset.shimmerVersion || el.textContent || '').trim();
    return '';
}

function extractRawMessage(err) {
    if (!err) return 'Unknown error';
    if (typeof err === 'string') {
        const s = err.trim();
        // FastAPI often returns raw JSON string like {"detail":"..."}
        if (s.startsWith('{') && s.endsWith('}')) {
            try {
                const parsed = JSON.parse(s);
                if (parsed && typeof parsed.detail === 'string') return parsed.detail;
                if (parsed && typeof parsed.message === 'string') return parsed.message;
            } catch (_) {
                // keep original string
            }
        }
        return s || 'Unknown error';
    }
    const name = err.name && err.name !== 'Error' ? `${err.name}: ` : '';
    const msg = typeof err.message === 'string' ? err.message : String(err);
    // Clean nested FastAPI JSON detail if present
    if (msg.trim().startsWith('{') && msg.trim().endsWith('}')) {
        try {
            const parsed = JSON.parse(msg);
            if (parsed && typeof parsed.detail === 'string') return `${name}${parsed.detail}`;
        } catch (_) {
            // ignore
        }
    }
    return `${name}${msg}`.trim();
}

function extractSource(err, context = {}) {
    if (context.filename) {
        const cleanFile = String(context.filename).replace(/^https?:\/\/[^/]+/, '');
        const loc = [cleanFile];
        if (context.lineno) loc.push(context.lineno);
        if (context.colno) loc.push(context.colno);
        return loc.join(':');
    }
    const stack = err && typeof err.stack === 'string' ? err.stack : '';
    const m = stack.match(/(?:https?:\/\/[^/\s)]+)?(\/static\/[^\s)]+:\d+:\d+)/);
    return m ? m[1] : '';
}

function cleanStack(err) {
    const raw = err && typeof err.stack === 'string' ? err.stack : '';
    if (!raw) return '';
    return raw
        .split('\n')
        .slice(0, 8)
        .map((line) => line.replace(/https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/g, ''))
        .join('\n')
        .trim();
}

export function isBenignAbort(err) {
    if (!err) return false;
    if (err.cancelled === true || err.name === 'AbortError') return true;
    const msg = typeof err === 'string' ? err : String(err.message || '');
    return /^cancelled$/i.test(msg.trim());
}

/**
 * Translate any JS, HTTP, or Python backend error into a two-tier object:
 * plain English on top + structured technical details underneath.
 */
export function classifyError(err, context = {}) {
    const raw = extractRawMessage(err);
    const low = raw.toLowerCase();
    const status = Number(context.status || (err && err.status) || 0) || null;
    const endpoint = context.endpoint || (err && err.endpoint) || '';
    const where = context.where || '';
    const source = extractSource(err, context);
    const stack = cleanStack(err);

    let code = 'UNEXPECTED_ERROR';
    let title = 'Something went wrong in Shimmer';
    let plain = 'Your original audio file was not changed. Try again, or reload the page.';
    let severity = 'error';
    let actionKind = 'reload'; // 'reload' | 'none'

    if (
        low.includes('failed to fetch')
        || low.includes('networkerror')
        || low.includes('err_connection_refused')
        || low.includes('load failed')
    ) {
        code = 'ENGINE_OFFLINE';
        title = 'Shimmer’s local engine isn’t running';
        plain = 'Start Shimmer from your Desktop icon or Shimmer.bat, then click Reload.';
        actionKind = 'reload';
    } else if (
        low.includes('unknown session_id')
        || (status === 404 && low.includes('session'))
    ) {
        code = 'SESSION_EXPIRED';
        title = 'Shimmer restarted in the background';
        plain = 'Drop your track again (or open it from Recent Sessions). Your draft settings are saved.';
        severity = 'warn';
        actionKind = 'none';
    } else if (
        low.includes('winerror 32')
        || low.includes('being used by another process')
        || low.includes('permissionerror')
        || low.includes('permission denied')
        || low.includes('ebusy')
        || low.includes('eacces')
    ) {
        code = 'FILE_LOCKED';
        title = 'Another app is using that file';
        plain = 'Close the audio file in your media player or DAW, then try again.';
        severity = 'warn';
        actionKind = 'none';
    } else if (
        low.includes('libsndfile')
        || low.includes('format not recognised')
        || low.includes('encodingerror')
        || low.includes('unable to decode audio')
        || low.includes('not a valid audio')
    ) {
        code = 'AUDIO_DECODE';
        title = 'Shimmer couldn’t read this audio file';
        plain = 'Check that it’s a valid WAV, FLAC, MP3, M4A, or OGG file and isn’t empty or damaged.';
        severity = 'warn';
        actionKind = 'none';
    } else if (low.includes('unsupported output format')) {
        code = 'UNSUPPORTED_FORMAT';
        title = 'That export format isn’t available';
        plain = 'Pick WAV, FLAC, MP3, or M4A in Zone 3 and try again.';
        severity = 'warn';
        actionKind = 'none';
    } else if (
        low.includes('stems not separated')
        || (status === 409 && low.includes('stems'))
    ) {
        code = 'STEMS_NOT_READY';
        title = 'Separate stems first';
        plain = 'Click Separate Stems before previewing or exporting a remix.';
        severity = 'warn';
        actionKind = 'none';
    } else if (
        low.includes('no space left')
        || low.includes('enospc')
        || low.includes('disk full')
    ) {
        code = 'DISK_FULL';
        title = 'Your drive is out of space';
        plain = 'Free up some disk space or pick a different save folder in Settings.';
        actionKind = 'none';
    } else if (low.includes('ffmpeg') || low.includes('ffprobe')) {
        code = 'FFMPEG_ERROR';
        title = 'Audio converter (FFmpeg) hit an error';
        plain = 'WAV and FLAC work without FFmpeg. For MP3 or M4A, check that FFmpeg is installed.';
        actionKind = 'none';
    } else if (
        low.includes('not found')
        || low.includes('no such file')
        || low.includes('winerror 2')
        || low.includes('winerror 3')
        || low.includes('moved or deleted')
    ) {
        code = 'PATH_NOT_FOUND';
        title = 'That file or folder couldn’t be found';
        plain = 'It may have been moved or renamed. Pick the file or folder again.';
        severity = 'warn';
        actionKind = 'none';
    } else if (
        low.includes('syntaxerror')
        || low.includes('referenceerror')
        || low.includes('typeerror')
        || low.includes('cannot read properties')
        || low.includes('is not defined')
        || low.includes('is not a function')
    ) {
        code = low.includes('syntaxerror') ? 'JS_SYNTAX' : 'JS_RUNTIME';
        title = 'A screen error stopped part of Shimmer';
        plain = 'Try reloading the page. If it keeps happening, click Copy details to share with support or your AI assistant.';
        actionKind = 'reload';
    } else if (status && status >= 500) {
        code = `HTTP_${status}`;
        title = 'Shimmer’s audio engine hit an unexpected error';
        plain = 'Your original file is untouched. Try again, or click Copy details to see the exact cause.';
        actionKind = 'none';
    } else if (status && status >= 400) {
        code = `HTTP_${status}`;
        title = 'Shimmer couldn’t complete that request';
        plain = raw.length <= 140 ? raw : 'Check your inputs and try again, or open Technical details below.';
        severity = 'warn';
        actionKind = 'none';
    }

    return {
        code,
        severity,
        title,
        plain,
        actionKind,
        tech: {
            code,
            where: where || activeTabName(),
            raw,
            source,
            endpoint,
            status,
            stack,
            tab: activeTabName(),
            version: appVersion(),
            time: new Date().toISOString(),
        },
    };
}

/**
 * Paste-ready Markdown diagnostic block for developers & AI debugging.
 */
export function formatTechReport(info) {
    const t = info.tech || {};
    const lines = [
        `### Shimmer Diagnostic (${t.code || 'ERROR'})`,
        `- **Summary:** ${info.title}`,
        `- **Where:** ${t.where || 'unknown'} (tab: ${t.tab || 'unknown'})`,
        `- **Error:** \`${t.raw || 'unknown'}\``,
    ];
    if (t.endpoint) {
        lines.push(`- **Endpoint:** \`${t.endpoint}\`${t.status ? ` (HTTP ${t.status})` : ''}`);
    } else if (t.status) {
        lines.push(`- **HTTP Status:** ${t.status}`);
    }
    if (t.source) lines.push(`- **Location:** \`${t.source}\``);
    if (t.version) lines.push(`- **Version:** ${t.version}`);
    lines.push(`- **Time:** ${t.time || new Date().toISOString()}`);
    if (t.stack) {
        lines.push('', '```text', t.stack, '```');
    }
    return lines.join('\n');
}

function copyText(text, btn) {
    const done = () => {
        if (!btn) return;
        const prev = btn.textContent;
        btn.textContent = 'Copied ✓';
        btn.disabled = true;
        setTimeout(() => {
            btn.textContent = prev;
            btn.disabled = false;
        }, 1600);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
        fallbackCopy(text, done);
    }
}

function fallbackCopy(text, cb) {
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        cb();
    } catch (_) {
        // ignore
    }
}

function buildTechBlock(info) {
    const wrap = document.createElement('div');
    wrap.className = 'sh-err-tech-wrap';

    const bar = document.createElement('div');
    bar.className = 'sh-err-tech-bar';

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'sh-err-link';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.textContent = '▸ Technical details';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'sh-err-copy';
    copyBtn.title = 'Copy structured error details for support or AI debugging';
    copyBtn.textContent = 'Copy details';
    copyBtn.addEventListener('click', () => copyText(formatTechReport(info), copyBtn));

    const pre = document.createElement('pre');
    pre.className = 'sh-err-pre';
    pre.hidden = true;
    const t = info.tech;
    const parts = [`[${t.code}] ${t.raw}`];
    if (t.endpoint) parts.push(`Endpoint: ${t.endpoint}${t.status ? ` (HTTP ${t.status})` : ''}`);
    if (t.source) parts.push(`Location: ${t.source}`);
    if (t.where) parts.push(`Area: ${t.where}`);
    if (t.stack) parts.push(`\n${t.stack}`);
    pre.textContent = parts.join('\n');

    toggle.addEventListener('click', () => {
        const open = pre.hidden;
        pre.hidden = !open;
        toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        toggle.textContent = open ? '▾ Hide technical details' : '▸ Technical details';
    });

    bar.append(toggle, copyBtn);
    wrap.append(bar, pre);
    return wrap;
}

function ensureHost() {
    let host = document.getElementById('shimmer-err-host');
    if (!host) {
        host = document.createElement('div');
        host.id = 'shimmer-err-host';
        host.className = 'sh-err-host';
        host.setAttribute('role', 'alert');
        host.setAttribute('aria-live', 'assertive');
        document.body.appendChild(host);
    }
    return host;
}

/**
 * Show a non-blocking two-tier error toast (plain English + collapsible tech details).
 */
export function reportError(err, context = {}) {
    if (isBenignAbort(err)) return null;
    const info = classifyError(err, context);

    // Deduplicate identical errors firing in a tight burst
    const key = `${info.code}|${info.tech.raw}|${info.tech.where}`;
    const now = Date.now();
    if (recentKeys.has(key) && now - recentKeys.get(key) < DEDUPE_MS) {
        return info;
    }
    recentKeys.set(key, now);

    const host = ensureHost();
    while (host.children.length >= MAX_TOASTS) {
        host.firstElementChild.remove();
    }

    const card = document.createElement('div');
    card.className = `sh-err-card is-${info.severity}`;

    const top = document.createElement('div');
    top.className = 'sh-err-top';

    const ico = document.createElement('span');
    ico.className = 'ms sh-err-ico';
    ico.setAttribute('aria-hidden', 'true');
    ico.textContent = info.severity === 'warn' ? 'warning' : 'error';

    const body = document.createElement('div');
    body.className = 'sh-err-body';

    const titleEl = document.createElement('div');
    titleEl.className = 'sh-err-title';
    titleEl.textContent = info.title;

    const plainEl = document.createElement('div');
    plainEl.className = 'sh-err-plain';
    plainEl.textContent = info.plain;

    body.append(titleEl, plainEl);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'sh-err-close';
    closeBtn.setAttribute('aria-label', 'Dismiss error');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => card.remove());

    top.append(ico, body, closeBtn);
    card.appendChild(top);

    const actions = document.createElement('div');
    actions.className = 'sh-err-actions';
    if (context.action && typeof context.action.onClick === 'function') {
        const actBtn = document.createElement('button');
        actBtn.type = 'button';
        actBtn.className = 'sh-err-act';
        actBtn.textContent = context.action.label || 'Try again';
        actBtn.addEventListener('click', () => {
            card.remove();
            context.action.onClick();
        });
        actions.appendChild(actBtn);
    } else if (info.actionKind === 'reload') {
        const reloadBtn = document.createElement('button');
        reloadBtn.type = 'button';
        reloadBtn.className = 'sh-err-act';
        reloadBtn.textContent = 'Reload page';
        reloadBtn.addEventListener('click', () => window.location.reload());
        actions.appendChild(reloadBtn);
    }
    if (actions.children.length) card.appendChild(actions);

    card.appendChild(buildTechBlock(info));
    host.appendChild(card);

    // Keep full error visible in DevTools for power users too
    if (typeof console !== 'undefined' && console.error) {
        console.error(`[Shimmer ${info.code}]`, info.tech.raw, err || '');
    }
    return info;
}

/**
 * Render the same two-tier error card inline inside an existing error container
 * (e.g. Master Export modal `#process-modal-error` or AI Detector `#det-error`).
 */
export function renderInlineError(containerEl, err, context = {}) {
    if (!containerEl) return null;
    if (!err) {
        containerEl.innerHTML = '';
        containerEl.hidden = true;
        return null;
    }
    const info = classifyError(err, context);
    containerEl.innerHTML = '';
    containerEl.hidden = false;

    const card = document.createElement('div');
    card.className = `sh-err-inline is-${info.severity}`;

    const head = document.createElement('div');
    head.className = 'sh-err-inline-head';

    const ico = document.createElement('span');
    ico.className = 'ms sh-err-ico';
    ico.setAttribute('aria-hidden', 'true');
    ico.textContent = info.severity === 'warn' ? 'warning' : 'error';

    const copy = document.createElement('div');
    copy.className = 'sh-err-body';
    const tEl = document.createElement('div');
    tEl.className = 'sh-err-title';
    tEl.textContent = info.title;
    const pEl = document.createElement('div');
    pEl.className = 'sh-err-plain';
    pEl.textContent = info.plain;
    copy.append(tEl, pEl);

    head.append(ico, copy);
    card.appendChild(head);
    card.appendChild(buildTechBlock(info));
    containerEl.appendChild(card);
    return info;
}

let boundaryInstalled = false;

/**
 * Attach global runtime & promise error listeners and flush any errors caught
 * by the inline early boot script before ES modules finished loading.
 */
export function initErrorBoundary() {
    if (boundaryInstalled) return;
    boundaryInstalled = true;

    window.__shimmerReportError = reportError;

    // Flush any early boot errors captured before main.js loaded
    if (Array.isArray(window.__shimmerEarlyErrors) && window.__shimmerEarlyErrors.length) {
        const early = window.__shimmerEarlyErrors.splice(0);
        // Remove any raw fallback cards written by the inline boot guard
        const host = document.getElementById('shimmer-err-host');
        if (host) host.querySelectorAll('.sh-err-boot-fallback').forEach((n) => n.remove());
        for (const item of early) {
            reportError(item.error || item.message, item.context || { where: 'App Startup' });
        }
    }

    window.addEventListener('error', (ev) => {
        if (!ev) return;
        // Ignore benign ResizeObserver loop notices from browsers
        if (typeof ev.message === 'string' && ev.message.includes('ResizeObserver loop')) return;
        reportError(ev.error || ev.message || 'Script error', {
            where: 'Screen Runtime',
            filename: ev.filename,
            lineno: ev.lineno,
            colno: ev.colno,
        });
    });

    window.addEventListener('unhandledrejection', (ev) => {
        if (!ev) return;
        if (isBenignAbort(ev.reason)) return;
        reportError(ev.reason || 'Unhandled promise rejection', {
            where: 'Background Task',
        });
    });
}
