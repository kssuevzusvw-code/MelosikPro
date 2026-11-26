(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        const api = factory();
        root.ShuffleManager = api.ShuffleManager;
        root.smartShuffle = api.smartShuffle;
        root.fisherYatesShuffle = api.fisherYatesShuffle;
        root.normalizeArtistKey = api.normalizeArtistKey;
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const UNKNOWN_ARTIST_PREFIX = '__unknown__:';

    function isUnknownArtistName(artist) {
        if (typeof artist !== 'string') return true;
        const normalized = artist.trim().toLowerCase();
        return normalized === '' || normalized === 'unknown artist' || normalized === 'unknown';
    }

    function isUnknownArtistKey(key) {
        return typeof key === 'string' && key.startsWith(UNKNOWN_ARTIST_PREFIX);
    }

    function normalizeArtistKey(track, fallbackIndex = 0) {
        const artist = track && typeof track.artist === 'string' ? track.artist.trim().toLowerCase() : '';
        if (isUnknownArtistName(artist)) {
            const uniqueId = (track && track.id !== undefined && track.id !== null)
                ? String(track.id)
                : `idx_${fallbackIndex}`;
            return `${UNKNOWN_ARTIST_PREFIX}${uniqueId}`;
        }
        return artist;
    }

    function fisherYatesShuffle(items, rng = Math.random) {
        const copy = Array.isArray(items) ? items.slice() : [];
        for (let i = copy.length - 1; i > 0; i--) {
            const j = Math.floor(rng() * (i + 1));
            const tmp = copy[i];
            copy[i] = copy[j];
            copy[j] = tmp;
        }
        return copy;
    }

    function isSameTrack(a, b) {
        if (!a || !b) return false;
        if (a.id !== undefined && a.id !== null && b.id !== undefined && b.id !== null) {
            return a.id === b.id;
        }
        return a === b;
    }

    function resolveAdjacentSameArtist(result) {
        if (result.length <= 2) return result;

        const keys = result.map((t, idx) => normalizeArtistKey(t, idx));
        const sameArtistAt = (k1, k2) => k1 === k2 && !isUnknownArtistKey(k1);

        for (let i = 1; i < result.length; i++) {
            if (!sameArtistAt(keys[i - 1], keys[i])) continue;

            // Find a track at index j that cleanly breaks the collision at i without creating a new one
            let swapIdx = -1;
            for (let j = 0; j < result.length; j++) {
                if (j === i || j === i - 1) continue;
                // Check if putting keys[j] at i is safe
                if (sameArtistAt(keys[i - 1], keys[j])) continue;
                if (i + 1 < result.length && j !== i + 1 && sameArtistAt(keys[j], keys[i + 1])) continue;
                // Check if putting keys[i] at j is safe
                if (j - 1 >= 0 && j - 1 !== i && sameArtistAt(keys[j - 1], keys[i])) continue;
                if (j + 1 < result.length && j + 1 !== i && sameArtistAt(keys[i], keys[j + 1])) continue;

                swapIdx = j;
                break;
            }

            if (swapIdx !== -1) {
                const tmpTrack = result[i];
                result[i] = result[swapIdx];
                result[swapIdx] = tmpTrack;

                const tmpKey = keys[i];
                keys[i] = keys[swapIdx];
                keys[swapIdx] = tmpKey;
            }
        }

        return result;
    }

    function applyBoundaryProtection(result, previousLastTrack) {
        if (!previousLastTrack || result.length <= 1) return result;

        const prevArtistKey = normalizeArtistKey(previousLastTrack, -1);
        const prevIsUnknown = isUnknownArtistKey(prevArtistKey);

        const violatesBoundary = (track, idx) => {
            if (isSameTrack(track, previousLastTrack)) return true;
            if (!prevIsUnknown && normalizeArtistKey(track, idx) === prevArtistKey) return true;
            return false;
        };

        if (!violatesBoundary(result[0], 0)) return result;

        const nextArtistKey = result.length > 1 ? normalizeArtistKey(result[1], 1) : null;

        // Pass 1: find a candidate that fixes boundary AND avoids colliding with result[1]
        let swapIdx = -1;
        for (let i = 1; i < result.length; i++) {
            const cand = result[i];
            if (violatesBoundary(cand, i)) continue;
            const candArtist = normalizeArtistKey(cand, i);
            const createsNextCollision = nextArtistKey && !isUnknownArtistKey(candArtist) && candArtist === nextArtistKey;
            if (!createsNextCollision) {
                swapIdx = i;
                break;
            }
        }

        // Pass 2: any track that fixes boundary (different track and different artist)
        if (swapIdx === -1) {
            for (let i = 1; i < result.length; i++) {
                if (!violatesBoundary(result[i], i)) {
                    swapIdx = i;
                    break;
                }
            }
        }

        // Pass 3: single-artist playlist fallback — at least avoid repeating the exact same track
        if (swapIdx === -1) {
            for (let i = 1; i < result.length; i++) {
                if (!isSameTrack(result[i], previousLastTrack)) {
                    swapIdx = i;
                    break;
                }
            }
        }

        if (swapIdx !== -1) {
            const tmp = result[0];
            result[0] = result[swapIdx];
            result[swapIdx] = tmp;
        }

        return result;
    }

    /**
     * Smart Shuffle:
     * - Groups tracks by normalized artist (unknown/empty artists are each treated independently).
     * - Shuffles each artist's tracks using Fisher-Yates.
     * - Spreads each artist's n tracks evenly across [0, 1) at offset + i/n + small jitter.
     * - Merges and sorts by computed position.
     * - Protects cycle boundaries against repeating the last track or artist.
     */
    function smartShuffle(tracks, options = {}) {
        if (!Array.isArray(tracks) || tracks.length === 0) return [];
        if (tracks.length === 1) return [tracks[0]];

        const rng = typeof options.rng === 'function' ? options.rng : Math.random;
        const previousLastTrack = options.previousLastTrack || null;
        const jitterFactor = typeof options.jitterFactor === 'number' ? options.jitterFactor : 0.25;

        const groups = new Map();
        for (let i = 0; i < tracks.length; i++) {
            const track = tracks[i];
            const key = normalizeArtistKey(track, i);
            let list = groups.get(key);
            if (!list) {
                list = [];
                groups.set(key, list);
            }
            list.push(track);
        }

        // Single-artist list: plain Fisher-Yates + track-ID boundary check
        if (groups.size <= 1) {
            const plain = fisherYatesShuffle(tracks, rng);
            return applyBoundaryProtection(plain, previousLastTrack);
        }

        // Randomize group iteration order via Fisher-Yates so equal-sized groups have no bias
        const groupEntries = fisherYatesShuffle(Array.from(groups.entries()), rng);
        const positioned = [];

        for (let g = 0; g < groupEntries.length; g++) {
            const artistTracks = fisherYatesShuffle(groupEntries[g][1], rng);
            const n = artistTracks.length;
            const startOffset = rng() / n;

            for (let i = 0; i < n; i++) {
                const jitter = (rng() - 0.5) * (jitterFactor / n);
                const position = startOffset + (i / n) + jitter;
                positioned.push({
                    track: artistTracks[i],
                    position,
                    tieBreaker: rng()
                });
            }
        }

        positioned.sort((a, b) => (a.position - b.position) || (a.tieBreaker - b.tieBreaker));
        const result = positioned.map(entry => entry.track);

        resolveAdjacentSameArtist(result);
        return applyBoundaryProtection(result, previousLastTrack);
    }

    class ShuffleManager {
        constructor(options = {}) {
            this.rng = typeof options.rng === 'function' ? options.rng : Math.random;
            this.enabled = false;
            this.originalQueue = [];
            this.shuffledQueue = [];
            this.currentIndex = -1;
        }

        getActiveQueue() {
            return this.enabled ? this.shuffledQueue : this.originalQueue;
        }

        getCurrentTrack() {
            const q = this.getActiveQueue();
            if (this.currentIndex < 0 || this.currentIndex >= q.length) return null;
            return q[this.currentIndex];
        }

        _buildShuffledWithCurrentFirst(currentTrack) {
            if (!this.originalQueue.length) {
                this.shuffledQueue = [];
                this.currentIndex = -1;
                return;
            }

            if (currentTrack) {
                const rest = this.originalQueue.filter(t => !isSameTrack(t, currentTrack));
                const shuffledRest = smartShuffle(rest, {
                    rng: this.rng,
                    previousLastTrack: currentTrack
                });
                this.shuffledQueue = [currentTrack, ...shuffledRest];
                this.currentIndex = 0;
            } else {
                this.shuffledQueue = smartShuffle(this.originalQueue, { rng: this.rng });
                this.currentIndex = 0;
            }
        }

        setQueue(tracks, currentTrackId = null) {
            this.originalQueue = Array.isArray(tracks) ? tracks.slice() : [];
            if (!this.originalQueue.length) {
                this.shuffledQueue = [];
                this.currentIndex = -1;
                return;
            }

            const curIdx = (currentTrackId !== null && currentTrackId !== undefined)
                ? this.originalQueue.findIndex(t => t.id === currentTrackId)
                : -1;
            const curTrack = curIdx !== -1 ? this.originalQueue[curIdx] : null;

            if (this.enabled) {
                this._buildShuffledWithCurrentFirst(curTrack);
            } else {
                this.shuffledQueue = [];
                this.currentIndex = curIdx !== -1 ? curIdx : 0;
            }
        }

        enable(currentTrackId = null) {
            const existingCurrent = this.getCurrentTrack();
            this.enabled = true;

            if (!this.originalQueue.length) {
                this.shuffledQueue = [];
                this.currentIndex = -1;
                return;
            }

            let curTrack = null;
            if (currentTrackId !== null && currentTrackId !== undefined) {
                curTrack = this.originalQueue.find(t => t.id === currentTrackId) || null;
            } else if (existingCurrent) {
                curTrack = this.originalQueue.find(t => isSameTrack(t, existingCurrent)) || null;
            }

            this._buildShuffledWithCurrentFirst(curTrack);
        }

        disable(currentTrackId = null) {
            const existingCurrent = this.getCurrentTrack();
            const targetId = (currentTrackId !== null && currentTrackId !== undefined)
                ? currentTrackId
                : (existingCurrent ? existingCurrent.id : null);

            this.enabled = false;
            this.shuffledQueue = [];

            if (!this.originalQueue.length) {
                this.currentIndex = -1;
                return;
            }

            const idx = targetId !== null
                ? this.originalQueue.findIndex(t => t.id === targetId)
                : -1;
            this.currentIndex = idx !== -1 ? idx : 0;
        }

        setCurrentTrack(trackId) {
            const q = this.getActiveQueue();
            const idx = q.findIndex(t => t.id === trackId);
            if (idx !== -1) {
                this.currentIndex = idx;
            }
            return idx;
        }

        next() {
            const q = this.getActiveQueue();
            if (!q.length) return null;
            if (q.length === 1) {
                this.currentIndex = 0;
                return q[0];
            }

            if (this.enabled) {
                if (this.currentIndex + 1 < this.shuffledQueue.length) {
                    this.currentIndex++;
                    return this.shuffledQueue[this.currentIndex];
                }
                // Cycle complete: reshuffle a new bag with boundary protection
                const lastTrack = this.shuffledQueue[this.shuffledQueue.length - 1];
                this.shuffledQueue = smartShuffle(this.originalQueue, {
                    rng: this.rng,
                    previousLastTrack: lastTrack
                });
                this.currentIndex = 0;
                return this.shuffledQueue[0];
            }

            this.currentIndex = (this.currentIndex + 1) % this.originalQueue.length;
            return this.originalQueue[this.currentIndex];
        }

        previous() {
            const q = this.getActiveQueue();
            if (!q.length) return null;
            if (q.length === 1) {
                this.currentIndex = 0;
                return q[0];
            }

            if (this.currentIndex > 0) {
                this.currentIndex--;
                return q[this.currentIndex];
            }

            // Deterministic wrap without generating a new random song
            this.currentIndex = q.length - 1;
            return q[this.currentIndex];
        }

        peekUpcoming(count, excludeIds = null) {
            const q = this.getActiveQueue();
            if (!q.length || count <= 0) return [];

            const excluded = excludeIds ? new Set(excludeIds) : new Set();
            const cur = this.getCurrentTrack();
            if (cur) excluded.add(cur.id);

            const result = [];
            const start = Math.max(0, this.currentIndex) + 1;

            // Remaining tracks in the current cycle first
            for (let i = start; i < q.length && result.length < count; i++) {
                const track = q[i];
                if (track && !excluded.has(track.id)) {
                    result.push(track);
                    excluded.add(track.id);
                }
            }

            // If non-shuffle mode and more preview items requested, wrap around
            if (!this.enabled && result.length < count) {
                for (let i = 0; i < Math.min(start, q.length) && result.length < count; i++) {
                    const track = q[i];
                    if (track && !excluded.has(track.id)) {
                        result.push(track);
                        excluded.add(track.id);
                    }
                }
            }

            return result;
        }

        addTracks(newTracks) {
            if (!Array.isArray(newTracks) || !newTracks.length) return;
            for (let i = 0; i < newTracks.length; i++) {
                const track = newTracks[i];
                if (!track) continue;
                if (this.originalQueue.some(t => isSameTrack(t, track))) continue;

                this.originalQueue.push(track);
                if (this.enabled) {
                    const minInsert = Math.max(0, this.currentIndex + 1);
                    const maxInsert = this.shuffledQueue.length;
                    const insertAt = minInsert + Math.floor(this.rng() * (maxInsert - minInsert + 1));
                    this.shuffledQueue.splice(insertAt, 0, track);
                }
            }
        }

        removeTrack(trackId) {
            const origIdx = this.originalQueue.findIndex(t => t.id === trackId);
            if (origIdx !== -1) {
                this.originalQueue.splice(origIdx, 1);
            }

            if (this.enabled) {
                const shufIdx = this.shuffledQueue.findIndex(t => t.id === trackId);
                if (shufIdx !== -1) {
                    this.shuffledQueue.splice(shufIdx, 1);
                    if (this.shuffledQueue.length === 0) {
                        this.currentIndex = -1;
                    } else if (shufIdx < this.currentIndex) {
                        this.currentIndex--;
                    } else if (shufIdx === this.currentIndex) {
                        this.currentIndex = Math.min(this.currentIndex, this.shuffledQueue.length - 1);
                    }
                }
            } else if (origIdx !== -1) {
                if (this.originalQueue.length === 0) {
                    this.currentIndex = -1;
                } else if (origIdx < this.currentIndex) {
                    this.currentIndex--;
                } else if (origIdx === this.currentIndex) {
                    this.currentIndex = Math.min(this.currentIndex, this.originalQueue.length - 1);
                }
            }
        }

        remapTracks(newTracks, resolveMatch) {
            if (!Array.isArray(newTracks) || typeof resolveMatch !== 'function') return;

            const remapList = (list) => {
                const out = [];
                const seen = new Set();
                for (let i = 0; i < list.length; i++) {
                    const matched = resolveMatch(list[i], newTracks);
                    if (matched && !seen.has(matched.id)) {
                        out.push(matched);
                        seen.add(matched.id);
                    }
                }
                return out;
            };

            const curBefore = this.getCurrentTrack();
            const matchedCur = curBefore ? resolveMatch(curBefore, newTracks) : null;

            this.originalQueue = remapList(this.originalQueue);
            if (this.enabled) {
                this.shuffledQueue = remapList(this.shuffledQueue);
                if (matchedCur) {
                    const idx = this.shuffledQueue.findIndex(t => t.id === matchedCur.id);
                    this.currentIndex = idx !== -1 ? idx : (this.shuffledQueue.length ? 0 : -1);
                } else {
                    this.currentIndex = this.shuffledQueue.length ? Math.min(Math.max(0, this.currentIndex), this.shuffledQueue.length - 1) : -1;
                }
            } else {
                if (matchedCur) {
                    const idx = this.originalQueue.findIndex(t => t.id === matchedCur.id);
                    this.currentIndex = idx !== -1 ? idx : (this.originalQueue.length ? 0 : -1);
                } else {
                    this.currentIndex = this.originalQueue.length ? Math.min(Math.max(0, this.currentIndex), this.originalQueue.length - 1) : -1;
                }
            }
        }
    }

    return {
        ShuffleManager,
        smartShuffle,
        fisherYatesShuffle,
        normalizeArtistKey
    };
}));
