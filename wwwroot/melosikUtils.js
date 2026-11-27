/* ==========================================================================
   Melosik Pro — Pure Utility Functions (UMD: Browser + Node.js)
   Extracted verbatim from app.js for deterministic unit testing.
   ========================================================================== */
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = factory();
    } else {
        root.MelosikUtils = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function normalizePath(p) {
        return String(p == null ? '' : p).trim().toLowerCase().replace(/\\/g, '/');
    }

    function isSameTrackSrc(currentSrc, fileUrl, filePath) {
        if (!currentSrc) return false;
        if (fileUrl && currentSrc === fileUrl) return true;
        if (!filePath) return false;
        const targetNorm = normalizePath(filePath);
        try {
            const parsed = new URL(currentSrc);
            if (parsed.searchParams.has('path')) {
                const pathParam = parsed.searchParams.get('path');
                return !!(pathParam && normalizePath(pathParam) === targetNorm);
            }
        } catch { }
        try {
            return normalizePath(decodeURIComponent(currentSrc)).includes(targetNorm);
        } catch {
            return false;
        }
    }

    function computeLyricsCanSync(parsed) {
        if (!parsed || !parsed.length) return false;
        const distinctTimes = new Set();
        for (const item of parsed) {
            if (item.time !== null) distinctTimes.add(item.time);
        }
        return distinctTimes.size >= 2;
    }

    function parseLyricsText(text) {
        if (!text) {
            return { lines: [], canSync: false };
        }

        const lines = String(text).split('\n');
        const parsed = [];
        const tagRegex = /\[(\d{1,2}):(\d{2})(?:[\.:,](\d{2,3}))?\]/g;

        for (let line of lines) {
            const rawLine = line.trim();
            if (!rawLine) continue;

            const timeMatches = [];
            let match;
            let lastIndex = 0;
            tagRegex.lastIndex = 0;

            while ((match = tagRegex.exec(rawLine)) !== null) {
                const mins = parseInt(match[1], 10);
                const secs = parseInt(match[2], 10);
                const msStr = match[3] || '0';
                const ms = parseInt(msStr, 10);
                const time = mins * 60 + secs + (msStr.length === 3 ? ms / 1000 : ms / 100);
                timeMatches.push(time);
                lastIndex = tagRegex.lastIndex;
            }

            const cleanText = rawLine.substring(lastIndex).trim();

            if (timeMatches.length > 0) {
                for (const time of timeMatches) {
                    parsed.push({ time, text: cleanText });
                }
            } else if (rawLine) {
                // Ignore metadata tags like [ar:artist] or [ti:title]
                if (!/^\[[a-zA-Z]+:.*\]$/.test(rawLine)) {
                    parsed.push({ time: null, text: rawLine });
                }
            }
        }

        // Sort timed lines chronologically
        const timedLines = parsed.filter(l => l.time !== null).sort((a, b) => a.time - b.time);
        const untimedLines = parsed.filter(l => l.time === null);
        const finalParsed = timedLines.length > 0 ? timedLines : untimedLines;

        const canSync = computeLyricsCanSync(finalParsed);

        // If the first timed lyric starts later than 0:00 (e.g. 01:30),
        // prepend an empty line at 00:00 so nothing highlights until then
        const firstTimed = finalParsed.find(item => item.time !== null);
        const hasZeroTimeLine = finalParsed.some(item => item.time === 0);
        if (firstTimed && firstTimed.time > 0 && !hasZeroTimeLine) {
            finalParsed.unshift({ time: 0, text: '' });
        }

        return { lines: finalParsed, canSync };
    }

    function formatTime(sec) {
        if (typeof sec !== 'number' || !isFinite(sec) || sec <= 0) return "00:00";
        const mins = Math.floor(sec / 60);
        const secs = Math.floor(sec % 60);
        return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function highlightSearchText(text, query) {
        const str = String(text == null ? '' : text);
        if (!query) return escapeHtml(str);
        const lowerStr = str.toLowerCase();
        const lowerQ = query.toLowerCase();
        const qLen = lowerQ.length;
        if (!qLen) return escapeHtml(str);
        let out = '';
        let pos = 0;
        let idx = lowerStr.indexOf(lowerQ, pos);
        if (idx === -1) return escapeHtml(str);
        while (idx !== -1) {
            if (idx > pos) out += escapeHtml(str.slice(pos, idx));
            out += `<mark class="search-hl">${escapeHtml(str.slice(idx, idx + qLen))}</mark>`;
            pos = idx + qLen;
            idx = lowerStr.indexOf(lowerQ, pos);
        }
        if (pos < str.length) out += escapeHtml(str.slice(pos));
        return out;
    }

    return {
        normalizePath,
        isSameTrackSrc,
        computeLyricsCanSync,
        parseLyricsText,
        formatTime,
        escapeHtml,
        highlightSearchText
    };
}));
