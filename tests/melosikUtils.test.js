const test = require('node:test');
const assert = require('node:assert/strict');
const {
    normalizePath,
    isSameTrackSrc,
    computeLyricsCanSync,
    parseLyricsText,
    formatTime,
    escapeHtml,
    highlightSearchText
} = require('../wwwroot/melosikUtils.js');

// Helper simulating .NET 9 Uri.EscapeDataString (RFC 3986)
function dotNetEscapeDataString(str) {
    return encodeURIComponent(str).replace(/[()'*!]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/* ======================= Lyrics Parsing & Sync ======================= */

test('parseLyricsText: single timestamps [mm:ss], [mm:ss.xx], [mm:ss.xxx]', () => {
    const lrc = '[00:00]Intro\n[00:12.50]Line two\n[01:05.250]Line three';
    const { lines, canSync } = parseLyricsText(lrc);
    assert.equal(canSync, true);
    assert.equal(lines.length, 3);
    assert.deepEqual(lines[0], { time: 0, text: 'Intro' });
    assert.equal(lines[1].time, 12.5);
    assert.equal(lines[1].text, 'Line two');
    assert.equal(lines[2].time, 65.25);
    assert.equal(lines[2].text, 'Line three');
});

test('parseLyricsText: multiple timestamps on same line & unsorted timestamps', () => {
    const lrc = '[00:30.00][00:10.00]Chorus\n[00:20.00]Verse';
    const { lines, canSync } = parseLyricsText(lrc);
    assert.equal(canSync, true);
    // Prepends empty line at 0 because first timed line > 0
    assert.deepEqual(lines.map(l => l.time), [0, 10, 20, 30]);
    assert.deepEqual(lines.map(l => l.text), ['', 'Chorus', 'Verse', 'Chorus']);
});

test('parseLyricsText: ignores metadata tags like [ar:], [ti:], empty lines, CRLF, Arabic', () => {
    const lrc = '[ar:فنان]\r\n[ti:أغنية]\r\n\r\n[00:05.00]السطر الأول\r\n[00:10.00]السطر الثاني\r\n';
    const { lines, canSync } = parseLyricsText(lrc);
    assert.equal(canSync, true);
    assert.equal(lines.length, 3); // 0s empty + 2 Arabic lines
    assert.equal(lines[1].text, 'السطر الأول');
    assert.equal(lines[2].text, 'السطر الثاني');
});

test('parseLyricsText: BOM on first line characterization', () => {
    // Characterization: BOM (\uFEFF) before [00:05.00] is NOT stripped by trim() if tagRegex still matches inside rawLine
    const lrc = '\uFEFF[00:05.00]First line\n[00:10.00]Second line';
    const { lines, canSync } = parseLyricsText(lrc);
    assert.equal(canSync, true);
    assert.equal(lines[1].text, 'First line');
    // JS String.prototype.trim() strips leading BOM (\uFEFF), so metadata tags are stripped cleanly
    const bomMeta = '\uFEFF[ar:Artist]\nPlain line';
    const resMeta = parseLyricsText(bomMeta);
    assert.equal(resMeta.canSync, false);
    assert.equal(resMeta.lines.length, 1);
    assert.equal(resMeta.lines[0].text, 'Plain line');
});

test('parseLyricsText: plain untimed text sets canSync = false', () => {
    const plain = 'Line one\n\nLine two\nLine three';
    const { lines, canSync } = parseLyricsText(plain);
    assert.equal(canSync, false);
    assert.equal(lines.length, 3);
    assert.equal(lines[0].time, null);
});

test('computeLyricsCanSync: requires at least 2 distinct timestamps', () => {
    assert.equal(computeLyricsCanSync([]), false);
    assert.equal(computeLyricsCanSync([{ time: 5, text: 'A' }, { time: 5, text: 'B' }]), false);
    assert.equal(computeLyricsCanSync([{ time: 5, text: 'A' }, { time: 10, text: 'B' }]), true);
});

/* ======================= Track Path Matching ======================= */

test('isSameTrackSrc: matches %, #, +, &, parentheses, Arabic, case & slash differences', () => {
    const cases = [
        'C:\\Music\\100%.mp3',
        'C:\\Music\\a%20b.mp3',
        'C:\\Music\\Track #1 + Bonus & Mix.mp3',
        'C:\\Music\\Uptown Funk (feat. Bruno Mars)!\'*.mp3',
        'C:\\موسيقى\\أغنية عربية (ريمكس).mp3'
    ];
    for (const filePath of cases) {
        const currentSrc = 'https://localfile.local/?path=' + dotNetEscapeDataString(filePath);
        assert.equal(isSameTrackSrc(currentSrc, null, filePath), true, `Failed for ${filePath}`);
        // Case-insensitive + forward slash normalization
        const altPath = filePath.toLowerCase().replace(/\\/g, '/');
        assert.equal(isSameTrackSrc(currentSrc, null, altPath), true, `Failed alt for ${filePath}`);
    }
});

test('isSameTrackSrc: does NOT fall back to substring decodeURIComponent when ?path= is present', () => {
    const src = 'https://localfile.local/?path=' + dotNetEscapeDataString('C:\\Music\\Folder\\Song.mp3');
    // Substring match would falsely return true if it fell back to decodeURIComponent(currentSrc).includes(...)
    assert.equal(isSameTrackSrc(src, null, 'Song.mp3'), false);
    assert.equal(isSameTrackSrc(src, null, 'C:\\Music\\Folder\\Song'), false);
    const pctSrc = 'https://localfile.local/?path=' + dotNetEscapeDataString('C:\\Music\\100% Pure.mp3');
    assert.equal(isSameTrackSrc(pctSrc, null, 'C:\\Music\\100%.mp3'), false);
});

test('normalizePath: trims, lowercases, and normalizes slashes', () => {
    assert.equal(normalizePath('  C:\\Music\\A.MP3  '), 'c:/music/a.mp3');
    assert.equal(normalizePath(null), '');
});

/* ======================= formatTime ======================= */

test('formatTime: normal values, over 1 hour, and invalid inputs (0, NaN, Infinity, negative, undefined)', () => {
    assert.equal(formatTime(0), '00:00');
    assert.equal(formatTime(-12), '00:00');
    assert.equal(formatTime(NaN), '00:00');
    assert.equal(formatTime(undefined), '00:00');
    assert.equal(formatTime(Infinity), '00:00');
    assert.equal(formatTime(-Infinity), '00:00');
    assert.equal(formatTime(65), '01:05');
    assert.equal(formatTime(3661), '61:01');
});

/* ======================= escapeHtml & highlightSearchText ======================= */

test('escapeHtml: escapes &, <, >, ", single quote', () => {
    assert.equal(escapeHtml(`<a href="x">&'test'</a>`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;test&#39;&lt;/a&gt;');
    assert.equal(escapeHtml(null), '');
});

test('highlightSearchText: handles regex metacharacters like (feat, [, * safely without crashing', () => {
    assert.equal(
        highlightSearchText('Uptown Funk (feat. Bruno Mars)', '(feat'),
        'Uptown Funk <mark class="search-hl">(feat</mark>. Bruno Mars)'
    );
    assert.equal(
        highlightSearchText('Song [Remix] *Live*', '['),
        'Song <mark class="search-hl">[</mark>Remix] *Live*'
    );
    assert.equal(
        highlightSearchText('Song [Remix] *Live*', '*'),
        'Song [Remix] <mark class="search-hl">*</mark>Live<mark class="search-hl">*</mark>'
    );
    assert.equal(highlightSearchText('<b>Hello</b>', 'hel'), '&lt;b&gt;<mark class="search-hl">Hel</mark>lo&lt;/b&gt;');
});
