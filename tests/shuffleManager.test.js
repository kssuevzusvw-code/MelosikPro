const test = require('node:test');
const assert = require('node:assert/strict');
const {
    ShuffleManager,
    smartShuffle,
    fisherYatesShuffle,
    normalizeArtistKey
} = require('../wwwroot/shuffleManager.js');

// Deterministic PRNG (Mulberry32) for reproducible tests
function createRng(seed) {
    let a = seed >>> 0;
    return function () {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function makePlaylist() {
    const artists = ['Adele', 'Coldplay', 'Shakira', 'Imagine Dragons', 'Lana Del Rey'];
    const tracks = [];
    let id = 1;
    for (const artist of artists) {
        for (let i = 1; i <= 5; i++) {
            tracks.push({ id: id++, title: `${artist} Song ${i}`, artist, album: `${artist} Album` });
        }
    }
    return tracks;
}

test('fisherYatesShuffle preserves all items with no duplicates', () => {
    const input = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const out = fisherYatesShuffle(input, createRng(42));
    assert.equal(out.length, input.length);
    assert.deepEqual([...out].sort((a, b) => a - b), input);
    assert.notDeepEqual(out, input);
});

test('normalizeArtistKey trims/lowercases and isolates Unknown Artist / empty', () => {
    assert.equal(normalizeArtistKey({ id: 1, artist: 'Adele' }), 'adele');
    assert.equal(normalizeArtistKey({ id: 2, artist: '  adele  ' }), 'adele');
    assert.equal(normalizeArtistKey({ id: 3, artist: 'ADELE' }), 'adele');

    const u1 = normalizeArtistKey({ id: 10, artist: 'Unknown Artist' });
    const u2 = normalizeArtistKey({ id: 11, artist: 'Unknown Artist' });
    const u3 = normalizeArtistKey({ id: 12, artist: '' });
    const u4 = normalizeArtistKey({ id: 13, artist: null });
    assert.notEqual(u1, u2);
    assert.notEqual(u2, u3);
    assert.notEqual(u3, u4);
});

test('smartShuffle bag principle: every track plays exactly once per cycle', () => {
    const tracks = makePlaylist();
    const shuffled = smartShuffle(tracks, { rng: createRng(123) });

    assert.equal(shuffled.length, tracks.length);
    const ids = new Set(shuffled.map(t => t.id));
    assert.equal(ids.size, tracks.length);
});

test('smartShuffle spreads artists evenly (no back-to-back same artist in balanced playlist)', () => {
    const tracks = makePlaylist(); // 5 artists x 5 tracks = 25 tracks
    const rng = createRng(999);

    for (let trial = 0; trial < 30; trial++) {
        const shuffled = smartShuffle(tracks, { rng });
        let maxRun = 1;
        let run = 1;
        for (let i = 1; i < shuffled.length; i++) {
            if (normalizeArtistKey(shuffled[i]) === normalizeArtistKey(shuffled[i - 1])) {
                run++;
                if (run > maxRun) maxRun = run;
            } else {
                run = 1;
            }
        }
        assert.ok(maxRun <= 2, `Expected max consecutive same-artist <= 2, got ${maxRun}`);
    }
});

test('smartShuffle groups case/whitespace variants of same artist together', () => {
    const tracks = [
        { id: 1, artist: 'Adele' },
        { id: 2, artist: 'adele ' },
        { id: 3, artist: ' ADELE' },
        { id: 4, artist: 'Coldplay' },
        { id: 5, artist: 'coldplay ' },
        { id: 6, artist: 'Shakira' },
        { id: 7, artist: 'shakira' },
        { id: 8, artist: 'Lana Del Rey' },
        { id: 9, artist: 'lana del rey ' }
    ];
    const rng = createRng(77);
    let consecutiveSame = 0;
    for (let trial = 0; trial < 20; trial++) {
        const out = smartShuffle(tracks, { rng });
        for (let i = 1; i < out.length; i++) {
            if (normalizeArtistKey(out[i]) === normalizeArtistKey(out[i - 1])) {
                consecutiveSame++;
            }
        }
    }
    assert.equal(consecutiveSame, 0, 'Normalized artist variants should not appear consecutively');
});

test('cycle boundary protection: new cycle never starts with last track or last artist', () => {
    const tracks = makePlaylist();
    const mgr = new ShuffleManager({ rng: createRng(2026) });
    mgr.setQueue(tracks, tracks[0].id);
    mgr.enable(tracks[0].id);

    for (let cycle = 0; cycle < 20; cycle++) {
        const seenInCycle = new Set([mgr.getCurrentTrack().id]);
        for (let step = 1; step < tracks.length; step++) {
            const t = mgr.next();
            assert.ok(!seenInCycle.has(t.id), `Duplicate track ${t.id} inside cycle ${cycle}`);
            seenInCycle.add(t.id);
        }
        assert.equal(seenInCycle.size, tracks.length);

        const lastOfPrevCycle = mgr.getCurrentTrack();
        const firstOfNextCycle = mgr.next();

        assert.notEqual(firstOfNextCycle.id, lastOfPrevCycle.id, 'Boundary repeated exact same track');
        assert.notEqual(
            normalizeArtistKey(firstOfNextCycle),
            normalizeArtistKey(lastOfPrevCycle),
            'Boundary repeated same artist'
        );
    }
});

test('ShuffleManager previous() returns exact previous track without random generation', () => {
    const tracks = makePlaylist();
    const mgr = new ShuffleManager({ rng: createRng(55) });
    mgr.setQueue(tracks, tracks[0].id);
    mgr.enable(tracks[0].id);

    const visited = [mgr.getCurrentTrack().id];
    for (let i = 0; i < 6; i++) {
        visited.push(mgr.next().id);
    }

    // Step backward and verify exact reverse sequence
    for (let i = visited.length - 2; i >= 0; i--) {
        const prev = mgr.previous();
        assert.equal(prev.id, visited[i]);
    }

    // Step forward again and verify exact same sequence
    for (let i = 1; i < visited.length; i++) {
        const nxt = mgr.next();
        assert.equal(nxt.id, visited[i]);
    }
});

test('enabling shuffle pins current track first; disabling restores original order from current track', () => {
    const tracks = makePlaylist();
    const mgr = new ShuffleManager({ rng: createRng(88) });
    mgr.setQueue(tracks, tracks[7].id); // Start at track id 8

    assert.equal(mgr.getCurrentTrack().id, 8);

    mgr.enable(8);
    assert.equal(mgr.currentIndex, 0);
    assert.equal(mgr.getCurrentTrack().id, 8);
    assert.notEqual(
        normalizeArtistKey(mgr.shuffledQueue[1]),
        normalizeArtistKey(mgr.shuffledQueue[0]),
        'Track immediately after pinned current track should avoid same artist'
    );

    const moved = mgr.next();
    mgr.disable(moved.id);
    assert.equal(mgr.enabled, false);
    assert.equal(mgr.getCurrentTrack().id, moved.id);

    const origIdx = tracks.findIndex(t => t.id === moved.id);
    const expectedNext = tracks[(origIdx + 1) % tracks.length];
    assert.equal(mgr.next().id, expectedNext.id);
});

test('edge cases: empty list, single track, and single artist', () => {
    assert.deepEqual(smartShuffle([]), []);
    assert.deepEqual(smartShuffle([{ id: 1, artist: 'Solo' }]), [{ id: 1, artist: 'Solo' }]);

    const singleArtist = [
        { id: 1, artist: 'OnlyOne' },
        { id: 2, artist: 'OnlyOne' },
        { id: 3, artist: 'OnlyOne' },
        { id: 4, artist: 'OnlyOne' }
    ];
    const mgr = new ShuffleManager({ rng: createRng(33) });
    mgr.setQueue(singleArtist, 1);
    mgr.enable(1);

    for (let c = 0; c < 10; c++) {
        for (let s = 1; s < singleArtist.length; s++) mgr.next();
        const last = mgr.getCurrentTrack();
        const firstNext = mgr.next();
        assert.notEqual(firstNext.id, last.id, 'Single-artist playlist should still avoid repeating last track');
    }
});

test('adding and removing tracks mid-playback preserves current track without interruption', () => {
    const tracks = makePlaylist().slice(0, 10);
    const mgr = new ShuffleManager({ rng: createRng(707) });
    mgr.setQueue(tracks, tracks[0].id);
    mgr.enable(tracks[0].id);

    mgr.next();
    mgr.next();
    const playing = mgr.getCurrentTrack();
    const indexBeforeAdd = mgr.currentIndex;

    // Add new tracks -> must be inserted strictly after currentIndex
    const newTracks = [
        { id: 101, artist: 'New Artist A' },
        { id: 102, artist: 'New Artist B' }
    ];
    mgr.addTracks(newTracks);
    assert.equal(mgr.getCurrentTrack().id, playing.id);
    assert.equal(mgr.currentIndex, indexBeforeAdd);
    assert.equal(mgr.shuffledQueue.length, 12);
    assert.ok(mgr.shuffledQueue.findIndex(t => t.id === 101) > mgr.currentIndex);
    assert.ok(mgr.shuffledQueue.findIndex(t => t.id === 102) > mgr.currentIndex);

    // Remove a track BEFORE currentIndex -> currentIndex shifts down by 1, current track stays identical
    const beforeId = mgr.shuffledQueue[0].id;
    mgr.removeTrack(beforeId);
    assert.equal(mgr.getCurrentTrack().id, playing.id);
    assert.equal(mgr.currentIndex, indexBeforeAdd - 1);

    // Remove a track AFTER currentIndex -> currentIndex unchanged, current track stays identical
    const afterId = mgr.shuffledQueue[mgr.shuffledQueue.length - 1].id;
    mgr.removeTrack(afterId);
    assert.equal(mgr.getCurrentTrack().id, playing.id);
    assert.equal(mgr.currentIndex, indexBeforeAdd - 1);
});
