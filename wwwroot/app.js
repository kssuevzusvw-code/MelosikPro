/* ==========================================================================
   Melosik Pro - Engine with Automatic & Manual Synced LRC Lyrics Support
   All features: Tabs (Home/Songs/Artists/Albums/Playlists/History),
   Search / Sort / Genre filter, Favorites, Playlists, History, Sleep Timer,
   Settings, Drag & Drop, Queue system, Repeat modes, Fullscreen lyrics.
   ========================================================================== */

class MelosikApp {
    constructor() {
        this.songs = [];
        this.currentTrackIndex = -1;
        this.queue = null;          // song list currently playing (playlist/artist/album/filtered)
        this.queueIndex = -1;
        this.isPlaying = false;
        this.isShuffle = false;
        this.shuffleManager = new ShuffleManager();
        this.repeatMode = 0;        // 0 = off, 1 = all, 2 = one
        this.currentTab = 'songs';
        this.currentLyrics = [];
        this.lyricsMode = 'plain';
        this.sortValue = 'added';
        this.sortDir = -1;          // -1 = descending (newest first), 1 = ascending
        this.genreFilter = 'all';
        this.isFullscreen = false;
        this.isSyncEnabled = true;
        this._lyricsCanSync = false;    // false when lyrics have no timestamps or all share the same one
        this.isLyricsEditMode = false;  // true while manual lyrics timing editor is active
        this.isLyricsPreviewMode = false; // true while testing/previewing edited sync in realtime
        this.editedLyrics = [];         // copy of lyrics items being edited
        this._savedSyncEnabled = true;  // preserved sync state to restore upon exiting edit mode
        this._isSeekDragging = false;   // true while the user drags the progress bar (seek applies on release)
        this.history = [];
        this.upNext = [];           // songs chosen via "Play Next" (played before natural next)
        this._playHistory = [];     // actual playback order, so "Previous" returns to the true previous song
        this._playForwardHistory = []; // songs navigated back from, so "Next" returns to them
        this.volume = 0.8;          // Volume level (0.0 to 2.0 = up to 200% boost)
        this.audioCtx = null;
        this.audioSource = null;
        this.gainNode = null;
        this.limiterNode = null;
        this.sleepTimerEnd = null;
        this.sleepAtEndOfSong = false;
        this._sleepTick = null;
        this._viewList = [];
        this._fsTrackSwitchTimer = null;
        this._fsTrackSwitchVisible = false;
        this._pendingPlaylistSongId = null;
        this._skeletonTimer = null;
        this._lastResumeSave = 0;
        this._pendingResumePos = null;
        this._audioErrorCount = 0;
        this._refreshTimeout = null;
        this._isHandlingNativeSongs = false;
        this._isInitialTrack = true;
        this._initialSongId = null;

        window.app = this;
        this.audio = document.getElementById('main-audio');
        this.db = null;

        this.initDB().then(() => {
            this.initElements();
            this.initEvents();
            this.initNativeBridge();
            this.initMediaSession();
            this.initPersistedState();
            this.loadSongsFromDB();
        });
    }

    /* ======================= IndexedDB ======================= */

    initDB() {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open('MelosikDB', 5);
            request.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains('songs')) {
                    const songStore = db.createObjectStore('songs', { keyPath: 'id', autoIncrement: true });
                    songStore.createIndex('title', 'title', { unique: false });
                }
                if (!db.objectStoreNames.contains('lyrics')) {
                    db.createObjectStore('lyrics', { keyPath: 'songId' });
                }
                if (!db.objectStoreNames.contains('playlists')) {
                    db.createObjectStore('playlists', { keyPath: 'id', autoIncrement: true });
                }
            };
            request.onsuccess = (e) => {
                this.db = e.target.result;
                resolve();
            };
            request.onerror = (e) => reject(e);
        });
    }

    async saveSongToDB(songData) {
        return new Promise((resolve) => {
            const tx = this.db.transaction('songs', 'readwrite');
            const store = tx.objectStore('songs');
            const req = store.put(songData);
            req.onsuccess = () => resolve(req.result);
        });
    }

    async deleteSongFromDB(id) {
        return new Promise((resolve) => {
            const tx = this.db.transaction('songs', 'readwrite');
            tx.objectStore('songs').delete(id);
            tx.oncomplete = () => resolve();
        });
    }

    async getSongsFromDB() {
        return new Promise((resolve) => {
            const tx = this.db.transaction('songs', 'readonly');
            const req = tx.objectStore('songs').getAll();
            req.onsuccess = () => resolve(req.result || []);
        });
    }

    async clearSongsDB() {
        return new Promise((resolve) => {
            const tx = this.db.transaction('songs', 'readwrite');
            tx.objectStore('songs').clear();
            tx.oncomplete = () => resolve();
        });
    }

    async saveLyricsToDB(songId, lyricsData) {
        if (this.db) {
            await new Promise((resolve) => {
                const tx = this.db.transaction('lyrics', 'readwrite');
                tx.objectStore('lyrics').put({ songId, lyricsData });
                tx.oncomplete = () => resolve();
                tx.onerror = () => resolve();
            });
        }

        // Also save to disk (.lrc file next to audio file in same folder)
        const song = this.songs.find(s => s.id === songId);
        if (song) {
            song.lyricsData = lyricsData;
            if (song.filePath && window.chrome && window.chrome.webview) {
                window.chrome.webview.postMessage(JSON.stringify({
                    type: "SAVE_LYRICS_FILE",
                    filePath: song.filePath,
                    lyricsData: lyricsData
                }));
            }
        }
    }

    async getLyricsFromDB(songId) {
        return new Promise((resolve) => {
            const tx = this.db.transaction('lyrics', 'readonly');
            const req = tx.objectStore('lyrics').get(songId);
            req.onsuccess = () => resolve(req.result ? req.result.lyricsData : null);
        });
    }

    // Batch variants used at scan time so hundreds of songs are written in a single transaction
    async saveSongsToDBBatch(songList) {
        return new Promise((resolve) => {
            const tx = this.db.transaction('songs', 'readwrite');
            const store = tx.objectStore('songs');
            const ids = [];
            songList.forEach(s => {
                const req = store.put(s);
                req.onsuccess = () => ids.push(req.result);
            });
            tx.oncomplete = () => resolve(ids);
            tx.onerror = () => resolve(ids);
            tx.onabort = () => resolve(ids);
        });
    }

    async saveLyricsToDBBatch(entries, syncToDisk = true) {
        if (this.db) {
            await new Promise((resolve) => {
                const tx = this.db.transaction('lyrics', 'readwrite');
                const store = tx.objectStore('lyrics');
                entries.forEach(e => store.put({ songId: e.songId, lyricsData: e.lyricsData }));
                tx.oncomplete = () => resolve();
                tx.onerror = () => resolve();
                tx.onabort = () => resolve();
            });
        }

        if (syncToDisk && window.chrome && window.chrome.webview && entries && entries.length) {
            const items = [];
            for (const e of entries) {
                const song = this.songs.find(s => s.id === e.songId);
                if (song) {
                    song.lyricsData = e.lyricsData;
                    if (song.filePath && e.lyricsData) {
                        items.push({
                            filePath: song.filePath,
                            lyricsData: e.lyricsData
                        });
                    }
                }
            }
            if (items.length) {
                window.chrome.webview.postMessage(JSON.stringify({
                    type: "SAVE_LYRICS_BATCH",
                    items: items
                }));
            }
        }
    }

    async getAllLyricsFromDB() {
        return new Promise((resolve) => {
            const tx = this.db.transaction('lyrics', 'readonly');
            const req = tx.objectStore('lyrics').getAll();
            req.onsuccess = () => {
                const map = new Map();
                (req.result || []).forEach(r => {
                    if (r && r.songId != null && r.lyricsData != null) map.set(r.songId, r.lyricsData);
                });
                resolve(map);
            };
        });
    }

    async savePlaylistToDB(playlist) {
        return new Promise((resolve) => {
            const tx = this.db.transaction('playlists', 'readwrite');
            const req = tx.objectStore('playlists').put(playlist);
            req.onsuccess = () => resolve(req.result);
        });
    }

    async getPlaylistsFromDB() {
        return new Promise((resolve) => {
            const tx = this.db.transaction('playlists', 'readonly');
            const req = tx.objectStore('playlists').getAll();
            req.onsuccess = () => resolve(req.result || []);
        });
    }

    async deletePlaylistFromDB(id) {
        return new Promise((resolve) => {
            const tx = this.db.transaction('playlists', 'readwrite');
            tx.objectStore('playlists').delete(id);
            tx.oncomplete = () => resolve();
        });
    }

    /* ======================= Elements ======================= */

    initElements() {
        this.el = {
            fileInput: document.getElementById('file-input'),
            folderInput: document.getElementById('folder-input'),
            lyricsFileInput: document.getElementById('lyrics-file-input'),
            btnEmptySelect: document.getElementById('btn-empty-select'),
            songsRowsList: document.getElementById('songs-rows-list'),
            emptyState: document.getElementById('empty-state'),
            totalSongsCount: document.getElementById('total-songs-count'),
            tableHeader: document.querySelector('.table-columns-header'),

            searchInput: document.getElementById('search-input'),
            sortSelect: document.getElementById('sort-select'),
            genreSelect: document.getElementById('genre-select'),
            btnShuffleAll: document.getElementById('btn-shuffle-all'),
            btnRefresh: document.getElementById('btn-refresh'),
            btnSortOrder: document.getElementById('btn-sort-order'),
            btnViewToggle: document.getElementById('btn-view-toggle'),
            btnSettings: document.getElementById('btn-settings'),

            playerArt: document.getElementById('player-art'),
            playerArtPlaceholder: document.getElementById('player-art-placeholder'),
            playerTitle: document.getElementById('player-title'),
            playerArtist: document.getElementById('player-artist'),
            playerAlbum: document.getElementById('player-album'),
            playerFavBtn: document.getElementById('player-fav-btn'),
            btnPlayPause: document.getElementById('btn-play-pause'),
            btnPrev: document.getElementById('btn-prev'),
            btnNext: document.getElementById('btn-next'),
            btnShuffle: document.getElementById('btn-shuffle'),
            btnRepeat: document.getElementById('btn-repeat'),
            currentTime: document.getElementById('current-time'),
            durationTime: document.getElementById('duration-time'),
            progressContainer: document.getElementById('progress-container'),
            progressFill: document.getElementById('progress-fill'),
            progressHandle: document.getElementById('progress-handle'),
            btnToggleLyrics: document.getElementById('btn-toggle-lyrics'),
            lyricsSidebar: document.getElementById('lyrics-sidebar'),

            // Queue panel
            btnQueue: document.getElementById('btn-queue'),
            queueBadge: document.getElementById('queue-badge'),
            queuePanel: document.getElementById('queue-panel'),
            queueList: document.getElementById('queue-list'),
            queueCount: document.getElementById('queue-count'),
            btnClearQueue: document.getElementById('btn-clear-queue'),
            btnCloseQueue: document.getElementById('btn-close-queue'),

            lyricsDisplay: document.getElementById('lyrics-display'),
            btnEditLyricsTrigger: document.getElementById('btn-edit-lyrics-trigger'),
            btnImportLyricsFileSidebar: document.getElementById('btn-import-lyrics-file-sidebar'),
            btnImportLrcNoLyrics: document.getElementById('btn-import-lrc-no-lyrics'),
            btnAddLyricPrompt: document.getElementById('btn-add-lyric-prompt'),
            btnModalSelectFile: document.getElementById('btn-modal-select-file'),

            lyricsModal: document.getElementById('lyrics-modal'),
            closeLyricsModal: document.getElementById('close-lyrics-modal'),
            btnCancelLyrics: document.getElementById('btn-cancel-lyrics'),
            btnSaveLyrics: document.getElementById('btn-save-lyrics'),
            lyricsEditorInput: document.getElementById('lyrics-editor-input'),
            modalSongTitle: document.getElementById('modal-song-title'),
            modalSongArtist: document.getElementById('modal-song-artist'),
            btnInsertTimestamp: document.getElementById('btn-insert-timestamp'),
            syncedHelper: document.getElementById('synced-helper'),

            lyricsFetchModal: document.getElementById('lyrics-fetch-modal'),
            closeLyricsFetchModal: document.getElementById('close-lyrics-fetch-modal'),
            btnCancelLyricsFetch: document.getElementById('btn-cancel-lyrics-fetch'),
            btnConfirmLyricsFetch: document.getElementById('btn-confirm-lyrics-fetch'),
            lyricsFetchPreview: document.getElementById('lyrics-fetch-preview'),
            lyricsFetchSongInfo: document.getElementById('lyrics-fetch-song-info'),
            lyricsFetchStatus: document.getElementById('lyrics-fetch-status'),

            // Volume & Boost
            btnVolume: document.getElementById('btn-volume'),
            btnVolumeIcon: document.getElementById('btn-volume-icon'),
            volumePopup: document.getElementById('volume-popup'),
            barVolumeSlider: document.getElementById('bar-volume-slider'),
            barVolumeValue: document.getElementById('bar-volume-value'),
            volumeBoostBadge: document.getElementById('volume-boost-badge'),

            // Sleep Timer
            btnSleepTimer: document.getElementById('btn-sleep-timer'),
            sleepPopup: document.getElementById('sleep-timer-popup'),
            sleepStatus: document.getElementById('sleep-timer-status'),
            sleepBadge: document.getElementById('sleep-badge'),

            // Settings
            settingsModal: document.getElementById('settings-modal'),
            closeSettingsModal: document.getElementById('close-settings-modal'),
            btnCloseSettings: document.getElementById('btn-close-settings'),
            settingsVolume: document.getElementById('settings-volume'),
            settingsVolumeValue: document.getElementById('settings-volume-value'),
            settingsShowLyrics: document.getElementById('settings-show-lyrics'),
            btnChooseFolderSettings: document.getElementById('btn-choose-folder-settings'),
            btnClearFolderPath: document.getElementById('btn-clear-folder-path'),
            btnClearLibrary: document.getElementById('btn-clear-library'),
            settingsCurrentFolderPath: document.getElementById('settings-current-folder-path'),

            // Playlist picker modal
            playlistModal: document.getElementById('playlist-modal'),
            closePlaylistModal: document.getElementById('close-playlist-modal'),
            btnCancelPlaylist: document.getElementById('btn-cancel-playlist'),
            playlistPickerList: document.getElementById('playlist-picker-list'),
            newPlaylistName: document.getElementById('new-playlist-name'),
            btnCreatePlaylist: document.getElementById('btn-create-playlist'),

            // Edit playlist modal
            editPlaylistModal: document.getElementById('edit-playlist-modal'),
            closeEditPlaylistModal: document.getElementById('close-edit-playlist-modal'),
            btnCancelEditPlaylist: document.getElementById('btn-cancel-edit-playlist'),
            btnSaveEditPlaylist: document.getElementById('btn-save-edit-playlist'),
            editPlaylistName: document.getElementById('edit-playlist-name'),
            btnEditPlaylistCover: document.getElementById('btn-edit-playlist-cover'),
            btnEditPlaylistRemoveCover: document.getElementById('btn-edit-playlist-remove-cover'),
            editPlaylistCoverInput: document.getElementById('edit-playlist-cover-input'),
            editPlaylistCoverPreview: document.getElementById('edit-playlist-cover-preview'),

            // Toast / context menu
            toastContainer: document.getElementById('toast-container'),
            contextMenu: document.getElementById('context-menu'),

            // Fullscreen Overlay
            fsOverlay: document.getElementById('fullscreen-overlay'),
            fsBgBlur: document.getElementById('fs-bg-blur'),
            fs5lineWrapper: document.getElementById('fs-5line-wrapper'),
            fsCoverArt: document.getElementById('fs-cover-art'),
            fsCoverPlaceholder: document.getElementById('fs-cover-placeholder'),
            fsSongTitle: document.getElementById('fs-song-title'),
            fsSongArtist: document.getElementById('fs-song-artist'),
            btnFullscreenToggle: document.getElementById('btn-fullscreen-toggle'),
            btnExitFullscreen: document.getElementById('btn-exit-fullscreen'),
            fsBtnPrev: document.getElementById('fs-btn-prev'),
            fsBtnPlayPause: document.getElementById('fs-btn-play-pause'),
            fsBtnNext: document.getElementById('fs-btn-next'),

            fsHoverBtnPrev: document.getElementById('fs-hover-btn-prev'),
            fsHoverBtnPlayPause: document.getElementById('fs-hover-btn-play-pause'),
            fsHoverBtnNext: document.getElementById('fs-hover-btn-next'),
            fsHoverCurrentTime: document.getElementById('fs-hover-current-time'),
            fsHoverDurationTime: document.getElementById('fs-hover-duration-time'),
            fsHoverProgressContainer: document.getElementById('fs-hover-progress-container'),
            fsHoverProgressFill: document.getElementById('fs-hover-progress-fill'),
            fsBottomLeftStack: document.querySelector('.fs-bottom-left-stack'),
            fsNextTrackCard: document.getElementById('fs-next-track-card'),
            fsNextCoverArt: document.getElementById('fs-next-cover-art'),
            fsNextCoverPlaceholder: document.getElementById('fs-next-cover-placeholder'),
            fsNextSongTitle: document.getElementById('fs-next-song-title'),
            fsNextSongArtist: document.getElementById('fs-next-song-artist'),

            // Welcome / Setup Screen
            welcomeScreen: document.getElementById('welcome-setup-screen'),
            welcomeStepInitial: document.getElementById('welcome-step-initial'),
            welcomeStepScanning: document.getElementById('welcome-step-scanning'),
            btnWelcomeSelect: document.getElementById('btn-welcome-select'),
            btnEmptySelect: document.getElementById('btn-empty-select'),
            welcomePercentDisplay: document.getElementById('welcome-percent-display'),
            welcomeBarFill: document.getElementById('welcome-bar-fill'),
            welcomeScanStatusText: document.getElementById('welcome-scan-status-text'),
            welcomeScanFileName: document.getElementById('welcome-scan-file-name'),

            btnToggleFsSync: document.getElementById('btn-toggle-fs-sync'),
            fsSyncLabel: document.getElementById('fs-sync-label'),
            btnFsShuffle: document.getElementById('btn-fs-shuffle'),

            // Fullscreen Lyrics Timing Editor elements
            btnFsEditLyrics: document.getElementById('btn-fs-edit-lyrics'),
            fsLyricsEditorBar: document.getElementById('fs-lyrics-editor-bar'),
            btnFsLyricsPreview: document.getElementById('btn-fs-lyrics-preview'),
            btnFsLyricsSave: document.getElementById('btn-fs-lyrics-save'),
            btnFsLyricsCancel: document.getElementById('btn-fs-lyrics-cancel')
        };

        if (this.audio) {
            this.audio.volume = 1.0;
            this.audio.muted = false;
        }
    }

    /* ======================= Events ======================= */

    initEvents() {
        if (this.el.btnWelcomeSelect) {
            this.el.btnWelcomeSelect.addEventListener('click', () => {
                this.chooseFolder();
            });
        }
        if (this.el.btnEmptySelect) {
            this.el.btnEmptySelect.addEventListener('click', () => {
                this.chooseFolder();
            });
        }

        this.el.btnFullscreenToggle.addEventListener('click', () => this.openFullscreen());
        this.el.btnExitFullscreen.addEventListener('click', () => this.closeFullscreen());

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.isFullscreen) {
                if (this.isLyricsEditMode) {
                    this.exitLyricsEditMode();
                    return;
                }
                this.closeFullscreen();
                return;
            }

            if (e.key === 'Escape') {
                this.closeContextMenu();
            }

            const tag = document.activeElement ? document.activeElement.tagName : '';
            if (tag === 'INPUT' || tag === 'TEXTAREA' || e.ctrlKey || e.metaKey || e.altKey) return;

            switch (e.key) {
                case ' ':
                case 'Spacebar':
                    e.preventDefault();
                    this.togglePlayPause();
                    break;
                case 'ArrowRight':
                    e.preventDefault();
                    this.playNextTrack();
                    break;
                case 'ArrowLeft':
                    e.preventDefault();
                    this.handlePreviousAction();
                    break;
                case 'ArrowUp':
                    e.preventDefault();
                    this.seekLyricsByOffset(-1);
                    break;
                case 'ArrowDown':
                    e.preventDefault();
                    this.seekLyricsByOffset(1);
                    break;
                case 'f':
                case 'F':
                    if (this.currentTrackIndex !== -1) this.isFullscreen ? this.closeFullscreen() : this.openFullscreen();
                    break;
                case 'm':
                case 'M':
                    this.toggleMute();
                    break;
                case 'l':
                case 'L':
                    this.toggleLyricsSidebar();
                    break;
                case 'r':
                case 'R':
                    this.cycleRepeat();
                    break;
                case 's':
                case 'S':
                    this.toggleShuffle();
                    break;
                case '+':
                case '=':
                    e.preventDefault();
                    this.applyVolume(this.volume + 0.05);
                    this.showToast(`Volume: ${Math.round(this.volume * 100)}%${this.volume > 1.0 ? ' 🔥' : ''}`, 'fa-volume-high');
                    break;
                case '-':
                case '_':
                    e.preventDefault();
                    this.applyVolume(this.volume - 0.05);
                    this.showToast(`Volume: ${Math.round(this.volume * 100)}%${this.volume > 1.0 ? ' 🔥' : ''}`, 'fa-volume-low');
                    break;
            }
        });

        // Fullscreen controls
        if (this.el.fsBtnPrev) this.el.fsBtnPrev.addEventListener('click', () => this.handlePreviousAction());
        if (this.el.fsBtnNext) this.el.fsBtnNext.addEventListener('click', () => this.playNextTrack());
        if (this.el.fsBtnPlayPause) this.el.fsBtnPlayPause.addEventListener('click', () => this.togglePlayPause());
        if (this.el.fsHoverBtnPrev) this.el.fsHoverBtnPrev.addEventListener('click', () => this.handlePreviousAction());
        if (this.el.fsHoverBtnNext) this.el.fsHoverBtnNext.addEventListener('click', () => this.playNextTrack());
        if (this.el.fsHoverBtnPlayPause) this.el.fsHoverBtnPlayPause.addEventListener('click', () => this.togglePlayPause());

        if (this.el.fsHoverProgressContainer) {
            this.el.fsHoverProgressContainer.addEventListener('click', (e) => {
                const rect = this.el.fsHoverProgressContainer.getBoundingClientRect();
                if (rect.width <= 0) return;
                const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                if (this.audio && isFinite(this.audio.duration) && this.audio.duration > 0) {
                    this.audio.currentTime = pct * this.audio.duration;
                }
            });
            this.el.fsHoverProgressContainer.addEventListener('wheel', (e) => {
                e.preventDefault();
                this.seekByWheel(e.deltaY);
            }, { passive: false });
            this.initProgressDrag(this.el.fsHoverProgressContainer, this.el.fsHoverProgressFill, null);
        }

        if (this.el.btnToggleFsSync) {
            this.el.btnToggleFsSync.addEventListener('click', (e) => {
                e.stopPropagation();
                this.toggleLyricsSync();
            });
        }

        if (this.el.btnFsShuffle) {
            this.el.btnFsShuffle.addEventListener('click', (e) => {
                e.stopPropagation();
                this.toggleShuffle();
            });
        }

        // Lyrics timing editor controls
        if (this.el.btnFsEditLyrics) {
            this.el.btnFsEditLyrics.addEventListener('click', (e) => {
                e.stopPropagation();
                this.toggleLyricsEditMode();
            });
        }
        if (this.el.btnFsLyricsPreview) {
            this.el.btnFsLyricsPreview.addEventListener('click', (e) => {
                e.stopPropagation();
                this.toggleLyricsPreviewMode();
            });
        }
        if (this.el.btnFsLyricsSave) {
            this.el.btnFsLyricsSave.addEventListener('click', (e) => {
                e.stopPropagation();
                this.saveEditedLyrics();
            });
        }
        if (this.el.btnFsLyricsCancel) {
            this.el.btnFsLyricsCancel.addEventListener('click', (e) => {
                e.stopPropagation();
                this.exitLyricsEditMode();
            });
        }

        if (this.el.fsNextTrackCard) {
            this.el.fsNextTrackCard.addEventListener('click', () => this.playNextTrack());
        }

        // Folder / file picking (folder selection now lives in Settings)
        const scanSpotify = () => {
            if (window.chrome && window.chrome.webview) {
                window.chrome.webview.postMessage("SCAN_SPOTIFY_FOLDER");
            } else {
                this.el.folderInput.click();
            }
        };
        if (this.el.btnEmptySelect) this.el.btnEmptySelect.addEventListener('click', scanSpotify);

        // Lyrics import triggers
        const triggerLyricsPicker = () => {
            if (window.chrome && window.chrome.webview) {
                window.chrome.webview.postMessage("OPEN_LYRICS_PICKER");
            } else {
                this.el.lyricsFileInput.click();
            }
        };
        if (this.el.btnImportLyricsFileSidebar) this.el.btnImportLyricsFileSidebar.addEventListener('click', triggerLyricsPicker);
        if (this.el.btnImportLrcNoLyrics) this.el.btnImportLrcNoLyrics.addEventListener('click', triggerLyricsPicker);
        if (this.el.btnModalSelectFile) this.el.btnModalSelectFile.addEventListener('click', triggerLyricsPicker);
        if (this.el.btnAddLyricPrompt) this.el.btnAddLyricPrompt.addEventListener('click', () => this.openLyricsModal());

        if (this.el.closeLyricsFetchModal) this.el.closeLyricsFetchModal.addEventListener('click', () => this.closeLyricsFetchModal());
        if (this.el.btnCancelLyricsFetch) this.el.btnCancelLyricsFetch.addEventListener('click', () => this.closeLyricsFetchModal());
        if (this.el.btnConfirmLyricsFetch) this.el.btnConfirmLyricsFetch.addEventListener('click', () => this.confirmFetchedLyrics());

        this.el.lyricsFileInput.addEventListener('change', (e) => {
            if (e.target.files.length) {
                const file = e.target.files[0];
                const reader = new FileReader();
                reader.onload = async (evt) => {
                    const content = evt.target.result;
                    if (this.currentTrackIndex !== -1) {
                        const track = this.songs[this.currentTrackIndex];
                        await this.saveLyricsToDB(track.id, content);
                        this.loadLyricsForCurrentTrack();
                        this.showToast('Lyrics saved', 'fa-file-lines');
                    }
                };
                reader.readAsText(file);
            }
        });

        this.el.folderInput.addEventListener('change', (e) => this.handleFilesSelected(e.target.files));
        this.el.fileInput.addEventListener('change', (e) => this.handleFilesSelected(e.target.files));

        // Tabs
        document.querySelectorAll('.top-tab').forEach(tab => {
            tab.addEventListener('click', (e) => {
                document.querySelectorAll('.top-tab').forEach(t => {
                    t.classList.remove('active');
                    const ind = t.querySelector('.active-indicator');
                    if (ind) ind.remove();
                });
                const target = e.currentTarget;
                target.classList.add('active');
                target.insertAdjacentHTML('beforeend', '<div class="active-indicator"></div>');
                this.currentTab = target.dataset.tab;
                this._openPlaylistId = null;
                this.el.searchInput.value = '';
                this.render();
            });
        });

        // Search / sort / genre / actions
        let searchDebounceTimer = null;
        this.el.searchInput.addEventListener('input', () => {
            if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
            searchDebounceTimer = setTimeout(() => {
                this.render();
            }, 60);
        });
        this.el.sortSelect.addEventListener('change', () => {
            this.sortValue = this.el.sortSelect.value;
            this.sortDir = this.sortValue === 'added' ? -1 : 1;
            this.render();
        });
        if (this.el.btnSortOrder) {
            this.el.btnSortOrder.addEventListener('click', () => {
                this.sortDir = -this.sortDir;
                this.render();
            });
        }
        if (this.el.btnViewToggle) {
            this.el.btnViewToggle.addEventListener('click', () => this.toggleLyricsSidebar());
        }
        if (this.el.btnToggleLyrics) {
            this.el.btnToggleLyrics.addEventListener('click', () => this.toggleLyricsSidebar());
        }

        document.addEventListener('mouseover', (e) => {
            const row = e.target.closest('.song-card-row');
            if (row) this.updateRowMarquee(row, true);
        });

        document.addEventListener('mouseout', (e) => {
            const row = e.target.closest('.song-card-row');
            if (row) this.updateRowMarquee(row, false);
        });

        this.el.genreSelect.addEventListener('change', () => {
            this.genreFilter = this.el.genreSelect.value;
            this.render();
        });

        this.el.btnRefresh.addEventListener('click', () => {
            this.setRefreshLoading(true);
            this.showToast('Refreshing library...', 'fa-rotate-right');
            if (window.chrome && window.chrome.webview) {
                const folder = this.currentFolderPath || localStorage.getItem('melosik_folder_path') || "";
                window.chrome.webview.postMessage(JSON.stringify({
                    type: "SCAN_SPOTIFY_FOLDER",
                    folderPath: folder
                }));
            } else {
                this.el.folderInput.click();
            }
        });

        // Player controls
        this.el.btnPlayPause.addEventListener('click', () => this.togglePlayPause());
        if (this.el.btnPrev) this.el.btnPrev.addEventListener('click', () => this.handlePreviousAction());
        if (this.el.btnNext) this.el.btnNext.addEventListener('click', () => this.playNextTrack());
        this.el.btnShuffle.addEventListener('click', () => this.toggleShuffle());
        if (this.el.btnShuffleAll) {
            this.el.btnShuffleAll.addEventListener('click', () => {
                if (this.songs.length) {
                    this.isShuffle = true;
                    this.updateShuffleUI();
                    this.playQueue(this.songs, Math.floor(Math.random() * this.songs.length));
                }
            });
        }
        this.el.btnRepeat.addEventListener('click', () => this.cycleRepeat());

        this.audio.addEventListener('timeupdate', () => this.onTimeUpdate());
        this.audio.addEventListener('loadedmetadata', () => {
            const dur = this.audio.duration || 0;
            this.el.durationTime.textContent = this.formatTime(dur);
            if (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex]) {
                this.songs[this.currentTrackIndex].duration = dur;
                this.saveSongToDB(this.songs[this.currentTrackIndex]);
            }
        });
        this.audio.addEventListener('ended', () => this.onTrackEnded());
        this.audio.addEventListener('error', (e) => this.handleAudioError(e));
        this.audio.addEventListener('play', () => { this.saveResumePosition(); this.syncPlayIcons(true); this._startSmoothProgressLoop(); });
        this.audio.addEventListener('pause', () => { this.saveResumePosition(); this.syncPlayIcons(false); });

        this.el.progressContainer.addEventListener('click', (e) => {
            const rect = this.el.progressContainer.getBoundingClientRect();
            if (rect.width <= 0) return;
            const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            if (this.audio && isFinite(this.audio.duration) && this.audio.duration > 0) {
                this.audio.currentTime = pos * this.audio.duration;
            }
        });
        this.el.progressContainer.addEventListener('wheel', (e) => {
            e.preventDefault();
            this.seekByWheel(e.deltaY);
        }, { passive: false });
        this.initProgressDrag(this.el.progressContainer, this.el.progressFill, this.el.progressHandle);

        this.el.playerFavBtn.addEventListener('click', () => {
            const cur = this.getCurrentTrack();
            if (cur) {
                this.toggleFav(cur.id);
            }
        });

        // Queue panel
        if (this.el.btnQueue) {
            this.el.btnQueue.addEventListener('click', (e) => {
                e.stopPropagation();
                this.toggleQueuePanel();
            });
        }
        if (this.el.btnCloseQueue) this.el.btnCloseQueue.addEventListener('click', () => this.closeQueuePanel());
        if (this.el.btnClearQueue) {
            this.el.btnClearQueue.addEventListener('click', () => {
                this.upNext = [];
                this.renderQueue();
                this.showToast('Queue cleared', 'fa-broom');
            });
        }
        if (this.el.queuePanel) this.el.queuePanel.addEventListener('click', (e) => e.stopPropagation());
        document.addEventListener('click', () => this.closeQueuePanel());

        if (this.el.queueList) {
            this.el.queueList.addEventListener('click', (e) => {
                const row = e.target.closest('.queue-row');
                if (!row) return;
                const removeBtn = e.target.closest('.queue-remove');
                if (removeBtn) {
                    const qidx = parseInt(row.dataset.qidx, 10);
                    if (!isNaN(qidx) && this.upNext[qidx]) {
                        this.upNext.splice(qidx, 1);
                        this.renderQueue();
                        this.showToast('Removed from queue', 'fa-list-ol');
                    }
                    return;
                }
                const qidx = parseInt(row.dataset.qidx, 10);
                if (!isNaN(qidx) && this.upNext[qidx]) {
                    this.playById(this.upNext[qidx].id);
                    return;
                }
                const aidx = parseInt(row.dataset.aidx, 10);
                if (!isNaN(aidx)) {
                    const auto = this.computeAutoNext(12);
                    if (auto[aidx]) this.playById(auto[aidx].id);
                }
            });

            // Drag & drop reordering
            let dragState = null;
            const getInsertIdx = (e) => {
                const rows = Array.from(this.el.queueList.querySelectorAll('.queue-row'));
                let insertIdx = 0;
                for (let i = 0; i < rows.length; i++) {
                    const r = rows[i].getBoundingClientRect();
                    if (e.clientY > r.top + r.height / 2) insertIdx = i + 1;
                }
                return insertIdx;
            };
            const clearDropIndicators = () => {
                this.el.queueList.querySelectorAll('.queue-row.drop-above').forEach(r => r.classList.remove('drop-above'));
            };

            this.el.queueList.addEventListener('dragstart', (e) => {
                const row = e.target.closest('.queue-row');
                if (!row) return;
                dragState = {
                    src: row.dataset.src,
                    qidx: parseInt(row.dataset.qidx, 10),
                    aidx: parseInt(row.dataset.aidx, 10)
                };
                row.classList.add('dragging');
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', 'queue-item');
            });
            this.el.queueList.addEventListener('dragend', () => {
                clearDropIndicators();
                this.el.queueList.querySelectorAll('.queue-row.dragging').forEach(r => r.classList.remove('dragging'));
                dragState = null;
            });
            this.el.queueList.addEventListener('dragover', (e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                clearDropIndicators();
                const insertIdx = getInsertIdx(e);
                const rows = Array.from(this.el.queueList.querySelectorAll('.queue-row'));
                if (rows[insertIdx]) rows[insertIdx].classList.add('drop-above');
            });
            this.el.queueList.addEventListener('drop', (e) => {
                e.preventDefault();
                clearDropIndicators();
                if (!dragState) return;
                const insertIdx = getInsertIdx(e);
                const pos = Math.max(0, Math.min(insertIdx, this.upNext.length));

                if (dragState.src === 'queue') {
                    const item = this.upNext.splice(dragState.qidx, 1)[0];
                    if (item) this.upNext.splice(pos, 0, item);
                } else {
                    const auto = this.computeAutoNext(12);
                    const song = auto[dragState.aidx];
                    const currentId = this.currentTrackIndex !== -1 ? (this.songs[this.currentTrackIndex]?.id ?? null) : null;
                    if (song && song.id !== currentId && !this.upNext.some(s => s.id === song.id)) {
                        this.upNext.splice(pos, 0, song);
                    }
                }
                dragState = null;
                this.renderQueue();
            });
        }

        this.el.btnEditLyricsTrigger.addEventListener('click', () => this.openLyricsModal());
        this.el.closeLyricsModal.addEventListener('click', () => this.closeLyricsModal());
        this.el.btnCancelLyrics.addEventListener('click', () => this.closeLyricsModal());
        this.el.btnSaveLyrics.addEventListener('click', () => this.saveCurrentLyrics());

        this.el.btnInsertTimestamp.addEventListener('click', () => {
            const time = this.audio.currentTime || 0;
            const mins = Math.floor(time / 60).toString().padStart(2, '0');
            const secs = Math.floor(time % 60).toString().padStart(2, '0');
            const ms = Math.floor((time % 1) * 100).toString().padStart(2, '0');
            const stamp = `[${mins}:${secs}.${ms}] `;
            const area = this.el.lyricsEditorInput;
            const start = area.selectionStart;
            area.value = area.value.substring(0, start) + stamp + area.value.substring(start);
            area.focus();
        });

        document.querySelectorAll('input[name="lyrics-type"]').forEach(r => {
            r.addEventListener('change', (e) => {
                this.lyricsMode = e.target.value;
                this.el.syncedHelper.style.display = (this.lyricsMode === 'synced') ? 'block' : 'none';
            });
        });

        // Sleep timer
        if (this.el.btnSleepTimer) {
            this.el.btnSleepTimer.addEventListener('click', (e) => {
                e.stopPropagation();
                this.toggleSleepPopup();
            });
            document.addEventListener('click', () => {
                if (this.el.sleepPopup && this.el.sleepPopup.style.display !== 'none') {
                    this.el.sleepPopup.style.display = 'none';
                }
            });
            document.querySelectorAll('#sleep-timer-popup [data-min]').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const min = parseInt(btn.dataset.min, 10);
                    this.setSleepTimer(min);
                });
            });
            if (this.el.sleepPopup) {
                this.el.sleepPopup.addEventListener('click', (e) => e.stopPropagation());
            }
            const endBtn = document.querySelector('#sleep-timer-popup [data-mode="end"]');
            if (endBtn) endBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.setSleepTimer('end');
            });
            const offBtn = document.querySelector('#sleep-timer-popup [data-mode="off"]');
            if (offBtn) offBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.setSleepTimer(0);
            });
        }

        // Volume & Boost
        if (this.el.btnVolume) {
            this.el.btnVolume.addEventListener('click', (e) => {
                e.stopPropagation();
                this.toggleVolumePopup();
            });
            this.el.btnVolume.addEventListener('wheel', (e) => {
                e.preventDefault();
                const step = e.deltaY < 0 ? 0.05 : -0.05;
                this.applyVolume(this.volume + step);
            });
        }
        if (this.el.volumePopup) {
            this.el.volumePopup.addEventListener('click', (e) => e.stopPropagation());
            this.el.volumePopup.addEventListener('wheel', (e) => {
                e.stopPropagation();
            });
        }
        if (this.el.barVolumeSlider) {
            this.el.barVolumeSlider.addEventListener('input', (e) => {
                this.applyVolume(parseFloat(e.target.value));
            });
        }
        document.querySelectorAll('.volume-presets-row [data-vol]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const v = parseFloat(btn.dataset.vol);
                if (v === 0) {
                    if (this.audio) this.audio.muted = true;
                    this.applyVolume(this.volume);
                } else {
                    if (this.audio) this.audio.muted = false;
                    this.applyVolume(v);
                }
            });
        });
        document.addEventListener('click', () => {
            if (this.el.volumePopup && this.el.volumePopup.style.display !== 'none') {
                this.el.volumePopup.style.display = 'none';
            }
        });

        // Sidebar Collapse / Expand Toggle
        const btnToggleSidebar = document.getElementById('btn-toggle-sidebar');
        if (btnToggleSidebar) {
            btnToggleSidebar.title = document.body.classList.contains('sidebar-collapsed') ? 'Expand Sidebar' : 'Collapse Sidebar';
            btnToggleSidebar.addEventListener('click', () => this.toggleSidebar());
        }
        const searchPill = document.querySelector('.header-search-pill');
        if (searchPill) {
            searchPill.addEventListener('click', () => {
                if (document.body.classList.contains('sidebar-collapsed')) {
                    this.setSidebarCollapsed(false);
                    if (this.el.searchInput) {
                        setTimeout(() => this.el.searchInput.focus(), 60);
                    }
                }
            });
        }

        // Settings
        if (this.el.btnSettings) this.el.btnSettings.addEventListener('click', () => this.openSettings());
        if (this.el.closeSettingsModal) this.el.closeSettingsModal.addEventListener('click', () => this.closeSettings());
        if (this.el.btnCloseSettings) this.el.btnCloseSettings.addEventListener('click', () => this.closeSettings());
        if (this.el.settingsVolume) {
            this.el.settingsVolume.addEventListener('input', (e) => {
                this.applyVolume(parseFloat(e.target.value));
            });
        }
        if (this.el.settingsShowLyrics) {
            this.el.settingsShowLyrics.addEventListener('change', () => {
                this.setLyricsSidebarVisible(this.el.settingsShowLyrics.checked, false);
            });
        }
        const btnThemeGlass = document.getElementById('btn-theme-glass');
        const btnThemeFlat = document.getElementById('btn-theme-flat');
        const btnThemeClassic = document.getElementById('btn-theme-classic');
        if (btnThemeGlass) btnThemeGlass.addEventListener('click', () => this.applyUITheme('glass', true));
        if (btnThemeFlat) btnThemeFlat.addEventListener('click', () => this.applyUITheme('flat', true));
        if (btnThemeClassic) btnThemeClassic.addEventListener('click', () => this.applyUITheme('classic', true));

        // Click outside any modal card to close the modal
        if (this.el.settingsModal) {
            this.el.settingsModal.addEventListener('click', (e) => {
                if (e.target === this.el.settingsModal) this.closeSettings();
            });
        }
        if (this.el.lyricsModal) {
            this.el.lyricsModal.addEventListener('click', (e) => {
                if (e.target === this.el.lyricsModal) this.closeLyricsModal();
            });
        }
        if (this.el.playlistModal) {
            this.el.playlistModal.addEventListener('click', (e) => {
                if (e.target === this.el.playlistModal) this.closePlaylistPicker();
            });
        }
        if (this.el.editPlaylistModal) {
            this.el.editPlaylistModal.addEventListener('click', (e) => {
                if (e.target === this.el.editPlaylistModal) this.closeEditPlaylist();
            });
        }
        if (this.el.lyricsFetchModal) {
            this.el.lyricsFetchModal.addEventListener('click', (e) => {
                if (e.target === this.el.lyricsFetchModal) this.closeLyricsFetchModal();
            });
        }

        // Auto-Update UI Events
        this._latestUpdateInfo = null;
        const publicUrlInput = document.getElementById('settings-public-update-url');
        if (publicUrlInput) {
            try { publicUrlInput.value = localStorage.getItem('melosik_update_public_url') || ''; } catch { }
            publicUrlInput.addEventListener('change', () => {
                try { localStorage.setItem('melosik_update_public_url', publicUrlInput.value.trim()); } catch { }
            });
        }
        const btnCheckUpdatesNow = document.getElementById('btn-check-updates-now');
        if (btnCheckUpdatesNow) {
            btnCheckUpdatesNow.addEventListener('click', () => {
                if (publicUrlInput) {
                    try { localStorage.setItem('melosik_update_public_url', publicUrlInput.value.trim()); } catch { }
                }
                this.checkForUpdates(true);
            });
        }
        const btnUpdateDetails = document.getElementById('btn-update-details');
        if (btnUpdateDetails) btnUpdateDetails.addEventListener('click', () => this.openUpdateDetailsModal());
        const btnUpdateInstall = document.getElementById('btn-update-install');
        if (btnUpdateInstall) btnUpdateInstall.addEventListener('click', () => this.triggerInstallUpdate());
        const btnUpdateDismiss = document.getElementById('btn-update-dismiss');
        if (btnUpdateDismiss) {
            btnUpdateDismiss.addEventListener('click', () => {
                const banner = document.getElementById('update-banner');
                if (banner) banner.style.display = 'none';
            });
        }
        const updateModal = document.getElementById('update-details-modal');
        const closeUpdateModal = document.getElementById('close-update-modal');
        const btnCloseUpdateModal = document.getElementById('btn-close-update-modal');
        const btnUpdateModalInstall = document.getElementById('btn-update-modal-install');
        if (closeUpdateModal) closeUpdateModal.addEventListener('click', () => this.closeUpdateDetailsModal());
        if (btnCloseUpdateModal) btnCloseUpdateModal.addEventListener('click', () => this.closeUpdateDetailsModal());
        if (btnUpdateModalInstall) btnUpdateModalInstall.addEventListener('click', () => {
            this.closeUpdateDetailsModal();
            this.triggerInstallUpdate();
        });
        if (updateModal) {
            updateModal.addEventListener('click', (e) => {
                if (e.target === updateModal) this.closeUpdateDetailsModal();
            });
        }

        // Silent background update check shortly after launch
        setTimeout(() => this.checkForUpdates(false), 3000);

        // Fullscreen cursor auto-hide after 2s idle while playing
        this._fsCursorTimer = null;
        if (this.el.fsOverlay) {
            const onFsActivity = () => this._resetFullscreenCursorTimer();
            this.el.fsOverlay.addEventListener('mousemove', onFsActivity, { passive: true });
            this.el.fsOverlay.addEventListener('mousedown', onFsActivity, { passive: true });
        }
        if (this.audio) {
            this.audio.addEventListener('play', () => this._resetFullscreenCursorTimer());
            this.audio.addEventListener('pause', () => this._clearFullscreenCursorHide());
            this.audio.addEventListener('ended', () => this._clearFullscreenCursorHide());
        }

        // Accent Color Swatches, Auto-Cover Mode & Custom Picker
        const btnAccentAuto = document.getElementById('btn-accent-auto');
        if (btnAccentAuto) {
            btnAccentAuto.addEventListener('click', () => this.applyAccentMode('auto'));
        }
        document.querySelectorAll('.accent-swatch').forEach(btn => {
            btn.addEventListener('click', () => {
                const hex = btn.getAttribute('data-accent');
                if (hex) {
                    this.accentMode = 'fixed';
                    try { localStorage.setItem('melosik_accent_mode', 'fixed'); } catch { }
                    this.applyAccentColor(hex, true);
                }
            });
        });
        const customAccentInput = document.getElementById('settings-accent-custom');
        if (customAccentInput) {
            customAccentInput.addEventListener('input', (e) => {
                this.accentMode = 'fixed';
                try { localStorage.setItem('melosik_accent_mode', 'fixed'); } catch { }
                this.applyAccentColor(e.target.value, false);
            });
            customAccentInput.addEventListener('change', (e) => {
                this.accentMode = 'fixed';
                try { localStorage.setItem('melosik_accent_mode', 'fixed'); } catch { }
                this.applyAccentColor(e.target.value, true);
            });
        }

        // Preemptive Infinite Scroll for batched song rendering
        const scrollBox = document.querySelector('.songs-scroll-container');
        if (scrollBox) {
            this._songsScrollBox = scrollBox;
            scrollBox.addEventListener('scroll', () => {
                if (!this._batchState || this._batchState.rendered >= this._batchState.list.length) return;
                const remaining = scrollBox.scrollHeight - scrollBox.scrollTop - scrollBox.clientHeight;
                if (remaining < 480) {
                    this.appendNextSongsBatch();
                }
            }, { passive: true });
        }

        // Settings Tabs, Reset Accent, Lyrics Size, Row Density, Playback Speed
        document.querySelectorAll('.settings-tab-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const target = btn.getAttribute('data-settings-tab');
                document.querySelectorAll('.settings-tab-btn').forEach(b => b.classList.toggle('active', b === btn));
                document.querySelectorAll('.settings-tab-pane').forEach(p => {
                    p.classList.toggle('active', p.getAttribute('data-settings-pane') === target);
                });
            });
        });

        const btnResetAccent = document.getElementById('btn-reset-accent');
        if (btnResetAccent) btnResetAccent.addEventListener('click', () => {
            this.accentMode = 'fixed';
            try { localStorage.setItem('melosik_accent_mode', 'fixed'); } catch { }
            this.applyAccentColor('#9ca3af', true);
        });

        document.querySelectorAll('[data-lyrics-size]').forEach(btn => {
            btn.addEventListener('click', () => this.applyLyricsFontSize(btn.getAttribute('data-lyrics-size'), true));
        });
        document.querySelectorAll('[data-lyrics-style]').forEach(btn => {
            btn.addEventListener('click', () => this.applyLyricsStyle(btn.getAttribute('data-lyrics-style'), true));
        });
        document.querySelectorAll('[data-density]').forEach(btn => {
            btn.addEventListener('click', () => this.applyRowDensity(btn.getAttribute('data-density'), true));
        });
        document.querySelectorAll('[data-row-layout]').forEach(btn => {
            btn.addEventListener('click', () => this.applyRowLayout(btn.getAttribute('data-row-layout')));
        });
        document.querySelectorAll('[data-fs-lines]').forEach(btn => {
            btn.addEventListener('click', () => this.applyFullscreenLinesCount(parseInt(btn.getAttribute('data-fs-lines'), 10), true));
        });
        document.querySelectorAll('[data-speed]').forEach(btn => {
            btn.addEventListener('click', () => this.applyPlaybackSpeed(parseFloat(btn.getAttribute('data-speed')), true));
        });

        // Queue Search & Shuffle Queue
        const queueSearch = document.getElementById('queue-search-input');
        if (queueSearch) {
            queueSearch.addEventListener('input', () => this.renderQueue());
        }
        const btnShuffleQueue = document.getElementById('btn-shuffle-queue');
        if (btnShuffleQueue) {
            btnShuffleQueue.addEventListener('click', () => this.shuffleUpcomingQueue());
        }

        // Custom Animated Sort & Genre Dropdowns
        this.initCustomDropdowns();
        if (this.el.btnChooseFolderSettings) {
            this.el.btnChooseFolderSettings.addEventListener('click', () => {
                this.closeSettings();
                if (window.chrome && window.chrome.webview) {
                    window.chrome.webview.postMessage("OPEN_FOLDER_PICKER");
                } else {
                    this.el.folderInput.click();
                }
            });
        }
        if (this.el.btnClearFolderPath) {
            this.el.btnClearFolderPath.addEventListener('click', async () => {
                if (!confirm('Remove the saved music folder path and clear songs?')) return;
                this.currentFolderPath = '';
                try { localStorage.removeItem('melosik_folder_path'); } catch { }
                if (window.chrome && window.chrome.webview) {
                    window.chrome.webview.postMessage("CLEAR_FOLDER_PATH");
                }
                await this.clearSongsDB();
                this.songs = [];
                this.history = [];
                try { localStorage.setItem('melosik_history_v1', '[]'); } catch { }
                this.audio.pause();
                this.audio.src = '';
                this.currentTrackIndex = -1;
                this.isPlaying = false;
                this.syncPlayIcons(false);
                this.resetPlayerBarUI();
                this.updateFolderSettingsUI();
                this.closeSettings();
                this.render();
                this.showWelcomeScreen();
                this.showToast('Music folder path removed', 'fa-folder-minus');
            });
        }
        if (this.el.btnClearLibrary) {
            this.el.btnClearLibrary.addEventListener('click', () => this.clearLibrary());
        }

        // Playlist picker modal
        if (this.el.closePlaylistModal) this.el.closePlaylistModal.addEventListener('click', () => this.closePlaylistPicker());
        if (this.el.btnCancelPlaylist) this.el.btnCancelPlaylist.addEventListener('click', () => this.closePlaylistPicker());
        if (this.el.btnCreatePlaylist) {
            this.el.btnCreatePlaylist.addEventListener('click', async () => {
                const name = this.el.newPlaylistName.value.trim();
                if (!name) return;

                const songIds = [];
                const songPaths = [];
                if (this._pendingPlaylistSongId !== null) {
                    const song = this.songs.find(s => s.id === this._pendingPlaylistSongId);
                    songIds.push(this._pendingPlaylistSongId);
                    if (song && (song.filePath || song.fileUrl)) {
                        songPaths.push(song.filePath || song.fileUrl);
                    }
                }

                await this.savePlaylistToDB({ name, songIds, songPaths, createdAt: Date.now() });

                this.el.newPlaylistName.value = '';
                this.closePlaylistPicker();
                this.render();
                if (this._pendingPlaylistSongId !== null) {
                    this.showToast(`Created "${name}" & added song`, 'fa-circle-check');
                } else {
                    this.showToast(`Playlist "${name}" created`, 'fa-list-ul');
                }
            });
        }
        if (this.el.newPlaylistName) {
            this.el.newPlaylistName.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') this.el.btnCreatePlaylist.click();
            });
        }

        // Edit playlist modal
        if (this.el.closeEditPlaylistModal) this.el.closeEditPlaylistModal.addEventListener('click', () => this.closeEditPlaylist());
        if (this.el.btnCancelEditPlaylist) this.el.btnCancelEditPlaylist.addEventListener('click', () => this.closeEditPlaylist());
        if (this.el.btnSaveEditPlaylist) this.el.btnSaveEditPlaylist.addEventListener('click', () => this.saveEditPlaylist());
        if (this.el.btnEditPlaylistCover) this.el.btnEditPlaylistCover.addEventListener('click', () => this.el.editPlaylistCoverInput.click());
        if (this.el.btnEditPlaylistRemoveCover) {
            this.el.btnEditPlaylistRemoveCover.addEventListener('click', () => {
                this._editPlaylistCoverData = null;
                this.updateEditPlaylistCoverPreview();
            });
        }
        if (this.el.editPlaylistCoverInput) {
            this.el.editPlaylistCoverInput.addEventListener('change', (e) => {
                const file = e.target.files[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = (evt) => {
                    this._editPlaylistCoverData = evt.target.result;
                    this.updateEditPlaylistCoverPreview();
                };
                reader.readAsDataURL(file);
            });
        }
        if (this.el.editPlaylistName) {
            this.el.editPlaylistName.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') this.el.btnSaveEditPlaylist.click();
            });
        }

        // Drag & drop files (no background overlay)
        window.addEventListener('dragover', (e) => {
            e.preventDefault();
        });
        window.addEventListener('drop', (e) => {
            e.preventDefault();
            if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
                this.handleFilesSelected(e.dataTransfer.files);
            }
        });

        // Right-click context menu on song rows
        document.addEventListener('contextmenu', (e) => {
            const row = e.target.closest('.song-card-row');
            if (row) {
                e.preventDefault();
                const index = parseInt(row.dataset.index, 10);
                if (!isNaN(index)) this.openContextMenu(index, e.clientX, e.clientY);
            } else {
                this.closeContextMenu();
            }
        });
        document.addEventListener('click', () => this.closeContextMenu());
        document.addEventListener('scroll', (e) => {
            if (e.target && e.target.closest && e.target.closest('#lyrics-sidebar, #queue-panel')) return;
            this.closeContextMenu();
        }, true);
        if (this.el.contextMenu) {
            this.el.contextMenu.addEventListener('click', (e) => {
                const item = e.target.closest('.context-menu-item');
                if (!item) return;
                const action = this._contextActions ? this._contextActions[item.dataset.action] : null;
                this.closeContextMenu();
                if (action) action();
            });
        }
    }

    /* ======================= Native bridge (C# WebView2) ======================= */

    initNativeBridge() {
        if (window.chrome && window.chrome.webview) {
            window.chrome.webview.addEventListener('message', async (event) => {
                const data = event.data;
                if (data && data.type === 'NATIVE_SCAN_PROGRESS') {
                    this.handleScanProgress(data);
                } else if (data && data.type === 'NATIVE_SONGS_LOADED') {
                    await this.handleNativeSongs(data);
                } else if (data && data.type === 'LYRICS_FILE_SELECTED') {
                    if (this.currentTrackIndex !== -1 && data.lyricsData) {
                        const track = this.songs[this.currentTrackIndex];
                        await this.saveLyricsToDB(track.id, data.lyricsData);
                        this.loadLyricsForCurrentTrack();
                        this.showToast('Lyrics loaded', 'fa-file-lines');
                        if (this.el.lyricsModal.style.display !== 'none') {
                            this.el.lyricsEditorInput.value = data.lyricsData;
                        }
                    }
                } else if (data && data.type === 'TRACK_LYRICS_FOUND') {
                    if (data.songId && data.lyricsData) {
                        await this.saveLyricsToDB(data.songId, data.lyricsData);
                        if (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex]?.id === data.songId) {
                            this.loadLyricsForCurrentTrack();
                        }
                    }
                } else if (data && data.type === 'DOWNLOAD_PROGRESS') {
                    this.handleDownloadProgress(data);
                } else if (data && data.type === 'DOWNLOAD_COMPLETE') {
                    this.handleDownloadComplete(data);
                } else if (data && data.type === 'DOWNLOAD_ERROR') {
                    this.handleDownloadError(data);
                } else if (data && data.type === 'IMPORT_PROGRESS') {
                    this.handleImportProgress(data);
                } else if (data && data.type === 'IMPORT_COMPLETE') {
                    this.handleImportComplete(data);
                } else if (data && data.type === 'IMPORT_ERROR') {
                    this.handleImportError(data);
                } else if (data && data.type === 'PLAY_SONG') {
                    let index = -1;
                    if (data.filePath && this.songs) {
                        index = this.songs.findIndex(s => s.filePath && s.filePath.toLowerCase() === data.filePath.toLowerCase());
                    }
                    if (index === -1 && data.title && this.songs) {
                        index = this.songs.findIndex(s => s.title && s.title.toLowerCase() === data.title.toLowerCase());
                    }
                    if (index !== -1) {
                        this.playTrack(index);
                    }
                } else if (data && data.type === 'SEEK') {
                    if (this.audio && typeof data.time === 'number') {
                        this.audio.currentTime = data.time;
                        this.notifyStateToNative();
                    }
                } else if (data && data.type === 'SET_VOLUME') {
                    if (typeof data.volume === 'number') {
                        const v = Math.max(0, Math.min(2.0, data.volume));
                        this.applyVolume(v);
                        this.notifyStateToNative();
                    }
                } else if (data && data.type === 'UPDATE_CHECK_RESULT') {
                    this.handleUpdateCheckResult(data);
                } else if (data && data.type === 'UPDATE_DOWNLOAD_PROGRESS') {
                    this.handleUpdateDownloadProgress(data);
                } else if (data && data.type === 'UPDATE_DOWNLOAD_ERROR') {
                    this.handleUpdateDownloadError(data);
                } else if (typeof data === 'string') {
                    if (data === 'MEDIA_PLAY_PAUSE') this.togglePlayPause();
                    else if (data === 'MEDIA_PLAY') { if (this.audio && this.audio.paused) this.togglePlayPause(); }
                    else if (data === 'MEDIA_PAUSE') { if (this.audio && !this.audio.paused) this.togglePlayPause(); }
                    else if (data === 'MEDIA_NEXT') this.playNextTrack();
                    else if (data === 'MEDIA_PREV') this.handlePreviousAction();
                    else if (data === 'MEDIA_STOP') { if (this.audio) this.audio.pause(); }
                }
            });

            if (this.audio) {
                this.audio.addEventListener('play', () => this.notifyStateToNative());
                this.audio.addEventListener('pause', () => this.notifyStateToNative());
                this.audio.addEventListener('ended', () => this.notifyStateToNative());
                this.audio.addEventListener('loadedmetadata', () => this.notifyStateToNative());
                this.audio.addEventListener('seeked', () => this.notifyStateToNative());
                let lastNotify = 0;
                this.audio.addEventListener('timeupdate', () => {
                    const now = Date.now();
                    if (now - lastNotify > 1000) {
                        lastNotify = now;
                        this.notifyStateToNative();
                    }
                });
            }
        }
    }

    notifyStateToNative() {
        if (window.chrome && window.chrome.webview) {
            try {
                const song = (this.currentTrackIndex !== -1 && this.songs) ? this.songs[this.currentTrackIndex] : null;
                window.chrome.webview.postMessage(JSON.stringify({
                    type: 'PLAYBACK_UPDATE',
                    isPlaying: this.audio ? !this.audio.paused : !!this.isPlaying,
                    title: song ? (song.title || '') : '',
                    artist: song ? (song.artist || '') : '',
                    album: song ? (song.album || '') : '',
                    filePath: song ? (song.filePath || '') : '',
                    duration: (this.audio && this.audio.duration) ? this.audio.duration : (song ? (song.duration || 0) : 0),
                    currentTime: (this.audio && this.audio.currentTime) ? this.audio.currentTime : 0,
                    volume: typeof this.volume === 'number' ? Math.min(1.0, this.volume) : 1.0,
                    lyricsData: song ? (song.lyricsData || null) : null
                }));
            } catch (e) { }
        }
    }

    async handleNativeSongs(data) {
        if (!data || !data.songs) return;
        if (this._isHandlingNativeSongs) return;
        this._isHandlingNativeSongs = true;

        try {
            if (data.folderPath) {
                this.currentFolderPath = data.folderPath;
                try { localStorage.setItem('melosik_folder_path', data.folderPath); } catch { }
                this.updateFolderSettingsUI();
            }

            // Deduplicate incoming songs array by filePath / URL / identity
            const seenIncoming = new Set();
            const uniqueIncoming = [];
            for (const s of data.songs) {
                const key = (s.filePath || s.fileUrl || (s.title + '___' + s.artist)).toLowerCase();
                if (!seenIncoming.has(key)) {
                    seenIncoming.add(key);
                    uniqueIncoming.push(s);
                }
            }

            // Preserve favorites, genres, dates and lyrics across rescans (keyed by file path)
            const oldSongs = await this.getSongsFromDB();
            const oldMeta = new Map();
            const oldLyrics = new Map();
            const allLyrics = await this.getAllLyricsFromDB();
            for (const s of oldSongs) {
                const key = (s.filePath || s.fileUrl || '').toLowerCase();
                if (key) {
                    oldMeta.set(key, { isFav: !!s.isFav, genre: s.genre || '', dateAdded: s.dateAdded });
                    const lyr = allLyrics.get(s.id);
                    if (lyr) oldLyrics.set(key, lyr);
                }
            }

            // Remember currently playing track ID or file path before re-mapping
            const currentSongBefore = (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex]) ? this.songs[this.currentTrackIndex] : null;
            const currentPathBefore = currentSongBefore ? (currentSongBefore.filePath || currentSongBefore.fileUrl) : null;
            const wasPlaying = this.isPlaying;

            await this.clearSongsDB();
            this.songs = [];

            const toSave = [];
            const lyricsToSave = [];
            for (const s of uniqueIncoming) {
                const key = (s.filePath || '').toLowerCase();
                const meta = oldMeta.get(key) || {};
                toSave.push({
                    filePath: s.filePath,
                    title: s.title,
                    artist: s.artist,
                    album: s.album,
                    year: s.year,
                    duration: s.duration || 0,
                    fileUrl: s.fileUrl,
                    coverArt: s.coverArt,
                    isFav: !!meta.isFav,
                    genre: s.genre || meta.genre || '',
                    dateAdded: meta.dateAdded || new Date().getTime(),
                    createdAt: s.createdAt || 0
                });
                const lyr = oldLyrics.get(key) || s.lyricsData;
                if (lyr) lyricsToSave.push({ filePath: s.filePath, lyricsData: lyr });
            }

            // One IndexedDB transaction for all songs + one for all lyrics instead of per-song awaits
            const ids = await this.saveSongsToDBBatch(toSave);
            toSave.forEach((songData, i) => {
                songData.id = ids[i];
                this.songs.push(songData);
            });

            const pathToId = new Map();
            toSave.forEach((songData, i) => { if (songData.filePath) pathToId.set(songData.filePath, ids[i]); });
            const lyricsBatch = lyricsToSave
                .filter(l => pathToId.has(l.filePath))
                .map(l => ({ songId: pathToId.get(l.filePath), lyricsData: l.lyricsData }));
            if (lyricsBatch.length) await this.saveLyricsToDBBatch(lyricsBatch, false);

            // Re-map history IDs to the new database IDs (keyed by file path)
            this.songs.forEach(s => { if (s.filePath) pathToId.set(s.filePath, s.id); });
            this.history = this.history
                .map(h => {
                    const newId = (h.path && pathToId.has(h.path)) ? pathToId.get(h.path) : h.id;
                    return { id: newId, path: h.path || '', t: h.t };
                })
                .filter(h => this.songs.some(s => s.id === h.id));
            try { localStorage.setItem('melosik_history_v1', JSON.stringify(this.history)); } catch { }

            // Remap current track index
            const normPath = p => (p || '').trim().toLowerCase().replace(/\\/g, '/');
            if (currentPathBefore) {
                const targetNorm = normPath(currentPathBefore);
                const remappedIdx = this.songs.findIndex(s => 
                    (s.filePath && normPath(s.filePath) === targetNorm) ||
                    (s.fileUrl && (s.fileUrl === currentPathBefore || normPath(s.fileUrl) === targetNorm))
                );
                if (remappedIdx !== -1) {
                    this.currentTrackIndex = remappedIdx;
                } else {
                    this.currentTrackIndex = -1;
                }
            }

            // Remap active queue so it holds references to the new song objects/IDs
            if (this.queue && this.queue.length) {
                this.queue = this.queue.map(qSong => {
                    const qNorm = normPath(qSong.filePath);
                    const match = this.songs.find(s => 
                        (qNorm && normPath(s.filePath) === qNorm) ||
                        (s.fileUrl && qSong.fileUrl && s.fileUrl === qSong.fileUrl) ||
                        (s.title && qSong.title && s.title === qSong.title && s.artist === qSong.artist) ||
                        s.id === qSong.id
                    );
                    return match || qSong;
                });
                if (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex]) {
                    const curId = this.songs[this.currentTrackIndex].id;
                    const qi = this.queue.findIndex(s => s.id === curId);
                    if (qi !== -1) this.queueIndex = qi;
                }
            } else if (this.songs.length) {
                this.queue = this.songs.slice();
                this.queueIndex = Math.max(0, this.currentTrackIndex);
            }

            // Remap Up Next queue
            if (this.upNext && this.upNext.length) {
                this.upNext = this.upNext.map(uSong => {
                    const uNorm = normPath(uSong.filePath);
                    const match = this.songs.find(s => 
                        (uNorm && normPath(s.filePath) === uNorm) ||
                        (s.fileUrl && uSong.fileUrl && s.fileUrl === uSong.fileUrl) ||
                        (s.title && uSong.title && s.title === uSong.title && s.artist === uSong.artist)
                    );
                    return match || uSong;
                });
            }

            // Remap shuffleManager queues to new song objects/IDs without interrupting playback
            const matchSong = (oldSong, list) => {
                if (!oldSong) return null;
                const oNorm = normPath(oldSong.filePath);
                return list.find(s =>
                    (oNorm && normPath(s.filePath) === oNorm) ||
                    (s.fileUrl && oldSong.fileUrl && s.fileUrl === oldSong.fileUrl) ||
                    (s.title && oldSong.title && s.title === oldSong.title && s.artist === oldSong.artist) ||
                    s.id === oldSong.id
                ) || null;
            };
            const curSongAfter = (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex])
                ? this.songs[this.currentTrackIndex]
                : null;
            this.shuffleManager.enabled = !!this.isShuffle;
            if (this.shuffleManager.originalQueue.length) {
                this.shuffleManager.remapTracks(this.songs, matchSong);
                // Add any newly discovered songs to the queue after the current track
                this.shuffleManager.addTracks(this.songs);
            } else if (this.queue && this.queue.length) {
                this.shuffleManager.setQueue(this.queue, curSongAfter ? curSongAfter.id : null);
            }

            // Only restore last played if nothing is currently playing/loaded!
            if (!wasPlaying && (!this.audio.src || this.audio.src === '' || this.currentTrackIndex === -1)) {
                this.restoreLastPlayed();
            } else if (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex]) {
                const cur = this.songs[this.currentTrackIndex];
                this.updatePlayerBarUI(cur);
                this.loadLyricsForCurrentTrack();
                if (this.isFullscreen) this.updateFullscreenCoverAndMeta(cur);
            }

            this.render();
            this.hideWelcomeScreen();
            this.hideLoadingSkeleton();
            this.setRefreshLoading(false);
            this.probeMissingDurations();
        } finally {
            this._isHandlingNativeSongs = false;
        }
    }

    // Fill LENGTH for songs the scan couldn't read a duration for, by
    // probing each file's metadata through the streaming URL (browser mode
    // already probes on import; this covers native WebView2 songs).
    async probeMissingDurations() {
        const missing = this.songs.filter(s => !s.duration && s.fileUrl);
        if (!missing.length) return;
        const updated = [];
        for (const song of missing) {
            try {
                const dur = await new Promise((resolve) => {
                    const probe = new Audio();
                    let settled = false;
                    let timer = null;
                    const cleanup = () => {
                        if (timer !== null) {
                            clearTimeout(timer);
                            timer = null;
                        }
                        probe.removeEventListener('loadedmetadata', onLoaded);
                        probe.removeEventListener('error', onError);
                        probe.src = '';
                    };
                    const finish = (value) => {
                        if (settled) return;
                        settled = true;
                        cleanup();
                        resolve(value);
                    };
                    const onLoaded = () => finish(probe.duration || 0);
                    const onError = () => finish(0);

                    probe.preload = 'metadata';
                    probe.addEventListener('loadedmetadata', onLoaded);
                    probe.addEventListener('error', onError);
                    timer = setTimeout(() => finish(0), 3000);
                    probe.src = song.fileUrl;
                });
                if (dur > 0) {
                    song.duration = dur;
                    updated.push(song);
                }
            } catch { }
        }
        if (updated.length) {
            this.saveSongsToDBBatch(updated.map(s => s));
            if (!this.isPlaying) this.render();
        }
    }

    /* ======================= Skeleton loading ======================= */

    hideLoadingSkeleton() {
        if (this._skeletonTimer) {
            clearTimeout(this._skeletonTimer);
            this._skeletonTimer = null;
        }
        const overlay = document.getElementById('loading-overlay');
        if (!overlay) return;
        overlay.classList.add('fade-out');
        setTimeout(() => {
            if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        }, 450);
    }

    /* ======================= Last played restore ======================= */

    resolveHistorySong(h) {
        if (!h) return null;
        let song = this.songs.find(s => s.id === h.id);
        if (!song && h.path) song = this.songs.find(s => s.filePath === h.path);
        return song || null;
    }

    getCurrentTrack() {
        return (this.currentTrackIndex >= 0 && this.songs && this.songs[this.currentTrackIndex])
            ? this.songs[this.currentTrackIndex]
            : null;
    }

    isSameTrackSrc(currentSrc, fileUrl, filePath) {
        return window.MelosikUtils.isSameTrackSrc(currentSrc, fileUrl, filePath);
    }

    restoreLastPlayed() {
        if (!this.history.length || !this.songs.length) return;
        const song = this.resolveHistorySong(this.history[0]);
        if (!song) return;
        
        const targetIdx = this.songs.findIndex(s => s.id === song.id || (s.filePath && s.filePath === song.filePath));
        if (targetIdx === -1) return;

        this.currentTrackIndex = targetIdx;
        const list = (this._viewList && this._viewList.length) ? this._viewList : this.songs;
        this.queue = list.slice();
        const qIdx = this.queue.findIndex(s => s.id === song.id || (s.filePath && s.filePath === song.filePath));
        this.queueIndex = (qIdx !== -1) ? qIdx : targetIdx;
        const targetSong = this.songs[targetIdx];
        this.shuffleManager.enabled = !!this.isShuffle;
        this.shuffleManager.setQueue(this.queue, targetSong.id);
        this.updatePlayerBarUI(targetSong);
        this.loadLyricsForCurrentTrack();
        this.updateFullscreenCoverAndMeta(targetSong);

        // Seed playback history with past session history (excluding current index 0)
        // so that pressing Previous goes back through the History list sequentially from startup
        if (this.history && this.history.length > 1) {
            const olderHistory = this.history.slice(1).reverse();
            this._playHistory = olderHistory
                .map(h => this.resolveHistorySong(h))
                .filter(Boolean)
                .map(s => s.id);
        } else {
            this._playHistory = [];
        }
        this._playForwardHistory = [];

        // Do not interrupt audio if it is already playing
        if (this.isPlaying) return;

        const resume = this.getResumeData();
        const dur = targetSong.duration || 0;
        const isValidResume = resume &&
            (resume.id === targetSong.id || (resume.path && resume.path === targetSong.filePath)) &&
            resume.pos >= 5 &&
            (!dur || resume.pos < dur - 20);

        if (isValidResume) {
            this._pendingResumePos = resume.pos;
            this.el.currentTime.textContent = this.formatTime(resume.pos);
            if (dur > 0) {
                this.el.durationTime.textContent = this.formatTime(dur);
                const pct = (resume.pos / dur) * 100;
                this.el.progressFill.style.width = `${pct}%`;
                this.el.progressHandle.style.left = `${pct}%`;
            }
            this.updateSyncedLyricsHighlight(resume.pos);
        } else {
            this._pendingResumePos = null;
            try { localStorage.removeItem('melosik_resume'); } catch { }
            this.el.currentTime.textContent = '00:00';
            if (dur > 0) {
                this.el.durationTime.textContent = this.formatTime(dur);
                this.el.progressFill.style.width = '0%';
                this.el.progressHandle.style.left = '0%';
            }
        }

        if (targetSong.fileUrl) {
            const currentSrc = this.audio ? this.audio.src : '';
            const isAlreadyLoaded = this.isSameTrackSrc(currentSrc, targetSong.fileUrl, targetSong.filePath);

            if (!isAlreadyLoaded) {
                this.audio.src = targetSong.fileUrl;
                this.audio.muted = false;
                this.applyVolume(this.volume);

                if (isValidResume) {
                    if (this.audio.readyState >= 1 && this.audio.duration && this._pendingResumePos < this.audio.duration - 15) {
                        this.audio.currentTime = this._pendingResumePos;
                        this._pendingResumePos = null;
                    } else {
                        this.audio.addEventListener('loadedmetadata', () => this.applyPendingResume(), { once: true });
                    }
                }
            }
        }
    }

    saveResumePosition() {
        if (this.currentTrackIndex === -1 || !this.songs[this.currentTrackIndex]) return;
        const song = this.songs[this.currentTrackIndex];
        const pos = this.audio ? (this.audio.currentTime || 0) : 0;
        const dur = this.audio ? (this.audio.duration || 0) : 0;
        if (!song.fileUrl) return;

        // If the song is near the beginning (< 5s) or near the end (> dur - 20s), clear resume so it starts from 00:00
        if (pos < 5 || (dur > 0 && pos >= dur - 20)) {
            try { localStorage.removeItem('melosik_resume'); } catch { }
            return;
        }

        const data = {
            id: song.id,
            path: song.filePath || '',
            pos,
            dur,
            t: Date.now()
        };
        try { localStorage.setItem('melosik_resume', JSON.stringify(data)); } catch { }
    }

    getResumeData() {
        try { return JSON.parse(localStorage.getItem('melosik_resume')) || null; } catch { return null; }
    }

    applyPendingResume() {
        if (this._pendingResumePos === null || this._pendingResumePos === undefined) return;
        if (this.isPlaying && this.audio && this.audio.currentTime > 2) {
            this._pendingResumePos = null;
            return;
        }
        const dur = this.audio ? (this.audio.duration || 0) : 0;
        if (dur && this._pendingResumePos >= 5 && this._pendingResumePos < dur - 20) {
            this.audio.currentTime = this._pendingResumePos;
        }
        this._pendingResumePos = null;
    }

    /* ======================= Persisted state ======================= */

    initPersistedState() {
        // Volume (from settings modal or bar popup, up to 2.0 = 200%)
        const vol = parseFloat(localStorage.getItem('melosik_volume'));
        if (!isNaN(vol) && vol >= 0 && vol <= 2.0) {
            this.volume = vol;
            if (this.audio) this.audio.muted = (vol === 0);
        }
        this.applyVolume(this.volume);
        // Lyrics panel
        if (localStorage.getItem('melosik_show_lyrics') === '0') {
            this.setLyricsSidebarVisible(false, true);
        } else {
            this.setLyricsSidebarVisible(true, true);
        }
        // History
        try {
            this.history = JSON.parse(localStorage.getItem('melosik_history_v1')) || [];
        } catch { this.history = []; }
        // UI Theme, Accent Color (Fixed or Auto Cover), Lyrics Size, Row Density & Playback Speed
        const savedTheme = localStorage.getItem('melosik_ui_theme') || 'glass';
        this.applyUITheme(savedTheme, false);
        const savedAccentMode = localStorage.getItem('melosik_accent_mode') || 'fixed';
        this.accentMode = savedAccentMode === 'auto' ? 'auto' : 'fixed';
        const savedAccent = localStorage.getItem('melosik_accent_color') || '#9ca3af';
        this.applyAccentColor(savedAccent, false);
        if (this.accentMode === 'auto') this.applyAccentMode('auto');
        this.applyLyricsFontSize(localStorage.getItem('melosik_lyrics_size') || 'md', false);
        this.applyLyricsStyle(localStorage.getItem('melosik_lyrics_style') || 'box', false);
        this.applyRowDensity(localStorage.getItem('melosik_row_density') || 'comfortable', false);
        this.applyRowLayout(localStorage.getItem('melosik_row_layout') || 'separate');
        this.applyFullscreenLinesCount(parseInt(localStorage.getItem('melosik_fs_lines') || '5', 10), false);
        const savedSpeed = parseFloat(localStorage.getItem('melosik_playback_speed'));
        this.applyPlaybackSpeed(!isNaN(savedSpeed) && savedSpeed >= 0.5 && savedSpeed <= 2 ? savedSpeed : 1, false);
    }

    /* ======================= File handling (browser mode) ======================= */

    async handleFilesSelected(files) {
        const arr = Array.from(files).filter(f =>
            f.type.startsWith('audio/') || /\.(mp3|wav|flac|m4a|ogg)$/i.test(f.name)
        );
        if (!arr.length) return;

        let added = 0;
        const addedSongs = [];
        for (const file of arr) {
            const url = URL.createObjectURL(file);
            const songData = {
                title: file.name.replace(/\.[^/.]+$/, ''),
                artist: 'Unknown Artist',
                album: 'Unknown Album',
                year: '',
                duration: 0,
                fileUrl: url,
                coverArt: null,
                isFav: false,
                genre: '',
                dateAdded: new Date().getTime(),
                createdAt: file.lastModified || Date.now()
            };

            // Parse ID3 tags if jsmediatags is available
            if (window.jsmediatags) {
                try {
                    const tags = await new Promise((resolve, reject) => {
                        window.jsmediatags.read(file, { onSuccess: resolve, onError: reject });
                    });
                    const t = tags.tags || {};
                    if (t.title) songData.title = t.title;
                    if (t.artist) songData.artist = Array.isArray(t.artist) ? t.artist[0] : t.artist;
                    if (t.album) songData.album = t.album;
                    if (t.year) songData.year = String(t.year);
                    if (t.genre) songData.genre = Array.isArray(t.genre) ? t.genre[0] : t.genre;
                    if (t.picture && t.picture.data) {
                        const mime = t.picture.format || 'image/jpeg';
                        const bytes = t.picture.data;
                        let binary = '';
                        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
                        songData.coverArt = `data:${mime};base64,${btoa(binary)}`;
                    }
                } catch { /* tags unreadable, fall back to filename */ }
            }

            // Probe duration
            try {
                await new Promise((resolve) => {
                    const probe = new Audio(url);
                    probe.addEventListener('loadedmetadata', () => {
                        songData.duration = probe.duration || 0;
                        resolve();
                    });
                    probe.addEventListener('error', resolve);
                    setTimeout(resolve, 4000);
                });
            } catch { }

            const id = await this.saveSongToDB(songData);
            songData.id = id;
            this.songs.push(songData);
            addedSongs.push(songData);
            added++;
        }

        if (addedSongs.length) {
            if (this.queue) this.queue.push(...addedSongs);
            this.shuffleManager.addTracks(addedSongs);
        }

        this.render();
        this.setRefreshLoading(false);
        if (added) this.showToast(`${added} song${added > 1 ? 's' : ''} added`, 'fa-circle-check');
    }

    /* ======================= Playback ======================= */

    playTrack(index, transitionDirection = null) {
        if (index < 0 || index >= this.songs.length) return;
        this.queue = (this._viewList && this._viewList.length ? this._viewList : this.songs).slice();
        const targetSong = this.songs[index];
        const qi = this.queue.findIndex(s => s.id === targetSong.id);
        this.queueIndex = qi !== -1 ? qi : 0;
        this._playForwardHistory = [];
        this.shuffleManager.enabled = !!this.isShuffle;
        this.shuffleManager.setQueue(this.queue, targetSong.id);
        this._playSong(targetSong, transitionDirection);
    }

    playQueue(list, index, transitionDirection = null) {
        if (!list || !list.length) return;
        this.queue = list.slice();
        this.queueIndex = ((index % this.queue.length) + this.queue.length) % this.queue.length;
        this._playHistory = [];
        this._playForwardHistory = [];
        const targetSong = this.queue[this.queueIndex];
        this.shuffleManager.enabled = !!this.isShuffle;
        this.shuffleManager.setQueue(this.queue, targetSong ? targetSong.id : null);
        this._playSong(targetSong, transitionDirection);
    }

    playIndex(i) {
        const list = this._viewList && this._viewList.length ? this._viewList : this.songs;
        const song = list[i];
        if (!song) return;
        this.playQueue(list, i);
    }

    _playSong(song, transitionDirection = null) {
        if (!song) return;
        let idx = this.songs.findIndex(s => s.id === song.id);
        if (idx === -1) {
            const normPath = p => (p || '').trim().toLowerCase().replace(/\\/g, '/');
            const targetNorm = normPath(song.filePath);
            idx = this.songs.findIndex(s => 
                (targetNorm && normPath(s.filePath) === targetNorm) ||
                (s.fileUrl && song.fileUrl && s.fileUrl === song.fileUrl) ||
                (s.title && song.title && s.title === song.title && s.artist === song.artist)
            );
            if (idx !== -1) {
                song.id = this.songs[idx].id;
            }
        }
        if (idx === -1) {
            console.warn("Song could not be resolved in library:", song);
            return;
        }

        if (this.isLyricsEditMode) {
            this.exitLyricsEditMode();
        }

        // Track the real playback order so "Previous" (in shuffle mode) returns
        // to the actual previous song instead of a random one
        const fromHistory = this._playingFromHistory;
        this._playingFromHistory = false;
        const prevSong = this.currentTrackIndex !== -1 ? this.songs[this.currentTrackIndex] : null;
        if (!fromHistory && prevSong && prevSong.id !== song.id) {
            this._playHistory.push(prevSong.id);
            if (this._playHistory.length > 500) this._playHistory.shift();
        }

        this.currentTrackIndex = idx;
        if (this._initialSongId && song.id !== this._initialSongId) {
            this._isInitialTrack = false;
        }
        if (this.queue && this.queue.length) {
            const qIdx = this.queue.findIndex(s => s.id === song.id);
            if (qIdx !== -1) {
                this.queueIndex = qIdx;
            }
        }
        this._trackPlayStartTime = Date.now();
        this._pendingResumePos = null;

        if (transitionDirection && this.el.fsBottomLeftStack) {
            this.el.fsBottomLeftStack.classList.remove('anim-next', 'anim-prev');
            void this.el.fsBottomLeftStack.offsetWidth;
            this.el.fsBottomLeftStack.classList.add(transitionDirection === 'next' ? 'anim-next' : 'anim-prev');
            setTimeout(() => {
                if (this.el.fsBottomLeftStack) this.el.fsBottomLeftStack.classList.remove('anim-next', 'anim-prev');
            }, 450);
        }

        this.audio.pause();
        this.audio.src = song.fileUrl;
        this.audio.muted = false;
        this.audio.playbackRate = this.playbackSpeed || 1;
        this.applyVolume(this.volume);

        const playPromise = this.audio.play();
        if (playPromise !== undefined) {
            playPromise.then(() => {
                this.isPlaying = true;
                this._audioErrorCount = 0;
                this.syncPlayIcons(true);
            }).catch(err => {
                if (err && err.name === 'AbortError') {
                    // Normal when rapidly changing songs
                    return;
                }
                console.warn("Direct Audio Play Error:", err);
                this.isPlaying = false;
                this.syncPlayIcons(false);
            });
        }

        this.updatePlayerBarUI(song);
        this.loadLyricsForCurrentTrack();
        this.recordHistory(song);
        if (this.isFullscreen) this.updateFullscreenCoverAndMeta(song);
        // Lightweight UI refresh instead of a full library render() so the
        // audio can start immediately (render() rebuilds every row + artwork)
        this.el.totalSongsCount.textContent = this.songs.length;
        this.updateQueueBadge();
        this.refreshPlayingRows();
        if (this.el.queuePanel && this.el.queuePanel.style.display !== 'none') this.renderQueue();
    }

    togglePlayPause() {
        if (this.currentTrackIndex === -1 && this.songs.length) {
            this.playQueue(this.songs, 0);
            return;
        }

        if ((!this.queue || !this.queue.length) && this.songs.length) {
            const list = (this._viewList && this._viewList.length) ? this._viewList : this.songs;
            this.queue = list.slice();
            this.queueIndex = Math.max(0, this.currentTrackIndex);
        }

        if (this.isPlaying) {
            this.audio.pause();
            this.isPlaying = false;
            this.syncPlayIcons(false);
        } else {
            this.audio.muted = false;
            this.applyVolume(this.volume);

            if (this._pendingResumePos !== null && this._pendingResumePos !== undefined) {
                const dur = this.audio.duration || 0;
                if (dur && this._pendingResumePos < dur - 15) {
                    this.audio.currentTime = this._pendingResumePos;
                }
                this._pendingResumePos = null;
            }

            const playPromise = this.audio.play();
            if (playPromise !== undefined) {
                playPromise.then(() => {
                    this.isPlaying = true;
                    this._audioErrorCount = 0;
                    this.syncPlayIcons(true);
                }).catch(err => {
                    if (err && err.name === 'AbortError') return;
                    console.warn("Play error:", err);
                });
            }
        }
    }

    handleAudioError(e) {
        console.warn("Audio playback error:", e);
        this.isPlaying = false;
        this.syncPlayIcons(false);
        const current = (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex]) ? this.songs[this.currentTrackIndex] : null;
        const name = current ? current.title : 'Selected audio file';
        this.showToast(`Cannot play: ${name}`, 'fa-circle-exclamation');

        this._audioErrorCount = (this._audioErrorCount || 0) + 1;
        if (this._audioErrorCount < 3 && this.songs && this.songs.length > 1) {
            setTimeout(() => {
                if (!this.isPlaying) this.playNextTrack();
            }, 1200);
        } else {
            this._audioErrorCount = 0;
        }
    }

    syncPlayIcons(playing) {
        const playIcon = playing
            ? '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4.5" width="4.2" height="15" rx="1.4"/><rect x="13.8" y="4.5" width="4.2" height="15" rx="1.4"/></svg>'
            : '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.02-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>';
        const fsPlayIcon = playing ? '<i class="fa-solid fa-pause"></i>' : '<i class="fa-solid fa-play"></i>';
        if (this.el.btnPlayPause) this.el.btnPlayPause.innerHTML = playIcon;
        if (this.el.fsBtnPlayPause) this.el.fsBtnPlayPause.innerHTML = fsPlayIcon;
        if (this.el.fsHoverBtnPlayPause) this.el.fsHoverBtnPlayPause.innerHTML = fsPlayIcon;
        this.refreshPlayingRows();
    }

    // Toggles the 'playing' highlight/equalizer on row views without
    // rebuilding the whole list (render() is slow with embedded artwork)
    refreshPlayingRows() {
        if (!this.el.songsRowsList) return;
        const rows = this.el.songsRowsList.querySelectorAll('.song-card-row');
        if (!rows.length) return;
        const currentId = this.currentTrackIndex !== -1 ? (this.songs[this.currentTrackIndex]?.id ?? null) : null;
        rows.forEach(row => {
            const idx = parseInt(row.dataset.index, 10);
            const song = this._viewList && this._viewList[idx];
            const isCurrent = !!song && song.id === currentId;
            row.classList.toggle('playing', isCurrent);
            row.querySelectorAll('.highlight-text').forEach(el => el.classList.toggle('highlight-text', isCurrent));
            this.updateRowMarquee(row);
        });
    }

    updateRowMarquee(row, forceEnable = null) {
        if (!row) return;
        const wrapEl = row.querySelector('.row-title-wrapper');
        if (!wrapEl) return;

        const isPlaying = row.classList.contains('playing') && this.isPlaying;
        const shouldScroll = forceEnable !== null ? forceEnable : (isPlaying || row.matches(':hover'));

        let track = wrapEl.querySelector('.row-marquee-track');
        let titleEl = wrapEl.querySelector('.row-title-text');

        if (shouldScroll) {
            const textWidth = titleEl ? titleEl.scrollWidth : 0;
            const containerWidth = wrapEl.clientWidth;

            if (textWidth > containerWidth + 4 || track) {
                if (!track) {
                    const text = titleEl ? titleEl.textContent : '';
                    const isHighlight = titleEl ? titleEl.classList.contains('highlight-text') : false;
                    wrapEl.innerHTML = `
                        <div class="row-marquee-track">
                            <span class="row-title-text ${isHighlight ? 'highlight-text' : ''}">${this.escapeHtml(text)}</span>
                            <span class="row-title-text row-title-dup ${isHighlight ? 'highlight-text' : ''}">${this.escapeHtml(text)}</span>
                        </div>
                    `;
                    track = wrapEl.querySelector('.row-marquee-track');
                }
                const firstSpan = track ? track.children[0] : null;
                const spanWidth = firstSpan ? firstSpan.offsetWidth : 200;
                const duration = Math.max(6, (spanWidth + 36) / 28);
                if (track) track.style.setProperty('--marquee-speed', `${duration}s`);
                wrapEl.classList.add('is-marquee-active');
                return;
            }
        }

        if (!isPlaying && !row.matches(':hover')) {
            if (track) {
                const originalText = titleEl ? titleEl.textContent : '';
                const isHighlight = titleEl ? titleEl.classList.contains('highlight-text') : false;
                wrapEl.innerHTML = `<span class="row-title-text ${isHighlight ? 'highlight-text' : ''}">${this.escapeHtml(originalText)}</span>`;
            }
            wrapEl.classList.remove('is-marquee-active');
        }
    }

    playNextTrack() {
        // Priority 1: Manual upNext queue — does NOT consume or disturb shuffleManager position
        if (this.upNext.length) {
            const song = this.upNext.shift();
            this._playForwardHistory = [];
            this._playSong(song, 'next');
            return;
        }

        // Priority 2: Forward history (if user navigated back via Previous)
        if (this._playForwardHistory && this._playForwardHistory.length) {
            const nextId = this._playForwardHistory.pop();
            if (this.queue && this.queue.length) {
                const qi = this.queue.findIndex(s => s.id === nextId);
                if (qi !== -1) {
                    this.queueIndex = qi;
                    this.shuffleManager.setCurrentTrack(nextId);
                    this._playSong(this.queue[this.queueIndex], 'next');
                    return;
                }
            }
            const si = this.songs.findIndex(s => s.id === nextId);
            if (si !== -1) {
                this.shuffleManager.setCurrentTrack(nextId);
                this._playSong(this.songs[si], 'next');
                return;
            }
        }

        // Ensure a valid queue exists in shuffleManager
        if ((!this.queue || !this.queue.length) && this.songs.length) {
            const list = (this._viewList && this._viewList.length) ? this._viewList : this.songs;
            this.queue = list.slice();
            this.queueIndex = Math.max(0, this.currentTrackIndex);
        }
        if (!this.shuffleManager.originalQueue.length && this.queue && this.queue.length) {
            const curSong = (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex]) ? this.songs[this.currentTrackIndex] : null;
            this.shuffleManager.enabled = !!this.isShuffle;
            this.shuffleManager.setQueue(this.queue, curSong ? curSong.id : null);
        }

        const nextSong = this.shuffleManager.next();
        if (nextSong) {
            if (this.queue && this.queue.length) {
                const qi = this.queue.findIndex(s => s.id === nextSong.id);
                if (qi !== -1) this.queueIndex = qi;
            }
            this._playSong(nextSong, 'next');
        } else if (this.songs.length) {
            const nextIdx = (Math.max(0, this.currentTrackIndex) + 1) % this.songs.length;
            this.playTrack(nextIdx, 'next');
        }
    }

    playPreviousTrack() {
        const curSong = (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex]) ? this.songs[this.currentTrackIndex] : null;

        if (this._playHistory.length) {
            const prevId = this._playHistory.pop();
            if (curSong) {
                this._playForwardHistory.push(curSong.id);
            }
            if (this.queue && this.queue.length) {
                const qi = this.queue.findIndex(s => s.id === prevId);
                if (qi !== -1) {
                    this._playingFromHistory = true;
                    this.queueIndex = qi;
                    this.shuffleManager.setCurrentTrack(prevId);
                    this._playSong(this.queue[this.queueIndex], 'prev');
                    return;
                }
            }
            const si = this.songs.findIndex(s => s.id === prevId);
            if (si !== -1) {
                this._playingFromHistory = true;
                this.shuffleManager.setCurrentTrack(prevId);
                this._playSong(this.songs[si], 'prev');
                return;
            }
            // Song no longer exists -> fall through to the default behavior
        }

        // Fallback: check persistent History list directly (e.g. at startup)
        if (this.history && this.history.length > 1 && curSong) {
            const curHistIdx = this.history.findIndex(h => h.id === curSong.id || (h.path && h.path === curSong.filePath));
            if (curHistIdx !== -1 && curHistIdx + 1 < this.history.length) {
                const prevHistSong = this.resolveHistorySong(this.history[curHistIdx + 1]);
                if (prevHistSong && prevHistSong.id !== curSong.id) {
                    if (curSong) this._playForwardHistory.push(curSong.id);
                    this._playingFromHistory = true;
                    this.shuffleManager.setCurrentTrack(prevHistSong.id);
                    const qIdx = this.queue ? this.queue.findIndex(s => s.id === prevHistSong.id) : -1;
                    if (qIdx !== -1) {
                        this.queueIndex = qIdx;
                        this._playSong(this.queue[this.queueIndex], 'prev');
                    } else {
                        const sIdx = this.songs.findIndex(s => s.id === prevHistSong.id);
                        if (sIdx !== -1) {
                            this._playSong(this.songs[sIdx], 'prev');
                        }
                    }
                    return;
                }
            }
        }

        if ((!this.queue || !this.queue.length) && this.songs.length) {
            const list = (this._viewList && this._viewList.length) ? this._viewList : this.songs;
            this.queue = list.slice();
            this.queueIndex = Math.max(0, this.currentTrackIndex);
        }
        if (!this.shuffleManager.originalQueue.length && this.queue && this.queue.length) {
            this.shuffleManager.enabled = !!this.isShuffle;
            this.shuffleManager.setQueue(this.queue, curSong ? curSong.id : null);
        }

        const prevSong = this.shuffleManager.previous();
        if (prevSong) {
            if (curSong) this._playForwardHistory.push(curSong.id);
            if (this.queue && this.queue.length) {
                const qi = this.queue.findIndex(s => s.id === prevSong.id);
                if (qi !== -1) this.queueIndex = qi;
            }
            this._playSong(prevSong, 'prev');
        } else if (this.songs.length) {
            if (curSong) this._playForwardHistory.push(curSong.id);
            let prevIndex = (this.currentTrackIndex - 1 + this.songs.length) % this.songs.length;
            this.playTrack(prevIndex, 'prev');
        }
    }

    handlePreviousAction() {
        const now = Date.now();
        // If clicked again within 1.5 seconds (double tap), always go to previous track
        const isDoubleTap = (this._lastPrevClickTime && (now - this._lastPrevClickTime < 1500));
        this._lastPrevClickTime = now;

        // How long the user has actually been actively playing this track in the current session
        const timePlayedInSession = this._trackPlayStartTime ? (now - this._trackPlayStartTime) / 1000 : 0;

        // On first run / startup (user hasn't listened for > 3s in this session),
        // or on double tap, or within the first 3s of playback:
        // Move to the previous song according to the History list!
        const isStartupOrFresh = !this._trackPlayStartTime || timePlayedInSession <= 3 || !this.isPlaying;

        if (!isDoubleTap && !isStartupOrFresh && this.audio && this.audio.currentTime > 3) {
            this.audio.currentTime = 0;
        } else {
            this.playPreviousTrack();
        }
    }

    getNextTrackPreview() {
        const cur = this.currentTrackIndex !== -1 ? this.songs[this.currentTrackIndex] : null;

        // Repeat One replays the same song -> the "next" song IS the current one
        if (this.repeatMode === 2) return cur;

        // Manually queued tracks always play first
        if (this.upNext.length) return this.upNext[0];

        // The next track is always the first item of the "Coming Up" list,
        // so the card and the queue panel can never disagree
        return this.computeAutoNext(1)[0] || null;
    }

    initProgressDrag(container, fillEl, handleEl) {
        if (!container) return;
        let dragging = false;

        const visualFromEvent = (e) => {
            const rect = container.getBoundingClientRect();
            if (rect.width <= 0) return 0;
            const clientX = e.clientX !== undefined ? e.clientX : (e.touches && e.touches[0] ? e.touches[0].clientX : 0);
            const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
            if (fillEl) fillEl.style.width = `${pct * 100}%`;
            if (handleEl) handleEl.style.left = `${pct * 100}%`;
            if (this.audio && isFinite(this.audio.duration) && this.audio.duration > 0) {
                const t = this.formatTime(pct * this.audio.duration);
                if (this.el.currentTime) this.el.currentTime.textContent = t;
                if (this.isFullscreen && this.el.fsHoverCurrentTime) this.el.fsHoverCurrentTime.textContent = t;
            }
            return pct;
        };

        const onPointerDown = (e) => {
            e.preventDefault();
            dragging = true;
            this._isSeekDragging = true;
            if (container.setPointerCapture && e.pointerId !== undefined) {
                try { container.setPointerCapture(e.pointerId); } catch { }
            }
            visualFromEvent(e);
        };

        const onPointerMove = (e) => {
            if (dragging) {
                e.preventDefault();
                visualFromEvent(e);
            }
        };

        const onPointerUp = (e) => {
            if (dragging) {
                dragging = false;
                const pct = visualFromEvent(e);
                if (this.audio && isFinite(this.audio.duration) && this.audio.duration > 0) {
                    this.audio.currentTime = pct * this.audio.duration;
                }
                this._isSeekDragging = false;
                if (container.releasePointerCapture && e.pointerId !== undefined) {
                    try { container.releasePointerCapture(e.pointerId); } catch { }
                }
            }
        };

        container.addEventListener('pointerdown', onPointerDown);
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', onPointerUp);
        window.addEventListener('pointercancel', onPointerUp);
    }

    seekByWheel(deltaY) {
        if (!this.audio.duration) return;
        const step = deltaY > 0 ? -5 : 5;
        this.audio.currentTime = Math.max(0, Math.min(this.audio.duration, this.audio.currentTime + step));
    }

    onTimeUpdate() {
        if (this._isSeekDragging) return;
        const cur = this.audio.currentTime || 0;
        const dur = this.audio.duration || 0;

        this.el.currentTime.textContent = this.formatTime(cur);
        this.el.durationTime.textContent = this.formatTime(dur);

        const pct = dur ? (cur / dur) * 100 : 0;
        this.el.progressFill.style.width = `${pct}%`;
        this.el.progressHandle.style.left = `${pct}%`;

        if (this.isFullscreen) {
            if (this.el.fsHoverCurrentTime) this.el.fsHoverCurrentTime.textContent = this.formatTime(cur);
            if (this.el.fsHoverDurationTime) this.el.fsHoverDurationTime.textContent = this.formatTime(dur);
            if (this.el.fsHoverProgressFill) this.el.fsHoverProgressFill.style.width = `${pct}%`;
            this.updateFullscreenNextTrackCard();
        }

        // Persist playback position (throttled) so the song resumes where it left off on restart
        const now = Date.now();
        if (now - this._lastResumeSave > 5000) {
            this._lastResumeSave = now;
            this.saveResumePosition();
        }

        this.updateSyncedLyricsHighlight(cur);
    }

    onTrackEnded() {
        try { localStorage.removeItem('melosik_resume'); } catch { }
        if (this.repeatMode === 2) {
            this.audio.currentTime = 0;
            this.audio.play();
            return;
        }
        if (this.sleepAtEndOfSong) {
            this.sleepAtEndOfSong = false;
            this.audio.pause();
            this.isPlaying = false;
            this.syncPlayIcons(false);
            this.clearSleepTimer();
            this.showToast('Sleep timer ended', 'fa-moon');
            return;
        }
        this.playNextTrack();
    }

    formatTime(sec) {
        return window.MelosikUtils.formatTime(sec);
    }

    formatTimeAgo(t) {
        const diff = Math.max(0, (Date.now() - t) / 1000);
        if (diff < 60) return 'just now';
        if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
        if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
        if (diff < 2592000) return `${Math.floor(diff / 86400)}d ago`;
        return new Date(t).toLocaleDateString();
    }

    seekLyricsByOffset(offset) {
        if (this.currentLyrics && this.currentLyrics.length) {
            const cur = this.audio.currentTime || 0;
            const idx = this.getActiveLyricsIndex(cur);
            let target = idx + offset;
            while (target >= 0 && target < this.currentLyrics.length) {
                const line = this.currentLyrics[target];
                if (line && line.time !== null) {
                    this.audio.currentTime = line.time;
                    return;
                }
                target += offset;
            }
        }
    }

    /* ======================= Volume & Boost (Web Audio API) ======================= */

    initAudioContext() {
        if (this.audioCtx) {
            if (this.audioCtx.state === 'suspended') {
                this.audioCtx.resume().catch(() => {});
            }
            return;
        }

        try {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (!AudioContextClass || !this.audio) return;

            this.audioCtx = new AudioContextClass();
            this.audioSource = this.audioCtx.createMediaElementSource(this.audio);
            this.gainNode = this.audioCtx.createGain();

            // Dynamics compressor acts as a soft limiter to protect against harsh distortion at > 100% boost
            this.limiterNode = this.audioCtx.createDynamicsCompressor();
            this.limiterNode.threshold.setValueAtTime(-1.5, this.audioCtx.currentTime);
            this.limiterNode.knee.setValueAtTime(12, this.audioCtx.currentTime);
            this.limiterNode.ratio.setValueAtTime(16, this.audioCtx.currentTime);
            this.limiterNode.attack.setValueAtTime(0.003, this.audioCtx.currentTime);
            this.limiterNode.release.setValueAtTime(0.25, this.audioCtx.currentTime);

            this.audioSource.connect(this.gainNode);
            this.gainNode.connect(this.limiterNode);
            this.limiterNode.connect(this.audioCtx.destination);

            this.applyVolume(this.volume);
        } catch (e) {
            console.warn("AudioContext init note:", e);
        }
    }

    applyVolume(val) {
        const v = Math.max(0, Math.min(2.0, typeof val === 'number' && !isNaN(val) ? val : 0.8));
        this.volume = v;
        try { localStorage.setItem('melosik_volume', String(this.volume)); } catch { }

        if (!this.audioCtx) {
            this.initAudioContext();
        }

        if (this.gainNode) {
            if (this.audioCtx && this.audioCtx.state === 'suspended') {
                this.audioCtx.resume().catch(() => {});
            }
            // HTMLMediaElement stays at 1.0 (or 0 if muted) to supply full dynamic range to GainNode
            if (this.audio) this.audio.volume = this.audio.muted ? 0 : 1.0;
            const targetGain = this.audio.muted ? 0 : this.volume;
            try {
                this.gainNode.gain.cancelScheduledValues(this.audioCtx.currentTime || 0);
                this.gainNode.gain.setValueAtTime(targetGain, this.audioCtx.currentTime || 0);
            } catch {
                this.gainNode.gain.value = targetGain;
            }
        } else {
            // Native fallback before WebAudio context is initialized
            if (this.audio) this.audio.volume = this.audio.muted ? 0 : Math.max(0, Math.min(1.0, this.volume));
        }

        this.syncVolumeUI();
    }

    syncVolumeUI() {
        const pct = Math.round(this.volume * 100);
        const isBoost = pct > 100;
        const isMuted = !!(this.audio && this.audio.muted);

        if (this.el.settingsVolume) {
            this.el.settingsVolume.value = this.volume;
            this.el.settingsVolume.classList.toggle('is-boosted', isBoost);
        }
        if (this.el.settingsVolumeValue) {
            this.el.settingsVolumeValue.textContent = isBoost ? `${pct}% (Boost 🔥)` : `${pct}%`;
            this.el.settingsVolumeValue.classList.toggle('text-boost', isBoost);
        }

        if (this.el.barVolumeSlider) {
            this.el.barVolumeSlider.value = this.volume;
            this.el.barVolumeSlider.classList.toggle('is-boosted', isBoost);
        }
        if (this.el.barVolumeValue) {
            this.el.barVolumeValue.textContent = isMuted ? 'Muted' : (isBoost ? `${pct}% 🔥` : `${pct}%`);
            this.el.barVolumeValue.classList.toggle('text-boost', isBoost && !isMuted);
        }

        if (this.el.volumeBoostBadge) {
            if (isBoost && !isMuted) {
                this.el.volumeBoostBadge.textContent = `${pct}%`;
                this.el.volumeBoostBadge.style.display = 'block';
            } else {
                this.el.volumeBoostBadge.style.display = 'none';
            }
        }

        if (this.el.btnVolumeIcon) {
            if (isMuted || this.volume === 0) {
                this.el.btnVolumeIcon.className = 'fa-solid fa-volume-xmark';
            } else if (this.volume < 0.4) {
                this.el.btnVolumeIcon.className = 'fa-solid fa-volume-low';
            } else {
                this.el.btnVolumeIcon.className = 'fa-solid fa-volume-high';
            }
        }

        if (this.el.btnVolume) {
            this.el.btnVolume.classList.toggle('is-boosted', isBoost && !isMuted);
            this.el.btnVolume.classList.toggle('is-muted', isMuted);
        }
    }

    toggleVolumePopup() {
        if (!this.el.volumePopup) return;
        const isVisible = this.el.volumePopup.style.display !== 'none';
        if (this.el.sleepPopup) this.el.sleepPopup.style.display = 'none';
        this.el.volumePopup.style.display = isVisible ? 'none' : 'flex';
        this.syncVolumeUI();
    }

    toggleMute() {
        this.initAudioContext();
        if (this.audio) this.audio.muted = !this.audio.muted;
        this.applyVolume(this.volume);
        this.showToast(this.audio.muted ? 'Muted' : `Volume: ${Math.round(this.volume * 100)}%${this.volume > 1.0 ? ' 🔥' : ''}`, this.audio.muted ? 'fa-volume-xmark' : 'fa-volume-high');
    }

    setLyricsSidebarVisible(visible, instant = false) {
        const sb = this.el.lyricsSidebar;
        if (!sb) return;
        const isGlass = document.body.classList.contains('ui-apple-glass');
        if (instant) sb.classList.add('lyrics-no-anim');

        if (isGlass) {
            sb.style.display = 'flex';
            sb.classList.toggle('lyrics-collapsed', !visible);
        } else {
            sb.classList.toggle('lyrics-collapsed', !visible);
            sb.style.display = visible ? 'flex' : 'none';
        }

        if (instant) {
            void sb.offsetWidth;
            sb.classList.remove('lyrics-no-anim');
        }

        if (this.el.btnToggleLyrics) {
            this.el.btnToggleLyrics.classList.toggle('active', !!visible);
        }
        if (this.el.settingsShowLyrics) {
            this.el.settingsShowLyrics.checked = !!visible;
        }
        try { localStorage.setItem('melosik_show_lyrics', visible ? '1' : '0'); } catch { }
    }

    toggleLyricsSidebar() {
        const sb = this.el.lyricsSidebar;
        if (!sb) return;
        const isCurrentlyVisible = !sb.classList.contains('lyrics-collapsed') && sb.style.display !== 'none';
        this.setLyricsSidebarVisible(!isCurrentlyVisible, false);
    }

    toggleShuffle() {
        this.isShuffle = !this.isShuffle;
        this.updateShuffleUI();
        const curSong = (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex])
            ? this.songs[this.currentTrackIndex]
            : null;

        if (!this.shuffleManager.originalQueue.length && this.songs.length) {
            const base = (this.queue && this.queue.length) ? this.queue : this.songs;
            this.shuffleManager.setQueue(base, curSong ? curSong.id : null);
        }

        if (this.isShuffle) {
            this.shuffleManager.enable(curSong ? curSong.id : null);
            localStorage.setItem('melosik_shuffle', '1');
        } else {
            this.shuffleManager.disable(curSong ? curSong.id : null);
            if (this.queue && curSong) {
                const qi = this.queue.findIndex(s => s.id === curSong.id);
                if (qi !== -1) this.queueIndex = qi;
            }
            localStorage.setItem('melosik_shuffle', '0');
        }
        if (this.el.queuePanel && this.el.queuePanel.style.display !== 'none') this.renderQueue();
    }

    updateShuffleUI() {
        const label = this.isShuffle ? 'Shuffle Mode: On' : 'Shuffle Mode: Off';
        this.el.btnShuffle.classList.toggle('active', this.isShuffle);
        this.el.btnShuffle.title = label;
        if (this.el.btnFsShuffle) {
            this.el.btnFsShuffle.classList.toggle('active', this.isShuffle);
            this.el.btnFsShuffle.title = label;
        }
    }

    cycleRepeat() {
        this.repeatMode = (this.repeatMode + 1) % 3; // off -> all -> one
        this.updateRepeatUI();
    }

    updateRepeatUI() {
        const btn = this.el.btnRepeat;
        btn.classList.toggle('active', this.repeatMode !== 0);
        btn.title = this.repeatMode === 0 ? 'Repeat Off (R)' : this.repeatMode === 1 ? 'Repeat All (R)' : 'Repeat One (R)';
        let badge = btn.querySelector('.repeat-one-badge');
        if (this.repeatMode === 2) {
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'repeat-one-badge';
                btn.appendChild(badge);
            }
            badge.textContent = '1';
        } else if (badge) {
            badge.remove();
        }
    }

    /* ======================= Player bar UI ======================= */

    updatePlayerBarUI(track) {
        const titleBox = document.getElementById('player-title-box');
        const artistBox = document.getElementById('player-artist-box');
        if (this.el.playerAlbum) this.el.playerAlbum.textContent = track.album || '';

        this.applyTrackMarquee(titleBox, track.title || 'Select a song to play', 'player-title-text');
        this.applyTrackMarquee(artistBox, track.artist || 'Unknown Artist', 'player-artist-text');

        if (track.coverArt) {
            this.el.playerArt.src = track.coverArt;
            this.el.playerArt.style.display = 'block';
            this.el.playerArtPlaceholder.style.display = 'none';
        } else {
            this.el.playerArt.style.display = 'none';
            this.el.playerArtPlaceholder.style.display = 'flex';
        }

        // Player favorite button sync
        this.el.playerFavBtn.innerHTML = track.isFav
            ? '<i class="fa-solid fa-heart"></i>'
            : '<i class="fa-regular fa-heart"></i>';
        this.el.playerFavBtn.classList.toggle('active', !!track.isFav);

        if (this.isFullscreen) {
            this.updateFullscreenCoverAndMeta(track);
        }
        this.updateGlassAmbientTheme(track);
        this.updateMediaSessionMetadata(track);
        this.notifyStateToNative();
    }

    /* ======================= Media Session (OS media keys) ======================= */

    initMediaSession() {
        if (!('mediaSession' in navigator)) return;
        try {
            const set = (action, fn) => {
                try { navigator.mediaSession.setActionHandler(action, fn); } catch { }
            };
            set('play', () => { if (this.audio.paused) this.audio.play().catch(() => { }); });
            set('pause', () => this.audio.pause());
            set('stop', () => this.audio.pause());
            set('previoustrack', () => this.handlePreviousAction());
            set('nexttrack', () => this.playNextTrack());
        } catch { }
    }

    updateMediaSessionMetadata(track) {
        if (!('mediaSession' in navigator) || !track) return;
        try {
            navigator.mediaSession.metadata = new MediaMetadata({
                title: track.title || '',
                artist: track.artist || '',
                album: track.album || '',
                artwork: track.coverArt ? [{ src: track.coverArt, sizes: '512x512', type: 'image/jpeg' }] : []
            });
        } catch { }
    }

    /* ======================= Lyrics ======================= */

    async loadLyricsForCurrentTrack() {
        if (this.currentTrackIndex === -1) return;
        const track = this.songs[this.currentTrackIndex];
        const lyricsData = await this.getLyricsFromDB(track.id);

        if (lyricsData) {
            this.parseAndRenderLyrics(lyricsData);
        } else {
            if (track.filePath && window.chrome && window.chrome.webview) {
                window.chrome.webview.postMessage(JSON.stringify({
                    type: "CHECK_TRACK_LYRICS",
                    filePath: track.filePath,
                    songId: track.id
                }));
            }
            this.el.lyricsDisplay.innerHTML = `
                <div class="no-lyrics-msg">
                    <i class="fa-solid fa-microphone-lines"></i>
                    <p>No lyrics stored for this song</p>
                    <div style="display: flex; flex-direction: column; gap: 8px; margin-top: 10px; width: 100%;">
                        <button class="btn-secondary-sm" onclick="app.triggerLyricsPicker()">
                            <i class="fa-solid fa-file-arrow-up"></i>
                            <span>Select Lyrics File (.lrc / .txt)</span>
                        </button>
                        <button class="btn-secondary-sm" onclick="app.openLyricsModal()">
                            <i class="fa-solid fa-pen"></i>
                            <span>Write Lyrics Manually</span>
                        </button>
                        <button class="btn-secondary-sm" id="btn-fetch-lyrics-online" onclick="app.fetchLyricsOnline()">
                            <i class="fa-solid fa-cloud-arrow-down"></i>
                            <span>Fetch Lyrics Online (lrclib)</span>
                        </button>
                    </div>
                </div>
            `;
            this.currentLyrics = [];
            this._lyricsCanSync = false;
            this.updateSyncUI();
            this.renderFullscreenLyrics();
        }
    }

    triggerLyricsPicker() {
        if (window.chrome && window.chrome.webview) {
            window.chrome.webview.postMessage("OPEN_LYRICS_PICKER");
        } else {
            this.el.lyricsFileInput.click();
        }
    }

    /* ============ Online lyrics fetch (integrated lrclib.net tool) ============ */

    _normalizeLrcText(text) {
        const normalized = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        return normalized.toLowerCase()
            .replace(/[^\w\s]/g, ' ')
            .replace(/\s+/g, ' ').trim();
    }

    _cleanLrcQuery(text) {
        const noise = [
            /\(official.*?\)/gi, /\[official.*?\]/gi,
            /\(audio.*?\)/gi,    /\[audio.*?\]/gi,
            /\(lyrics.*?\)/gi,   /\[lyrics.*?\]/gi,
            /\(feat\..*?\)/gi,   /\[feat\..*?\]/gi,
            /\(ft\..*?\)/gi,     /\[ft\..*?\]/gi,
            /\(prod\..*?\)/gi,   /\[prod\..*?\]/gi,
            /\(remix\)/gi,       /\[remix\]/gi,
            /\(edit\)/gi,        /\[edit\]/gi,
            /\(explicit\)/gi,    /\[explicit\]/gi,
            /\(version.*?\)/gi,  /\[version.*?\]/gi,
            /\(live.*?\)/gi,     /\[live.*?\]/gi,
            /\(remastered.*?\)/gi, /\[remastered.*?\]/gi,
            /\(karaoke.*?\)/gi,  /\[karaoke.*?\]/gi,
            /\s-\s(edit|remix|radio|official|single|version)$/i,
            /\s*-\s*Edit$/i, /\s*-\s*Remix$/i, /\s*-\s*Radio Edit$/i
        ];
        let out = text;
        for (const re of noise) out = out.replace(re, '');
        return out.trim().replace(/^-+|-+$/g, '');
    }

    async _lrclibGet(artist, title, duration) {
        const params = new URLSearchParams({ track_name: title, artist_name: artist });
        if (duration) params.set('duration', Math.round(duration));
        try {
            const r = await fetch(`https://lrclib.net/api/get?${params}`, {
                headers: { 'Accept': 'application/json', 'User-Agent': 'MelosikPlayer/1.0 (personal use)' }
            });
            if (!r.ok) return null;
            const data = await r.json();
            return data.syncedLyrics || data.plainLyrics || null;
        } catch { return null; }
    }

    async _lrclibSearch(query, artist, title) {
        try {
            const r = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(query)}`, {
                headers: { 'Accept': 'application/json', 'User-Agent': 'MelosikPlayer/1.0 (personal use)' }
            });
            if (!r.ok) return null;
            const results = await r.json();
            if (!results || !results.length) return null;

            const score = (item) => {
                let s = 0;
                const normTitle = this._normalizeLrcText(item.trackName || '');
                const normArtist = this._normalizeLrcText(item.artistName || '');
                const qTitle = this._normalizeLrcText(title || '');
                const qArtist = this._normalizeLrcText(artist || '');
                if (qTitle && normTitle.includes(qTitle)) s += 3;
                if (qTitle && qTitle.includes(normTitle)) s += 2;
                if (qArtist && normArtist.includes(qArtist)) s += 3;
                if (qArtist && qArtist.includes(normArtist)) s += 2;
                if (item.syncedLyrics) s += 1;
                return s;
            };
            results.sort((a, b) => score(b) - score(a));
            const best = results[0];

            if (title) {
                const normBest = this._normalizeLrcText(best.trackName || '');
                const normTitle = this._normalizeLrcText(title);
                if (!normBest.includes(normTitle) && !normTitle.includes(normBest)) {
                    const qWords = new Set(normTitle.split(' '));
                    const bestWords = new Set(normBest.split(' '));
                    let overlap = 0;
                    for (const w of qWords) if (bestWords.has(w)) overlap++;
                    if (qWords.size === 0 || overlap / qWords.size < 0.5) return null;
                }
            }
            return best.syncedLyrics || best.plainLyrics || null;
        } catch { return null; }
    }

    _plainToLrc(text) {
        return String(text).trim().split('\n').map(l => `[00:00.00]${l}`).join('\n');
    }

    async _fetchLyricsForSong(song) {
        const title = song.title || '';
        const artist = (song.artist && song.artist !== 'Unknown Artist') ? song.artist : null;
        const duration = song.duration || 0;

        const cleanTitle = this._cleanLrcQuery(title);
        const cleanArtist = artist ? this._cleanLrcQuery(artist) : null;

        const strategies = [];
        if (artist) strategies.push(() => this._lrclibGet(artist, title, duration));
        if (artist) strategies.push(() => this._lrclibGet(artist, title, 0));
        if (artist) strategies.push(() => this._lrclibSearch(`${cleanArtist} ${cleanTitle}`, cleanArtist, cleanTitle));
        strategies.push(() => this._lrclibSearch(cleanTitle, cleanArtist, cleanTitle));
        if (title !== cleanTitle) strategies.push(() => this._lrclibSearch(title, artist, title));

        for (const fn of strategies) {
            const result = await fn();
            if (result) return result;
            await new Promise(r => setTimeout(r, 600));
        }
        return null;
    }

    async fetchLyricsOnline() {
        if (this.currentTrackIndex === -1) return;
        const song = this.songs[this.currentTrackIndex];
        const btn = document.getElementById('btn-fetch-lyrics-online');
        const original = btn ? btn.innerHTML : '';

        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i><span>Searching for lyrics...</span>';
        }

        const lyrics = await this._fetchLyricsForSong(song);

        if (btn) {
            btn.disabled = false;
            btn.innerHTML = original;
        }

        if (!lyrics) {
            this.showToast('No lyrics found for this song', 'fa-magnifying-glass');
            return;
        }

        const finalLyrics = /\[\d{1,2}:\d{2}/.test(lyrics) ? lyrics : this._plainToLrc(lyrics);

        if (this.el.lyricsFetchSongInfo) {
            this.el.lyricsFetchSongInfo.textContent = `${song.title} — ${song.artist || 'Unknown Artist'}`;
        }
        if (this.el.lyricsFetchStatus) {
            this.el.lyricsFetchStatus.innerHTML = '<i class="fa-solid fa-circle-check"></i> Lyrics found — review them, then press Confirm to save';
        }
        if (this.el.lyricsFetchPreview) {
            this.el.lyricsFetchPreview.value = finalLyrics;
        }
        this.el.lyricsFetchModal.style.display = 'flex';
    }

    closeLyricsFetchModal() {
        if (this.el.lyricsFetchModal) this.el.lyricsFetchModal.style.display = 'none';
    }

    async confirmFetchedLyrics() {
        const targetTrack = this.getCurrentTrack();
        if (!targetTrack) return;
        const songId = targetTrack.id;
        const text = this.el.lyricsFetchPreview ? this.el.lyricsFetchPreview.value : '';
        if (!text.trim()) return;

        await this.saveLyricsToDB(songId, text);
        this.closeLyricsFetchModal();
        if (this.getCurrentTrack()?.id === songId) {
            this.loadLyricsForCurrentTrack();
        }
        this.showToast('Lyrics saved', 'fa-cloud-arrow-down');
    }

    parseAndRenderLyrics(text) {
        if (!text) {
            this.currentLyrics = [];
            this._lyricsCanSync = false;
            this.updateSyncUI();
            this.renderFullscreenLyrics();
            return;
        }

        const { lines: finalParsed, canSync } = window.MelosikUtils.parseLyricsText(text);
        this.currentLyrics = finalParsed;
        this._lyricsCanSync = canSync;

        if (finalParsed.length === 0) {
            this.el.lyricsDisplay.innerHTML = '<p class="no-lyrics">No stored lyrics for this song</p>';
            this.updateSyncUI();
            this.renderFullscreenLyrics();
            return;
        }

        this.el.lyricsDisplay.innerHTML = finalParsed.map((item, i) => `
            <div class="lyric-line ${!(item.text || '').trim() ? 'lyric-empty' : ''} ${/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(item.text || '') ? 'lyric-rtl' : ''}" dir="auto" data-index="${i}" data-time="${item.time !== null ? item.time : ''}">
                ${this.escapeHtml(item.text) || '&nbsp;'}
            </div>
        `).join('');

        document.querySelectorAll('.lyric-line').forEach(el => {
            el.addEventListener('click', (e) => {
                const t = e.currentTarget.dataset.time;
                if (t !== '' && !isNaN(parseFloat(t))) {
                    this.audio.currentTime = parseFloat(t);
                }
            });
        });

        this._lastSidebarLyricIdx = -2;
        this.renderFullscreenLyrics();
        this.updateSyncUI();
    }

    computeLyricsCanSync(parsed) {
        return window.MelosikUtils.computeLyricsCanSync(parsed);
    }

    _setFullscreenNoLyricsMsg(show) {
        let msg = document.getElementById('fs-no-lyrics-msg');
        if (!show) {
            if (msg) msg.remove();
            return;
        }
        if (!msg) {
            msg = document.createElement('div');
            msg.id = 'fs-no-lyrics-msg';
            msg.className = 'fs-no-lyrics';
            const overlay = document.getElementById('fullscreen-overlay');
            if (overlay) overlay.appendChild(msg);
        }
        msg.textContent = 'This song has no lyrics';
    }

    renderFullscreenLyrics() {
        if (!this.el.fs5lineWrapper) return;
        if (this.isLyricsEditMode && !this.isLyricsPreviewMode) {
            this.renderLyricsEditorLines();
            return;
        }
        const track = (this.currentTrackIndex !== -1) ? this.songs[this.currentTrackIndex] : null;

        if (!this.currentLyrics || !this.currentLyrics.length) {
            this.el.fs5lineWrapper.innerHTML = track ? '' : '<div class="fs-line fs-current">Ready to Play</div>';
            this.el.fs5lineWrapper.style.transform = 'translateY(0px)';
            this._setFullscreenNoLyricsMsg(!!track);
            return;
        }

        this._setFullscreenNoLyricsMsg(false);

        const rtlRe = /[\u0591-\u07FF\uFB1D-\uFDFD\uFE70-\uFEFC]/;
        const maxDist = Math.floor((this.fsVisibleLines || 5) / 2);
        this.el.fs5lineWrapper.innerHTML = this.currentLyrics.map((item, i) => {
            const rawText = (item.text || '').trim();
            const isEmpty = (!rawText || rawText === '•' || rawText === '♪');
            const isRtl = !isEmpty && rtlRe.test(rawText);
            let posClass = 'fs-hidden';
            if (i === 0) posClass = 'fs-current';
            else if (i <= maxDist) {
                posClass = i === 1 ? 'fs-next' : (i === 2 ? 'fs-next2' : 'fs-next3');
            }
            return `
                <div class="fs-line ${posClass} ${isEmpty ? 'is-empty-line' : ''} ${isRtl ? 'lyric-rtl' : ''}" data-index="${i}" data-time="${item.time !== null ? item.time : ''}" data-rtl="${isRtl ? '1' : '0'}">
                    ${isEmpty ? '' : this.escapeHtml(item.text)}
                </div>
            `;
        }).join('');

        this.el.fs5lineWrapper.querySelectorAll('.fs-line').forEach(el => {
            el.addEventListener('click', (e) => {
                const t = e.currentTarget.dataset.time;
                if (t !== '' && !isNaN(parseFloat(t))) {
                    this.audio.currentTime = parseFloat(t);
                }
            });
        });

        this._lastRenderedFsIdx = -999;
        this._fsActiveIdx = 0;
    }

    refreshFullscreenLyricsDisplay() {
        const idx = this.getActiveLyricsIndex(this.audio?.currentTime ?? 0);
        this.renderFullscreenLyrics();
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                this.updateFullscreenLines(idx);
            });
        });
    }

    getActiveLyricsIndex(currentTime = this.audio?.currentTime ?? 0, lyricsList = this.currentLyrics) {
        const list = lyricsList || this.currentLyrics;
        if (!list || !list.length) return 0;
        let activeIdx = 0;
        for (let i = 0; i < list.length; i++) {
            if (list[i].time !== null && currentTime >= list[i].time) {
                activeIdx = i;
            }
        }
        return activeIdx;
    }

    updateSyncedLyricsHighlight(currentTime) {
        if (this.isLyricsEditMode && !this.isLyricsPreviewMode) {
            this.highlightActiveEditLine(currentTime);
            return;
        }

        if (!this.currentLyrics.length) return;
        if (!this._lyricsCanSync) {
            document.querySelectorAll('.lyric-line.active').forEach(el => el.classList.remove('active'));
            return;
        }
        const targetIdx = this.getActiveLyricsIndex(currentTime);

        if (targetIdx !== this._lastSidebarLyricIdx) {
            this._lastSidebarLyricIdx = targetIdx;
            document.querySelectorAll('.lyric-line').forEach((el, idx) => {
                const isActive = idx === targetIdx;
                const isPast = targetIdx >= 0 && idx < targetIdx;
                const isNear = targetIdx >= 0 && Math.abs(idx - targetIdx) === 1;

                el.classList.toggle('is-past', isPast);
                el.classList.toggle('is-near', isNear);

                if (isActive) {
                    if (!el.classList.contains('active')) {
                        el.classList.add('active');
                        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    }
                    if (this.lyricsStyle === 'karaoke' && !el.classList.contains('lyric-empty')) {
                        this._prepareKaraokeWords(el, this.currentLyrics[idx]?.text || '');
                    }
                } else {
                    if (el.classList.contains('active')) {
                        el.classList.remove('active');
                        if (el.dataset.karaokeWrapped === '1') {
                            el.textContent = this.currentLyrics[idx]?.text || '';
                            delete el.dataset.karaokeWrapped;
                        }
                    }
                }
            });
        }

        if (this.lyricsStyle === 'karaoke' && targetIdx >= 0) {
            this._updateKaraokeProgress(targetIdx, currentTime);
            this._ensureKaraokeRaf();
        }

        this._fsActiveIdx = targetIdx;
        this.updateFullscreenLines(targetIdx);
    }

    updateFullscreenLines(activeIdx) {
        if (!this.isFullscreen || !this.el.fs5lineWrapper) return;

        const targetIdx = Number.isInteger(activeIdx) && activeIdx >= 0 ? activeIdx : 0;
        const lines = this.el.fs5lineWrapper.children;
        if (!lines || !lines.length) return;

        const wrapperEl = this.el.fs5lineWrapper;
        const containerEl = wrapperEl.parentElement;
        const containerHeight = containerEl ? containerEl.offsetHeight : 500;
        const centerY = containerHeight / 2;

        if (!this._lyricsCanSync) {
            for (let i = 0; i < lines.length; i++) lines[i].className = 'fs-line';
            wrapperEl.style.transform = 'translateY(0px)';
            wrapperEl.style.transition = 'none';
            return;
        }

        if (!this.isSyncEnabled) {
            for (let i = 0; i < lines.length; i++) {
                const lineEl = lines[i];
                lineEl.className = 'fs-line';
                if (i === targetIdx) lineEl.classList.add('fs-current');
            }
            wrapperEl.style.transform = 'translateY(0px)';
            wrapperEl.style.transition = 'none';
            return;
        }

        if (this._lastRenderedFsIdx === targetIdx && this._fsActiveIdx === targetIdx) return;
        this._lastRenderedFsIdx = targetIdx;
        this._fsActiveIdx = targetIdx;

        const maxDist = Math.floor((this.fsVisibleLines || 5) / 2);
        for (let i = 0; i < lines.length; i++) {
            const lineEl = lines[i];
            const dist = i - targetIdx;
            const textContent = (lineEl.textContent || '').trim();
            const isEmpty = (!textContent || textContent === '•' || textContent === '♪');

            lineEl.className = 'fs-line';
            if (isEmpty) lineEl.classList.add('is-empty-line');
            if (lineEl.dataset.rtl === '1') lineEl.classList.add('lyric-rtl');

            if (dist === 0) lineEl.classList.add('fs-current');
            else if (Math.abs(dist) > maxDist) lineEl.classList.add('fs-hidden');
            else if (dist === -1) lineEl.classList.add('fs-prev');
            else if (dist === 1) lineEl.classList.add('fs-next');
            else if (dist === -2) lineEl.classList.add('fs-prev2');
            else if (dist === 2) lineEl.classList.add('fs-next2');
            else if (dist === -3) lineEl.classList.add('fs-prev3');
            else if (dist === 3) lineEl.classList.add('fs-next3');
            else lineEl.classList.add('fs-hidden');
        }

        const allLines = Array.from(lines);
        const activeEl = allLines[targetIdx] || allLines[0];
        if (activeEl) {
            const activeOffsetTop = activeEl.offsetTop;
            const activeHeight = activeEl.offsetHeight || 64;
            const shift = activeOffsetTop + activeHeight / 2 - centerY;
            wrapperEl.style.transform = `translateY(${-shift}px)`;
        }
    }

    /* ======================= Manual Lyrics Timing Editor ======================= */

    formatTimeCentis(sec) {
        if (sec == null || isNaN(sec) || sec < 0) return '--:--:--';
        const m = Math.floor(sec / 60);
        const s = Math.floor(sec % 60);
        const cs = Math.floor((sec - Math.floor(sec)) * 100);
        return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(cs).padStart(2, '0')}`;
    }

    toggleLyricsEditMode() {
        if (this.isLyricsEditMode) {
            this.exitLyricsEditMode();
        } else {
            this.enterLyricsEditMode();
        }
    }

    enterLyricsEditMode() {
        if (this.currentTrackIndex === -1) {
            this.showToast('لا توجد أغنية تعمل حالياً', 'fa-circle-exclamation');
            return;
        }

        if (!this.currentLyrics || !this.currentLyrics.length) {
            this.showToast('لا توجد كلمات لهذه الأغنية حالياً. يمكنك كتابتها أولاً.', 'fa-circle-exclamation');
            this.openLyricsModal();
            return;
        }

        this.isLyricsEditMode = true;
        this.isLyricsPreviewMode = false;
        this._savedSyncEnabled = this.isSyncEnabled;
        this.isSyncEnabled = false; // Disable auto-sync during edit mode

        // Clone current lyrics into editedLyrics
        this.editedLyrics = this.currentLyrics.map(l => ({
            time: l.time,
            text: l.text
        }));

        if (this.el.btnFsEditLyrics) {
            this.el.btnFsEditLyrics.classList.add('active');
        }
        if (this.el.fsLyricsEditorBar) {
            this.el.fsLyricsEditorBar.style.display = 'flex';
        }
        if (this.el.btnFsLyricsPreview) {
            this.el.btnFsLyricsPreview.classList.remove('active');
            this.el.btnFsLyricsPreview.innerHTML = '<i class="fa-solid fa-play"></i><span>تجريبي</span>';
        }

        const centerBox = document.querySelector('.fs-center-lyrics-box');
        if (centerBox) {
            centerBox.classList.add('lyrics-edit-mode');
            centerBox.classList.add('free-scroll-mode');
            centerBox.scrollTop = 0;
        }

        if (this.el.fs5lineWrapper) {
            this.el.fs5lineWrapper.style.transform = 'translateY(0px)';
            this.el.fs5lineWrapper.style.transition = 'none';
        }

        this.renderLyricsEditorLines();
        this.showToast('تم تفعيل وضع تعديل التوقيت: اضغط على أي سطر لتسجيل توقيته', 'fa-stopwatch');
    }

    renderLyricsEditorLines() {
        if (!this.el.fs5lineWrapper) return;
        this._setFullscreenNoLyricsMsg(false);

        if (!this.editedLyrics || !this.editedLyrics.length) {
            this.el.fs5lineWrapper.innerHTML = '<div class="fs-edit-line"><div class="fs-edit-line-text">لا توجد كلمات متاحة للتعديل</div></div>';
            return;
        }

        this.el.fs5lineWrapper.innerHTML = this.editedLyrics.map((item, i) => {
            const hasTime = item.time !== null && !isNaN(item.time);
            const timeStr = this.formatTimeCentis(item.time);
            const rawText = (item.text || '').trim();
            const isPause = (!rawText || rawText === '•' || rawText === '♪');
            const displayText = isPause
                ? `<span class="fs-pause-tag"><i class="fa-solid fa-pause"></i> وقفة مؤقتة (فاصل موسيقي)</span>`
                : this.escapeHtml(rawText);

            return `
                <div class="fs-edit-line ${hasTime ? 'has-timestamp' : ''} ${isPause ? 'is-pause-line' : ''}" data-index="${i}">
                    <div class="fs-edit-line-prefix">
                        <span class="fs-edit-line-num">#${i + 1}</span>
                        <button class="fs-edit-stamp-btn" title="تسجيل التوقيت الحالي لهذا السطر" data-index="${i}">
                            <i class="fa-solid fa-stopwatch"></i>
                        </button>
                    </div>

                    <div class="fs-edit-line-text ${isPause ? 'fs-edit-pause-text' : ''}" data-index="${i}" title="اضغط لتسجيل التوقيت الحالي لهذا السطر">
                        ${displayText}
                    </div>

                    <div class="fs-edit-time-controls">
                        <button class="fs-edit-nudge-btn minus" data-action="minus" data-index="${i}" title="تأخير (إنقاص 0.1 ثانية)">
                            <i class="fa-solid fa-minus"></i>
                        </button>
                        <span class="fs-edit-time-badge ${hasTime ? '' : 'empty-time'}" data-index="${i}" title="التوقيت (دقائق:ثواني:أجزاء ثانية) - اضغط لتسجيل التوقيت">
                            ${timeStr}
                        </span>
                        <button class="fs-edit-nudge-btn plus" data-action="plus" data-index="${i}" title="تقديم (زيادة 0.1 ثانية)">
                            <i class="fa-solid fa-plus"></i>
                        </button>
                        <button class="fs-edit-listen-btn" data-index="${i}" title="استماع من هذا السطر" ${hasTime ? '' : 'disabled'}>
                            <i class="fa-solid fa-play"></i>
                        </button>
                        <button class="fs-edit-add-pause-btn" data-index="${i}" title="إضافة وقفة مؤقتة فارغة بعد هذا السطر بالوقت الحالي (+)">
                            <i class="fa-solid fa-plus"></i>
                        </button>
                        ${isPause ? `
                        <button class="fs-edit-delete-line-btn" data-index="${i}" title="حذف هذه الوقفة المؤقتة">
                            <i class="fa-solid fa-trash-can"></i>
                        </button>
                        ` : ''}
                    </div>
                </div>
            `;
        }).join('');

        // Attach event listeners for each line
        this.el.fs5lineWrapper.querySelectorAll('.fs-edit-line').forEach(lineEl => {
            const idx = parseInt(lineEl.dataset.index, 10);

            // Stamp current playback time on click
            const stampHandler = (e) => {
                e.stopPropagation();
                this.stampLineTime(idx, lineEl);
            };

            const textEl = lineEl.querySelector('.fs-edit-line-text');
            if (textEl) textEl.addEventListener('click', stampHandler);

            const stampBtn = lineEl.querySelector('.fs-edit-stamp-btn');
            if (stampBtn) stampBtn.addEventListener('click', stampHandler);

            const badgeEl = lineEl.querySelector('.fs-edit-time-badge');
            if (badgeEl) badgeEl.addEventListener('click', stampHandler);

            // Delay / Advance nudge buttons (0.1s step)
            const minusBtn = lineEl.querySelector('.fs-edit-nudge-btn.minus');
            if (minusBtn) {
                minusBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.nudgeLineTime(idx, -0.1, lineEl);
                });
            }

            const plusBtn = lineEl.querySelector('.fs-edit-nudge-btn.plus');
            if (plusBtn) {
                plusBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.nudgeLineTime(idx, +0.1, lineEl);
                });
            }

            // Listen button to jump to this line
            const listenBtn = lineEl.querySelector('.fs-edit-listen-btn');
            if (listenBtn) {
                listenBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const t = this.editedLyrics[idx]?.time;
                    if (t !== null && !isNaN(t) && this.audio) {
                        this.audio.currentTime = Math.max(0, t);
                        if (this.audio.paused) {
                            this.audio.play();
                            this.isPlaying = true;
                            this.syncPlayIcons(true);
                        }
                    }
                });
            }

            // Insert empty pause line directly after this line
            const addPauseBtn = lineEl.querySelector('.fs-edit-add-pause-btn');
            if (addPauseBtn) {
                addPauseBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.insertPauseLineAfter(idx);
                });
            }

            // Delete line button
            const deleteBtn = lineEl.querySelector('.fs-edit-delete-line-btn');
            if (deleteBtn) {
                deleteBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.deleteLine(idx);
                });
            }
        });
    }

    insertPauseLineAfter(index) {
        if (!this.editedLyrics) return;
        const curTime = Math.max(0, this.audio ? (this.audio.currentTime || 0) : 0);
        const rounded = Math.round(curTime * 100) / 100;

        const newPauseItem = {
            time: rounded,
            text: ""
        };

        this.editedLyrics.splice(index + 1, 0, newPauseItem);
        this.renderLyricsEditorLines();

        requestAnimationFrame(() => {
            const newLineEl = this.el.fs5lineWrapper?.querySelector(`.fs-edit-line[data-index="${index + 1}"]`);
            if (newLineEl) {
                newLineEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
                newLineEl.classList.add('stamped-pulse');
                setTimeout(() => newLineEl.classList.remove('stamped-pulse'), 700);
            }
        });

        this.showToast(`تمت إضافة وقفة مؤقتة بالتوقيت: ${this.formatTimeCentis(rounded)}`, 'fa-circle-plus');
    }

    deleteLine(index) {
        if (!this.editedLyrics || !this.editedLyrics[index]) return;
        this.editedLyrics.splice(index, 1);
        this.renderLyricsEditorLines();
        this.showToast('تم حذف الوقفة المؤقتة', 'fa-trash-can');
    }

    stampLineTime(index, lineEl) {
        if (!this.editedLyrics || !this.editedLyrics[index]) return;
        const curTime = Math.max(0, this.audio ? (this.audio.currentTime || 0) : 0);
        const rounded = Math.round(curTime * 100) / 100;
        this.editedLyrics[index].time = rounded;

        const el = lineEl || this.el.fs5lineWrapper?.querySelector(`.fs-edit-line[data-index="${index}"]`);
        if (el) {
            el.classList.add('has-timestamp');
            const badge = el.querySelector('.fs-edit-time-badge');
            if (badge) {
                badge.textContent = this.formatTimeCentis(rounded);
                badge.classList.remove('empty-time');
            }
            const listenBtn = el.querySelector('.fs-edit-listen-btn');
            if (listenBtn) listenBtn.disabled = false;

            el.classList.remove('stamped-pulse');
            void el.offsetWidth;
            el.classList.add('stamped-pulse');
            setTimeout(() => el.classList.remove('stamped-pulse'), 700);
        }
    }

    nudgeLineTime(index, delta, lineEl) {
        if (!this.editedLyrics || !this.editedLyrics[index]) return;
        let t = this.editedLyrics[index].time;
        if (t === null || isNaN(t)) {
            t = Math.max(0, (this.audio ? (this.audio.currentTime || 0) : 0) + delta);
        } else {
            t = Math.max(0, t + delta);
        }
        t = Math.round(t * 100) / 100;
        this.editedLyrics[index].time = t;

        const el = lineEl || this.el.fs5lineWrapper?.querySelector(`.fs-edit-line[data-index="${index}"]`);
        if (el) {
            el.classList.add('has-timestamp');
            const badge = el.querySelector('.fs-edit-time-badge');
            if (badge) {
                badge.textContent = this.formatTimeCentis(t);
                badge.classList.remove('empty-time');
            }
            const listenBtn = el.querySelector('.fs-edit-listen-btn');
            if (listenBtn) listenBtn.disabled = false;
        }
    }

    highlightActiveEditLine(currentTime) {
        if (!this.el.fs5lineWrapper || !this.editedLyrics || !this.editedLyrics.length) return;
        const activeIdx = this.getActiveLyricsIndex(currentTime, this.editedLyrics);
        const lines = this.el.fs5lineWrapper.querySelectorAll('.fs-edit-line');
        lines.forEach((el, i) => {
            if (i === activeIdx && this.editedLyrics[i]?.time !== null) {
                el.classList.add('is-active-playback');
            } else {
                el.classList.remove('is-active-playback');
            }
        });
    }

    toggleLyricsPreviewMode() {
        if (!this.isLyricsEditMode) return;

        this.isLyricsPreviewMode = !this.isLyricsPreviewMode;
        const btn = this.el.btnFsLyricsPreview;
        const centerBox = document.querySelector('.fs-center-lyrics-box');

        if (this.isLyricsPreviewMode) {
            const hasAnyTimed = this.editedLyrics.some(l => l.time !== null && !isNaN(l.time));
            if (!hasAnyTimed) {
                this.showToast('يرجى تسجيل توقيت سطر واحد على الأقل أولاً للمعاينة التجريبية', 'fa-clock');
                this.isLyricsPreviewMode = false;
                return;
            }

            if (btn) {
                btn.classList.add('active');
                btn.innerHTML = '<i class="fa-solid fa-circle-stop"></i><span>إيقاف التجريبي</span>';
            }

            // Temporarily enable sync and populate currentLyrics with edited timestamps
            this.isSyncEnabled = true;
            this._lyricsCanSync = true;
            this.currentLyrics = this.editedLyrics.map(l => ({ ...l }));

            if (centerBox) {
                centerBox.classList.remove('lyrics-edit-mode');
                centerBox.classList.remove('free-scroll-mode');
                centerBox.scrollTop = 0;
            }

            this.renderFullscreenLyrics();
            const cur = this.audio ? (this.audio.currentTime || 0) : 0;
            const idx = this.getActiveLyricsIndex(cur);
            requestAnimationFrame(() => {
                this.updateFullscreenLines(idx);
            });

            this.showToast('جاري تشغيل المعاينة التجريبية لمزامنة الكلمات', 'fa-play');
        } else {
            if (btn) {
                btn.classList.remove('active');
                btn.innerHTML = '<i class="fa-solid fa-play"></i><span>تجريبي</span>';
            }

            this.isSyncEnabled = false;

            if (centerBox) {
                centerBox.classList.add('lyrics-edit-mode');
                centerBox.classList.add('free-scroll-mode');
            }

            if (this.el.fs5lineWrapper) {
                this.el.fs5lineWrapper.style.transform = 'translateY(0px)';
                this.el.fs5lineWrapper.style.transition = 'none';
            }

            this.renderLyricsEditorLines();
        }
    }

    async saveEditedLyrics() {
        if (this.currentTrackIndex === -1) return;
        const track = this.songs[this.currentTrackIndex];
        if (!track) return;

        if (this.isLyricsPreviewMode) {
            this.toggleLyricsPreviewMode();
        }

        if (!this.editedLyrics || !this.editedLyrics.length) {
            this.showToast('لا توجد كلمات لحفظها', 'fa-triangle-exclamation');
            return;
        }

        // Format into standard LRC file format: [mm:ss.xx]Text
        const lrcLines = this.editedLyrics.map(item => {
            const rawText = (item.text || '').trim();
            if (item.time !== null && !isNaN(item.time)) {
                const m = Math.floor(item.time / 60).toString().padStart(2, '0');
                const s = Math.floor(item.time % 60).toString().padStart(2, '0');
                const cs = Math.floor((item.time % 1) * 100).toString().padStart(2, '0');
                return `[${m}:${s}.${cs}]${rawText}`;
            }
            return rawText;
        }).join('\n');

        // Save to DB and disk
        await this.saveLyricsToDB(track.id, lrcLines);

        // Reload song lyrics
        await this.loadLyricsForCurrentTrack();

        // Exit edit mode
        this.exitLyricsEditMode();

        this.showToast('تم حفظ توقيت كلمات الأغنية بنجاح في ملف .lrc', 'fa-floppy-disk');
    }

    exitLyricsEditMode() {
        if (!this.isLyricsEditMode) return;

        this.isLyricsEditMode = false;
        this.isLyricsPreviewMode = false;
        this.isSyncEnabled = (this._savedSyncEnabled !== undefined) ? this._savedSyncEnabled : true;

        if (this.el.btnFsEditLyrics) {
            this.el.btnFsEditLyrics.classList.remove('active');
        }
        if (this.el.fsLyricsEditorBar) {
            this.el.fsLyricsEditorBar.style.display = 'none';
        }
        if (this.el.btnFsLyricsPreview) {
            this.el.btnFsLyricsPreview.classList.remove('active');
            this.el.btnFsLyricsPreview.innerHTML = '<i class="fa-solid fa-play"></i><span>تجريبي</span>';
        }

        const centerBox = document.querySelector('.fs-center-lyrics-box');
        if (centerBox) {
            centerBox.classList.remove('lyrics-edit-mode');
        }

        this.updateSyncUI();
        this.renderFullscreenLyrics();
        const cur = this.audio ? (this.audio.currentTime || 0) : 0;
        const idx = this.getActiveLyricsIndex(cur);
        requestAnimationFrame(() => {
            this.updateFullscreenLines(idx);
        });
    }

    openLyricsModal() {
        const cur = this.getCurrentTrack();
        if (!cur) return;
        this.openLyricsModalForSong(cur.id);
    }

    openLyricsModalForSong(songId) {
        const song = this.songs.find(s => s.id === songId);
        if (!song) return;
        this._lyricsModalSongId = song.id;
        this.el.modalSongTitle.textContent = song.title;
        this.el.modalSongArtist.textContent = song.artist;

        this.getLyricsFromDB(song.id).then(text => {
            this.el.lyricsEditorInput.value = text || '';
            this.el.lyricsModal.style.display = 'flex';
        });
    }

    closeLyricsModal() {
        this.el.lyricsModal.style.display = 'none';
        this._lyricsModalSongId = null;
    }

    async saveCurrentLyrics() {
        const targetTrack = this.getCurrentTrack();
        const songId = (this._lyricsModalSongId !== undefined && this._lyricsModalSongId !== null)
            ? this._lyricsModalSongId
            : (targetTrack ? targetTrack.id : null);
        if (!songId) return;
        const val = this.el.lyricsEditorInput.value;

        await this.saveLyricsToDB(songId, val);
        this.closeLyricsModal();
        if (this.getCurrentTrack()?.id === songId) {
            this.loadLyricsForCurrentTrack();
        }
        this.showToast('Lyrics saved', 'fa-floppy-disk');
    }

    /* ======================= History ======================= */

    recordHistory(song) {
        this.history = this.history.filter(h => h.id !== song.id && h.path !== song.filePath);
        this.history.unshift({ id: song.id, path: song.filePath || '', t: Date.now() });
        if (this.history.length > 100) this.history.length = 100;
        try {
            localStorage.setItem('melosik_history_v1', JSON.stringify(this.history));
        } catch { }
    }

    /* ======================= Favorites / remove ======================= */

    toggleFav(id) {
        const song = this.songs.find(s => s.id === id);
        if (!song) return;
        song.isFav = !song.isFav;
        this.saveSongToDB(song);
        const cur = this.getCurrentTrack();
        if (cur && cur.id === id) {
            this.updatePlayerBarUI(cur);
        }

        // Update heart buttons in-place without jumping scroll to the top
        if (this.currentTab === 'favorites' || this.currentTab === 'home') {
            const prevScroll = this._songsScrollBox ? this._songsScrollBox.scrollTop : 0;
            this.render();
            if (this._songsScrollBox) this._songsScrollBox.scrollTop = prevScroll;
        } else {
            document.querySelectorAll(`button[data-fav-id="${id}"]`).forEach(btn => {
                btn.classList.toggle('active', !!song.isFav);
                btn.innerHTML = `<i class="fa-${song.isFav ? 'solid' : 'regular'} fa-heart"></i>`;
            });
        }
        this.showToast(song.isFav ? 'Added to favorites' : 'Removed from favorites', song.isFav ? 'fa-heart' : 'fa-heart-crack');
    }

    async removeSong(id) {
        const song = this.songs.find(s => s.id === id);
        if (!song) return;
        if (!confirm(`Remove "${song.title}" from library?`)) return;

        await this.deleteSongFromDB(id);

        // Clean up playlists
        const playlists = await this.getPlaylistsFromDB();
        for (const pl of playlists) {
            if ((pl.songIds && pl.songIds.includes(id)) || (pl.songPaths && song.filePath && pl.songPaths.includes(song.filePath))) {
                pl.songIds = (pl.songIds || []).filter(s => s !== id);
                if (song.filePath && pl.songPaths) pl.songPaths = pl.songPaths.filter(p => p !== song.filePath);
                await this.savePlaylistToDB(pl);
            }
        }
        this.history = this.history.filter(h => h.id !== id && h.path !== song.filePath);
        try { localStorage.setItem('melosik_history_v1', JSON.stringify(this.history)); } catch { }

        const curSongBeforeRemove = (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex])
            ? this.songs[this.currentTrackIndex]
            : null;
        const wasCurrent = !!(curSongBeforeRemove && curSongBeforeRemove.id === id);
        this.songs = this.songs.filter(s => s.id !== id);
        this.upNext = this.upNext.filter(s => s.id !== id);
        if (this.queue) this.queue = this.queue.filter(s => s.id !== id);
        this.shuffleManager.removeTrack(id);

        if (wasCurrent) {
            this.audio.pause();
            this.currentTrackIndex = -1;
            this.queue = null;
            this.queueIndex = -1;
            this.shuffleManager.setQueue([], null);
            this.isPlaying = false;
            this.syncPlayIcons(false);
        } else if (curSongBeforeRemove) {
            this.currentTrackIndex = this.songs.findIndex(s => s.id === curSongBeforeRemove.id);
            if (this.queue) {
                this.queueIndex = this.queue.findIndex(s => s.id === curSongBeforeRemove.id);
            }
        }

        this.render();
        this.showToast('Song removed', 'fa-trash-can');
    }

    /* ======================= Context menu & Up Next ======================= */

    openContextMenu(index, x, y) {
        const list = (this._viewList && this._viewList.length) ? this._viewList : this.songs;
        const song = list[index];
        if (!song || !this.el.contextMenu) return;

        const isCurrent = this.getCurrentTrack()?.id === song.id;
        const isUpNext = this.upNext.some(s => s.id === song.id);

        this._contextActions = {
            play: () => this.playIndex(index),
            upnext: () => this.toggleUpNext(song.id),
            queue: () => this.addToQueue(song.id),
            fav: () => this.toggleFav(song.id),
            playlist: () => this.openPlaylistPicker(song.id),
            lyrics: () => this.openLyricsModalForSong(song.id),
            remove: () => this.removeSong(song.id)
        };

        const items = [
            { a: 'play', icon: 'fa-solid fa-play', label: isCurrent ? 'Playing Now' : 'Play Now' },
            { a: 'upnext', icon: 'fa-solid fa-forward-step', label: isUpNext ? 'Remove from Up Next' : 'Play Next', checked: isUpNext },
            { a: 'queue', icon: 'fa-solid fa-list-ol', label: 'Add to Queue' },
            { divider: true },
            { a: 'fav', icon: song.isFav ? 'fa-solid fa-heart' : 'fa-regular fa-heart', label: song.isFav ? 'Remove from Favorites' : 'Add to Favorites' },
            { a: 'playlist', icon: 'fa-solid fa-list-ul', label: 'Add to Playlist' },
            { a: 'lyrics', icon: 'fa-solid fa-pen-to-square', label: 'Lyrics' },
            { divider: true },
            { a: 'remove', icon: 'fa-solid fa-trash-can', label: 'Remove from Library', danger: true }
        ];

        const headerHtml = `
            <div class="context-menu-header">
                ${song.coverArt
                    ? `<img src="${song.coverArt}" class="ctx-cover" alt="">`
                    : `<div class="ctx-cover ctx-cover-ph"><i class="fa-solid fa-music"></i></div>`}
                <div class="ctx-meta">
                    <div class="ctx-title">${this.escapeHtml(song.title)}</div>
                    <div class="ctx-artist">${this.escapeHtml(song.artist || 'Unknown Artist')}</div>
                </div>
            </div>
            <div class="context-menu-divider ctx-header-divider"></div>`;

        this.el.contextMenu.innerHTML = headerHtml + items.map(it => it.divider
            ? '<div class="context-menu-divider"></div>'
            : `<div class="context-menu-item ${it.danger ? 'danger' : ''} ${it.checked ? 'checked' : ''}" data-action="${it.a}">
                   <i class="${it.icon}"></i><span>${this.escapeHtml(it.label)}</span>
               </div>`
        ).join('');

        this.el.contextMenu.style.display = 'flex';
        const mw = this.el.contextMenu.offsetWidth;
        const mh = this.el.contextMenu.offsetHeight;
        let left = x;
        let top = y;
        if (left + mw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - mw - 8);
        if (top + mh > window.innerHeight - 8) top = Math.max(8, window.innerHeight - mh - 8);
        this.el.contextMenu.style.left = `${left}px`;
        this.el.contextMenu.style.top = `${top}px`;
    }

    closeContextMenu() {
        if (this.el.contextMenu) {
            this.el.contextMenu.style.display = 'none';
            this.el.contextMenu.innerHTML = '';
        }
        this._contextActions = null;
    }

    toggleUpNext(songId) {
        const song = this.songs.find(s => s.id === songId);
        if (!song) return;
        if (this.getCurrentTrack()?.id === songId) {
            this.showToast('This song is already playing', 'fa-forward-step');
            return;
        }
        const existing = this.upNext.findIndex(s => s.id === songId);
        if (existing !== -1) {
            this.upNext.splice(existing, 1);
            this.showToast(`Removed from Up Next: ${song.title}`, 'fa-forward-step');
        } else {
            this.upNext.push(song);
            this.showToast(`Will play next: ${song.title}`, 'fa-forward-step');
        }
        this.updateQueueBadge();
        if (this.el.queuePanel && this.el.queuePanel.style.display !== 'none') this.renderQueue();
    }

    addToQueue(songId) {
        const song = this.songs.find(s => s.id === songId);
        if (!song) return;
        this.upNext.push(song);
        this.updateQueueBadge();
        if (this.el.queuePanel && this.el.queuePanel.style.display !== 'none') this.renderQueue();
        this.showToast(`Added to queue: ${song.title}`, 'fa-list-ol');
    }

    /* ======================= Queue panel ======================= */

    ensureShuffleOrder() {
        const base = (this.queue && this.queue.length) ? this.queue : this.songs;
        if (!base.length) return;
        const curSong = (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex])
            ? this.songs[this.currentTrackIndex]
            : null;
        this.shuffleManager.enabled = !!this.isShuffle;
        if (!this.shuffleManager.originalQueue.length) {
            this.shuffleManager.setQueue(base, curSong ? curSong.id : null);
        }
    }

    computeAutoNext(count) {
        const result = [];
        const used = new Set(this.upNext.map(s => s.id));
        const currentId = this.currentTrackIndex !== -1 ? this.songs[this.currentTrackIndex]?.id : null;
        if (currentId) used.add(currentId);

        const base = (this.queue && this.queue.length) ? this.queue : this.songs;
        if (!base.length) return result;

        // If forward history exists (user pressed Previous), show those songs first in Coming Up
        if (this._playForwardHistory && this._playForwardHistory.length) {
            for (let i = this._playForwardHistory.length - 1; i >= 0 && result.length < count; i--) {
                const id = this._playForwardHistory[i];
                if (!used.has(id)) {
                    const song = base.find(s => s.id === id) || this.songs.find(s => s.id === id);
                    if (song) {
                        result.push(song);
                        used.add(id);
                    }
                }
            }
        }

        if (result.length >= count) return result;

        this.ensureShuffleOrder();
        const needed = count - result.length;
        const upcoming = this.shuffleManager.peekUpcoming(needed, used);
        return result.concat(upcoming);
    }

    toggleQueuePanel() {
        if (this.el.queuePanel && this.el.queuePanel.style.display !== 'none') {
            this.closeQueuePanel();
        } else {
            this.openQueuePanel();
        }
    }

    openQueuePanel() {
        if (!this.el.queuePanel) return;
        this.el.queuePanel.style.display = 'flex';
        if (this.el.btnQueue) this.el.btnQueue.classList.add('active');
        this.renderQueue();
    }

    closeQueuePanel() {
        if (!this.el.queuePanel) return;
        this.el.queuePanel.style.display = 'none';
        if (this.el.btnQueue) this.el.btnQueue.classList.remove('active');
    }

    renderQueue() {
        if (!this.el.queueList) return;
        this.updateQueueBadge();

        // Update Now Playing Banner inside Queue
        const npEl = document.getElementById('queue-now-playing');
        const curSong = (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex]) ? this.songs[this.currentTrackIndex] : null;
        if (npEl) {
            if (curSong) {
                npEl.style.display = 'flex';
                npEl.innerHTML = `
                    ${curSong.coverArt
                        ? `<img src="${curSong.coverArt}" class="queue-cover" alt="">`
                        : `<div class="queue-cover queue-cover-ph"><i class="fa-solid fa-music"></i></div>`}
                    <div class="queue-row-meta">
                        <span class="queue-np-badge">Now Playing</span>
                        <div class="queue-row-title">${this.escapeHtml(curSong.title)}</div>
                        <div class="queue-row-artist">${this.escapeHtml(curSong.artist)}</div>
                    </div>`;
            } else {
                npEl.style.display = 'none';
            }
        }

        const qFilter = ((document.getElementById('queue-search-input')?.value) || '').trim().toLowerCase();
        const rawAutoList = this.computeAutoNext(15);
        const rawUpNextList = this.upNext;

        const totalAll = rawUpNextList.length + rawAutoList.length;
        const totalDur = [...rawUpNextList, ...rawAutoList].reduce((acc, s) => acc + (s.duration || 0), 0);
        if (this.el.queueCount) {
            this.el.queueCount.textContent = totalAll ? `${totalAll} songs · ${this.formatTime(totalDur)}` : '';
        }

        const matchesFilter = (s) => !qFilter ||
            (s.title || '').toLowerCase().includes(qFilter) ||
            (s.artist || '').toLowerCase().includes(qFilter);

        const upNextList = rawUpNextList.map((s, i) => ({ song: s, origIdx: i })).filter(x => matchesFilter(x.song));
        const autoList = rawAutoList.map((s, i) => ({ song: s, origIdx: i })).filter(x => matchesFilter(x.song));

        if (!upNextList.length && !autoList.length) {
            this.el.queueList.innerHTML = `
                <div class="tab-empty-msg" style="padding: 30px 10px;">
                    <i class="fa-solid fa-list-ol"></i>
                    <p>${qFilter ? 'No queued songs match your filter' : 'Nothing queued yet — right-click a song and choose "Play Next", or drag a song here'}</p>
                </div>
            `;
            return;
        }

        const rowHtml = (song, src, qidx, aidx) => `
            <div class="queue-row" draggable="true" data-src="${src}" ${src === 'queue' ? `data-qidx="${qidx}"` : `data-aidx="${aidx}"`}>
                <i class="fa-solid fa-grip-vertical queue-grip"></i>
                ${song.coverArt
                    ? `<img src="${song.coverArt}" class="queue-cover" alt="">`
                    : `<div class="queue-cover queue-cover-ph"><i class="fa-solid fa-music"></i></div>`}
                <div class="queue-row-meta">
                    <div class="queue-row-title">${this.escapeHtml(song.title)}</div>
                    <div class="queue-row-artist">${this.escapeHtml(song.artist)}</div>
                </div>
                <span class="queue-row-dur">${song.duration ? this.formatTime(song.duration) : '--:--'}</span>
                ${src === 'queue' ? '<button class="queue-remove"><i class="fa-solid fa-xmark"></i></button>' : ''}
            </div>`;

        let html = '';
        if (upNextList.length) {
            html += '<div class="queue-section-title"><i class="fa-solid fa-forward-step"></i> Up Next (Your Order)</div>';
            html += upNextList.map(x => rowHtml(x.song, 'queue', x.origIdx, -1)).join('');
        }
        if (autoList.length) {
            html += '<div class="queue-section-title"><i class="fa-solid fa-list-ol"></i> Coming Up</div>';
            html += autoList.map(x => rowHtml(x.song, 'auto', -1, x.origIdx)).join('');
        }

        this.el.queueList.innerHTML = html;
        if (this.el.queueCount) this.el.queueCount.textContent = upNextList.length ? `${upNextList.length} queued` : '';
    }

    updateQueueBadge() {
        if (!this.el.queueBadge) return;
        this.el.queueBadge.style.display = this.upNext.length ? 'inline-flex' : 'none';
        if (this.upNext.length) this.el.queueBadge.textContent = this.upNext.length;
    }

    updateSearchPlaceholder() {
        if (!this.el.searchInput) return;
        if (this._openPlaylistId !== null && this._openPlaylistId !== undefined) {
            this.el.searchInput.placeholder = 'Search in playlist...';
            return;
        }

        const tab = this.currentTab || 'songs';
        this.updateGlassViewHeader(tab);
        this._batchState = null;

        switch (tab) {
            case 'home': this.el.searchInput.placeholder = 'Search music, artists, albums...'; break;
            case 'songs': this.el.searchInput.placeholder = 'Search songs...'; break;
            case 'artists': this.el.searchInput.placeholder = 'Search artists...'; break;
            case 'albums': this.el.searchInput.placeholder = 'Search albums...'; break;
            case 'playlists': this.el.searchInput.placeholder = 'Search playlists...'; break;
            case 'favorites': this.el.searchInput.placeholder = 'Search favorites...'; break;
            case 'history': this.el.searchInput.placeholder = 'Search history...'; break;
            case 'download': this.el.searchInput.placeholder = 'Search library...'; break;
            default: this.el.searchInput.placeholder = 'Search...'; break;
        }
    }

    /* ======================= Main render ======================= */

    render() {
        this.el.totalSongsCount.textContent = this.songs.length;
        this.updateQueueBadge();
        this.updateSearchPlaceholder();

        const tab = this.currentTab || 'songs';

        if (tab === 'download') {
            this.el.emptyState.style.display = 'none';
            this.el.songsRowsList.style.display = 'flex';
            if (this.el.tableHeader) this.el.tableHeader.style.display = 'none';
            this.updateGlassViewHeader(tab);
            this._batchState = null;
            this.renderDownload();
            return;
        }

        if (!this.songs.length) {
            this.el.emptyState.style.display = 'flex';
            this.el.songsRowsList.style.display = 'none';
            if (this.el.tableHeader) this.el.tableHeader.style.display = 'none';
            return;
        }

        this.el.emptyState.style.display = 'none';
        this.el.songsRowsList.style.display = 'flex';

        if (this._openPlaylistId !== null && this._openPlaylistId !== undefined) {
            this.openPlaylist(this._openPlaylistId);
            return;
        }

        this.updateGlassViewHeader(tab);
        this._batchState = null;

        switch (tab) {
            case 'home': this.renderHome(); break;
            case 'artists': this.renderArtists(); break;
            case 'albums': this.renderAlbums(); break;
            case 'playlists': this.renderPlaylists(); break;
            case 'favorites': this.renderFavorites(); break;
            case 'history': this.renderHistory(); break;
            case 'download': this.renderDownload(); break;
            default: this.renderSongs(); break;
        }
    }

    getFilteredSongs() {
        const query = (this.el.searchInput.value || '').toLowerCase();
        let list = this.songs.filter(s =>
            (!query ||
                s.title.toLowerCase().includes(query) ||
                s.artist.toLowerCase().includes(query) ||
                s.album.toLowerCase().includes(query) ||
                (s.genre || '').toLowerCase().includes(query)) &&
            (this.genreFilter === 'all' || (s.genre || '') === this.genreFilter)
        );

        const dir = this.sortDir;
        switch (this.sortValue) {
            case 'title':
                list = list.slice().sort((a, b) => dir * a.title.localeCompare(b.title));
                break;
            case 'artist':
                list = list.slice().sort((a, b) => dir * a.artist.localeCompare(b.artist) || dir * a.title.localeCompare(b.title));
                break;
            case 'album':
                list = list.slice().sort((a, b) => dir * (a.album || '').localeCompare(b.album || '') || dir * a.title.localeCompare(b.title));
                break;
            case 'year':
                list = list.slice().sort((a, b) => dir * ((parseInt(a.year, 10) || 0) - (parseInt(b.year, 10) || 0)) || dir * a.title.localeCompare(b.title));
                break;
            case 'duration':
                list = list.slice().sort((a, b) => dir * ((a.duration || 0) - (b.duration || 0)));
                break;
            default: // added = file creation date (newest first by default)
                list = list.slice().sort((a, b) => dir * (((a.createdAt || a.dateAdded || 0)) - ((b.createdAt || b.dateAdded || 0))));
                break;
        }
        return list;
    }

    populateGenres() {
        const counts = new Map();
        this.songs.forEach(s => {
            const g = (s.genre || '').trim();
            if (g) counts.set(g, (counts.get(g) || 0) + 1);
        });
        const sorted = Array.from(counts.keys()).sort((a, b) => a.localeCompare(b));
        this._genreCounts = counts;
        this.el.genreSelect.innerHTML = '<option value="all">All Genres</option>' +
            sorted.map(g => `<option value="${this.escapeHtml(g)}">${this.escapeHtml(g)}</option>`).join('');
        if (this.genreFilter !== 'all' && !sorted.includes(this.genreFilter)) this.genreFilter = 'all';
        this.el.genreSelect.value = this.genreFilter;
        this.syncCustomDropdowns();
    }

    escapeHtml(str) {
        return window.MelosikUtils.escapeHtml(str);
    }

    highlightSearchText(text, query) {
        return window.MelosikUtils.highlightSearchText(text, query);
    }

    buildSongRowHtml(song, i) {
        const isCurrent = (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex] && this.songs[this.currentTrackIndex].id === song.id);
        const rawQuery = (this.el.searchInput && this.el.searchInput.value || '').trim();
        const qLower = rawQuery.toLowerCase();
        const artHtml = song.coverArt
            ? `<img src="${song.coverArt}" class="row-cover-art" alt="" loading="lazy" decoding="async">`
            : `<div class="row-cover-placeholder"><i class="fa-solid fa-music"></i></div>`;

        const titleHtml = this.highlightSearchText(song.title, rawQuery);
        const artistText = song.artist || 'Unknown Artist';
        const artistHtml = this.highlightSearchText(artistText, rawQuery);
        const albumHtml = this.highlightSearchText(song.album || '', rawQuery);
        const genreHtml = this.highlightSearchText(song.genre || '-', rawQuery);

        let metaBadgeHtml = '';
        if (qLower) {
            const titleHit = (song.title || '').toLowerCase().includes(qLower);
            const artistHit = (song.artist || '').toLowerCase().includes(qLower);
            if (!titleHit && !artistHit) {
                if ((song.album || '').toLowerCase().includes(qLower)) {
                    metaBadgeHtml = `<span class="row-search-meta-badge" title="Album: ${this.escapeHtml(song.album)}"><i class="fa-solid fa-compact-disc"></i><span class="row-search-meta-text">${albumHtml}</span></span>`;
                } else if ((song.genre || '').toLowerCase().includes(qLower)) {
                    metaBadgeHtml = `<span class="row-search-meta-badge" title="Genre: ${this.escapeHtml(song.genre)}"><i class="fa-solid fa-tag"></i><span class="row-search-meta-text">${genreHtml}</span></span>`;
                }
            }
        }

        return `
            <div class="song-card-row ${isCurrent ? 'playing' : ''}" data-index="${i}" onclick="app.playIndex(${i})">
                <div class="title-cell">
                    ${artHtml}
                    <div class="row-title-stack">
                        <div class="row-title-wrapper">
                            <span class="row-title-text ${isCurrent ? 'highlight-text' : ''}">${titleHtml}</span>
                        </div>
                        <div class="row-sub-line ${metaBadgeHtml ? 'has-meta-match' : ''}">
                            <span class="row-sub-artist">${artistHtml}</span>
                            ${metaBadgeHtml}
                        </div>
                    </div>
                </div>
                <div class="cell-text ${isCurrent ? 'highlight-text' : ''}">${artistHtml}</div>
                <div class="cell-text ${isCurrent ? 'highlight-text' : ''}">${albumHtml}</div>
                <div class="cell-text ${isCurrent ? 'highlight-text' : ''}">${this.escapeHtml(song.year || '')}</div>
                <div class="cell-text ${isCurrent ? 'highlight-text' : ''}">${song.duration ? this.formatTime(song.duration) : '--:--'}</div>
                <div class="col-actions-cell">
                    <button class="row-action-btn ${song.isFav ? 'active' : ''}" data-fav-id="${song.id}" title="Favorite" onclick="event.stopPropagation(); app.toggleFav(${song.id})">
                        <i class="fa-${song.isFav ? 'solid' : 'regular'} fa-heart"></i>
                    </button>
                    <button class="row-action-btn" title="Add to Playlist" onclick="event.stopPropagation(); app.openPlaylistPicker(${song.id})">
                        <i class="fa-solid fa-list-ul"></i>
                    </button>
                    <button class="row-action-btn danger" title="Remove from Library" onclick="event.stopPropagation(); app.removeSong(${song.id})">
                        <i class="fa-solid fa-trash-can"></i>
                    </button>
                </div>
                <div class="cell-text">${genreHtml}</div>
            </div>
        `;
    }

    renderSongsBatched(list) {
        const BATCH_SIZE = 40;
        this._batchState = { list, rendered: 0, batchSize: BATCH_SIZE };
        this.el.songsRowsList.innerHTML = '';
        if (this._songsScrollBox) this._songsScrollBox.scrollTop = 0;
        this.appendNextSongsBatch();
    }

    appendNextSongsBatch() {
        if (!this._batchState) return;
        const { list, rendered, batchSize } = this._batchState;
        if (rendered >= list.length) return;
        const end = Math.min(rendered + batchSize, list.length);
        let html = '';
        for (let i = rendered; i < end; i++) {
            html += this.buildSongRowHtml(list[i], i);
        }
        this._batchState.rendered = end;
        this.el.songsRowsList.insertAdjacentHTML('beforeend', html);
    }

    clearSearchFilter() {
        if (this.el.searchInput) this.el.searchInput.value = '';
        this.genreFilter = 'all';
        if (this.el.genreSelect) this.el.genreSelect.value = 'all';
        this.syncCustomDropdowns();
        this.render();
    }

    buildEmptySearchHtml(icon, title, subtitle, showClear = true) {
        return `
            <div class="tab-empty-msg">
                <i class="fa-solid ${icon}"></i>
                <div class="tab-empty-title">${title}</div>
                <p>${subtitle}</p>
                ${showClear ? `<button type="button" class="btn-clear-search-empty" onclick="app.clearSearchFilter()"><i class="fa-solid fa-xmark"></i><span>Clear Search</span></button>` : ''}
            </div>
        `;
    }

    renderSongs() {
        this.populateGenres();
        if (this.el.tableHeader) this.el.tableHeader.style.display = 'grid';
        const list = this.getFilteredSongs();
        this._viewList = list;

        if (!list.length) {
            this._batchState = null;
            const q = (this.el.searchInput?.value || '').trim();
            const sub = q
                ? `No songs matched <span class="tab-empty-query">"${this.escapeHtml(q)}"</span>. Try a different keyword.`
                : 'No songs match your current filters.';
            this.el.songsRowsList.innerHTML = this.buildEmptySearchHtml('fa-magnifying-glass', 'No Results Found', sub, !!q || this.genreFilter !== 'all');
            return;
        }

        this.renderSongsBatched(list);
    }

    renderFavorites() {
        this.populateGenres();
        if (this.el.tableHeader) this.el.tableHeader.style.display = 'grid';
        const query = (this.el.searchInput.value || '').trim().toLowerCase();
        let list = this.songs.filter(s =>
            s.isFav &&
            (!query ||
                s.title.toLowerCase().includes(query) ||
                s.artist.toLowerCase().includes(query) ||
                s.album.toLowerCase().includes(query) ||
                (s.genre || '').toLowerCase().includes(query)) &&
            (this.genreFilter === 'all' || (s.genre || '') === this.genreFilter)
        );

        const dir = this.sortDir;
        switch (this.sortValue) {
            case 'title':
                list = list.slice().sort((a, b) => dir * a.title.localeCompare(b.title));
                break;
            case 'artist':
                list = list.slice().sort((a, b) => dir * a.artist.localeCompare(b.artist) || dir * a.title.localeCompare(b.title));
                break;
            case 'duration':
                list = list.slice().sort((a, b) => dir * ((a.duration || 0) - (b.duration || 0)));
                break;
            case 'added':
            default:
                list = list.slice().sort((a, b) => dir * ((a.createdAt || a.dateAdded || 0) - (b.createdAt || b.dateAdded || 0)));
                break;
        }
        this._viewList = list;

        if (!list.length) {
            this._batchState = null;
            const hasFavs = this.songs.some(s => s.isFav);
            this.el.songsRowsList.innerHTML = `
                <div class="tab-empty-msg">
                    <i class="fa-solid fa-heart"></i>
                    <p>${hasFavs ? 'No favorite songs match your search or filter' : 'No favorite songs yet — click the heart icon on any song to add it here'}</p>
                </div>
            `;
            return;
        }

        this.renderSongsBatched(list);
    }

    renderHome() {
        if (this.el.tableHeader) this.el.tableHeader.style.display = 'none';

        const favCount = this.songs.filter(s => s.isFav).length;
        const artists = new Set(this.songs.map(s => s.artist || 'Unknown Artist')).size;
        const albums = new Set(this.songs.map(s => s.album || 'Unknown Album')).size;
        const totalDur = this.songs.reduce((acc, s) => acc + (s.duration || 0), 0);

        const continueSong = this.history.length ? this.songs.find(s => s.id === this.history[0].id) : null;
        const recent = this.songs.slice().sort((a, b) => (b.createdAt || b.dateAdded || 0) - (a.createdAt || a.dateAdded || 0)).slice(0, 6);

        const continueHtml = continueSong ? `
            <div class="home-card continue-card">
                <div class="home-card-title"><i class="fa-solid fa-play"></i> Continue Listening</div>
                <div class="continue-row" onclick="app.playById(${continueSong.id})">
                    ${continueSong.coverArt
                        ? `<img src="${continueSong.coverArt}" class="continue-cover" alt="">`
                        : `<div class="continue-cover continue-cover-ph"><i class="fa-solid fa-music"></i></div>`}
                    <div>
                        <div class="continue-title">${this.escapeHtml(continueSong.title)}</div>
                        <div class="continue-sub">${this.escapeHtml(continueSong.artist)}</div>
                    </div>
                </div>
            </div>` : '';

        const recentHtml = recent.map(s => `
            <div class="recent-row" onclick="app.playById(${s.id})">
                ${s.coverArt
                    ? `<img src="${s.coverArt}" class="recent-cover" alt="">`
                    : `<div class="recent-cover recent-cover-ph"><i class="fa-solid fa-music"></i></div>`}
                <div class="recent-meta">
                    <div class="recent-title">${this.escapeHtml(s.title)}</div>
                    <div class="recent-sub">${this.escapeHtml(s.artist)}</div>
                </div>
                ${s.duration ? `<span class="recent-dur">${this.formatTime(s.duration)}</span>` : ''}
            </div>`).join('');

        this._viewList = this.songs;

        this.el.songsRowsList.innerHTML = `
            <div class="home-dashboard">
                <div class="stat-grid">
                    <div class="stat-card"><i class="fa-solid fa-music"></i><div class="stat-num">${this.songs.length}</div><div class="stat-label">Songs</div></div>
                    <div class="stat-card"><i class="fa-solid fa-heart"></i><div class="stat-num">${favCount}</div><div class="stat-label">Favorites</div></div>
                    <div class="stat-card"><i class="fa-solid fa-user-group"></i><div class="stat-num">${artists}</div><div class="stat-label">Artists</div></div>
                    <div class="stat-card"><i class="fa-solid fa-compact-disc"></i><div class="stat-num">${albums}</div><div class="stat-label">Albums</div></div>
                    <div class="stat-card"><i class="fa-solid fa-clock"></i><div class="stat-num">${this.formatTime(totalDur)}</div><div class="stat-label">Total Time</div></div>
                </div>
                <div class="home-quick-actions">
                    <button class="pill-btn-shuffle" onclick="app.shuffleAll()"><i class="fa-solid fa-shuffle"></i><span>SHUFFLE ALL</span></button>
                    <button class="pill-icon-btn" onclick="app.chooseFolder()" title="Choose Music Folder"><i class="fa-solid fa-folder-plus"></i></button>
                </div>
                <div class="home-cards-row">
                    ${continueHtml}
                </div>
                <div class="home-card">
                    <div class="home-card-title"><i class="fa-solid fa-arrow-down-up-across-line"></i> Recently Added</div>
                    <div class="recent-list">
                        ${recentHtml || '<div class="tab-empty-msg"><p>No songs yet</p></div>'}
                    </div>
                </div>
            </div>
        `;
    }

    shuffleAll() {
        if (this.songs.length) {
            this.isShuffle = true;
            this.updateShuffleUI();
            this.playQueue(this.songs, Math.floor(Math.random() * this.songs.length));
        }
    }

    chooseFolder() {
        if (window.chrome && window.chrome.webview) {
            window.chrome.webview.postMessage("OPEN_FOLDER_PICKER");
        } else {
            this.el.folderInput.click();
        }
    }

    playById(id) {
        const idx = this.songs.findIndex(s => s.id === id);
        if (idx !== -1) this.playQueue(this.songs, idx);
    }

    renderArtists() {
        if (this.el.tableHeader) this.el.tableHeader.style.display = 'none';
        const query = (this.el.searchInput.value || '').trim().toLowerCase();
        const map = new Map();
        this.songs.forEach(s => {
            const key = (s.artist || 'Unknown Artist').trim();
            if (!map.has(key)) map.set(key, []);
            map.get(key).push(s);
        });
        const artists = Array.from(map.entries())
            .filter(([name]) => !query || name.toLowerCase().includes(query))
            .sort((a, b) => a[0].localeCompare(b[0]));
        this._viewList = this.songs;

        if (!artists.length) {
            this.el.songsRowsList.innerHTML = `
                <div class="tab-empty-msg">
                    <i class="fa-solid fa-user-group"></i>
                    <p>${query ? 'No artists match your search' : 'No artists found'}</p>
                </div>
            `;
            return;
        }

        this.el.songsRowsList.innerHTML = `
            <div class="tab-grid">
                ${artists.map(([name, list]) => {
                    const total = list.reduce((acc, s) => acc + (s.duration || 0), 0);
                    const cover = list.find(s => s.coverArt);
                    return `
                        <div class="group-card" onclick="app.playQueueFromView('${encodeURIComponent(name)}')">
                            ${cover
                                ? `<img src="${cover.coverArt}" class="group-cover" alt="">`
                                : `<div class="group-cover group-cover-ph"><span>${this.escapeHtml(name.charAt(0).toUpperCase())}</span></div>`}
                            <div class="group-name">${this.escapeHtml(name)}</div>
                            <div class="group-sub">${list.length} song${list.length > 1 ? 's' : ''} · ${this.formatTime(total)}</div>
                        </div>
                    `;
                }).join('')}
            </div>
        `;
    }

    playQueueFromView(encodedName) {
        const name = decodeURIComponent(encodedName);
        const list = this.songs.filter(s => (s.artist || 'Unknown Artist').trim() === name);
        if (list.length) this.playQueue(list, 0);
    }

    renderAlbums() {
        if (this.el.tableHeader) this.el.tableHeader.style.display = 'none';
        const query = (this.el.searchInput.value || '').trim().toLowerCase();
        const map = new Map();
        this.songs.forEach(s => {
            const key = (s.album || 'Unknown Album').trim();
            if (!map.has(key)) map.set(key, []);
            map.get(key).push(s);
        });
        const albums = Array.from(map.entries())
            .filter(([name, list]) => !query || name.toLowerCase().includes(query) || (list[0] && (list[0].artist || '').toLowerCase().includes(query)))
            .sort((a, b) => a[0].localeCompare(b[0]));

        if (!albums.length) {
            this.el.songsRowsList.innerHTML = `
                <div class="tab-empty-msg">
                    <i class="fa-solid fa-compact-disc"></i>
                    <p>${query ? 'No albums match your search' : 'No albums found'}</p>
                </div>
            `;
            return;
        }

        this.el.songsRowsList.innerHTML = `
            <div class="tab-grid">
                ${albums.map(([name, list]) => {
                    const cover = list.find(s => s.coverArt);
                    const artist = list[0] ? list[0].artist : '';
                    const total = list.reduce((acc, s) => acc + (s.duration || 0), 0);
                    return `
                        <div class="group-card" onclick="app.playAlbumFromView('${encodeURIComponent(name)}')">
                            ${cover
                                ? `<img src="${cover.coverArt}" class="group-cover" alt="">`
                                : `<div class="group-cover group-cover-ph"><i class="fa-solid fa-compact-disc"></i></div>`}
                            <div class="group-name">${this.escapeHtml(name)}</div>
                            <div class="group-sub">${this.escapeHtml(artist)} · ${list.length} song${list.length > 1 ? 's' : ''} · ${this.formatTime(total)}</div>
                        </div>
                    `;
                }).join('')}
            </div>
        `;
    }

    playAlbumFromView(encodedName) {
        const name = decodeURIComponent(encodedName);
        const list = this.songs.filter(s => (s.album || 'Unknown Album').trim() === name);
        if (list.length) this.playQueue(list, 0);
    }

    async renderPlaylists() {
        if (this.el.tableHeader) this.el.tableHeader.style.display = 'none';
        const query = (this.el.searchInput.value || '').trim().toLowerCase();
        const playlists = await this.getPlaylistsFromDB();
        const filtered = playlists.filter(pl => !query || pl.name.toLowerCase().includes(query));

        const cards = filtered.map(pl => {
            const validSongs = this.getPlaylistSongs(pl);
            const coverHtml = pl.coverArt
                ? `<img src="${pl.coverArt}" class="playlist-cover-img" alt="">`
                : `<i class="fa-solid fa-list-ul"></i>`;
            return `
                <div class="playlist-card">
                    <div class="playlist-cover" onclick="app.openPlaylist(${pl.id})">
                        ${coverHtml}
                        <span class="playlist-count">${validSongs.length}</span>
                    </div>
                    <div class="playlist-name" onclick="app.openPlaylist(${pl.id})">${this.escapeHtml(pl.name)}</div>
                    <div class="playlist-actions">
                        <button class="row-action-btn" title="Play" onclick="app.playPlaylist(${pl.id})"><i class="fa-solid fa-play"></i></button>
                        <button class="row-action-btn" title="Open Playlist" onclick="app.openPlaylist(${pl.id})"><i class="fa-solid fa-folder-open"></i></button>
                        <button class="row-action-btn" title="Edit Playlist" onclick="app.openEditPlaylist(${pl.id})"><i class="fa-solid fa-pen"></i></button>
                        <button class="row-action-btn danger" title="Delete Playlist" onclick="app.deletePlaylist(${pl.id})"><i class="fa-solid fa-trash-can"></i></button>
                    </div>
                </div>
            `;
        }).join('');

        this.el.songsRowsList.innerHTML = `
            <div class="playlists-section">
                <div class="new-playlist-row wide">
                    <input type="text" id="new-playlist-input" placeholder="New playlist name...">
                    <button class="btn-primary-sm" id="btn-new-playlist" disabled><i class="fa-solid fa-plus"></i> Create Playlist</button>
                </div>
                <div class="tab-grid">
                    ${cards || '<div class="tab-empty-msg"><i class="fa-solid fa-list-ul"></i><p>' + (query ? 'No playlists match your search' : 'No playlists yet — create your first one above') + '</p></div>'}
                </div>
            </div>
        `;

        const newInput = document.getElementById('new-playlist-input');
        const newBtn = document.getElementById('btn-new-playlist');
        const syncCreateBtn = () => {
            newBtn.disabled = !(newInput.value || '').trim();
        };
        syncCreateBtn();
        newInput.addEventListener('input', syncCreateBtn);
        const create = async () => {
            const name = (newInput.value || '').trim();
            if (!name) return;
            await this.savePlaylistToDB({ name, songIds: [], songPaths: [] });
            newInput.value = '';
            syncCreateBtn();
            this.render();
            this.showToast(`Playlist "${name}" created`, 'fa-list-ul');
        };
        newBtn.addEventListener('click', create);
        newInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
    }

    // Resolve a playlist's songs by file path (stable across rescans/restarts),
    // falling back to song ids for legacy playlists
    getPlaylistSongs(pl) {
        if (!pl) return [];
        const paths = new Set((pl.songPaths || []).map(p => String(p)));
        const ids = new Set((pl.songIds || []).map(id => id));
        return this.songs.filter(s => paths.has(String(s.filePath || s.fileUrl)) || ids.has(s.id));
    }

    playPlaylist(id) {
        this.getPlaylistsFromDB().then(playlists => {
            const pl = playlists.find(p => p.id === id);
            if (!pl) return;
            const list = this.getPlaylistSongs(pl);
            if (list.length) this.playQueue(list, 0);
            else this.showToast('Playlist is empty', 'fa-list-ul');
        });
    }

    async openPlaylist(id) {
        const playlists = await this.getPlaylistsFromDB();
        const pl = playlists.find(p => p.id === id);
        if (!pl) return;
        this._openPlaylistId = id;
        this.updateSearchPlaceholder();
        const allList = this.getPlaylistSongs(pl);
        const query = (this.el.searchInput.value || '').trim().toLowerCase();
        const list = allList.filter(s =>
            !query ||
            s.title.toLowerCase().includes(query) ||
            s.artist.toLowerCase().includes(query) ||
            (s.album || '').toLowerCase().includes(query)
        );
        this._viewList = list;
        if (this.el.tableHeader) this.el.tableHeader.style.display = 'none';

        const currentId = this.getCurrentTrack()?.id ?? null;
        const rows = list.length ? list.map((song, i) => {
            const isCurrent = currentId !== null && currentId === song.id;
            return `
                <div class="song-card-row ${isCurrent ? 'playing' : ''}" data-index="${i}" onclick="app.playIndex(${i})">
                    <div class="title-cell">
                        ${song.coverArt
                            ? `<img src="${song.coverArt}" class="row-cover-art" alt="">`
                            : `<div class="row-cover-placeholder"><i class="fa-solid fa-music"></i></div>`}
                        <div class="row-title-wrapper">
                            <span class="row-title-text ${isCurrent ? 'highlight-text' : ''}">${this.escapeHtml(song.title)}</span>
                        </div>
                    </div>
                    <div class="cell-text ${isCurrent ? 'highlight-text' : ''}">${this.escapeHtml(song.artist)}</div>
                    <div class="cell-text">${this.escapeHtml(song.album)}</div>
                    <div class="cell-text">${this.escapeHtml(song.year || '')}</div>
                    <div class="cell-text">${song.duration ? this.formatTime(song.duration) : '--:--'}</div>
                    <div class="col-actions-cell">
                        <button class="row-action-btn danger" title="Remove from Playlist" onclick="event.stopPropagation(); app.removeFromPlaylist(${pl.id}, ${song.id})"><i class="fa-solid fa-xmark"></i></button>
                    </div>
                    <div class="cell-text"></div>
                </div>`;
        }).join('') : `<div class="tab-empty-msg"><i class="fa-solid fa-list-ul"></i><p>${query ? 'No songs in this playlist match your search' : 'This playlist is empty — click the playlist button on any song to add it here'}</p></div>`;

        this.el.songsRowsList.innerHTML = `
            <div class="playlist-detail">
                <div class="playlist-detail-header">
                    <button class="btn-secondary-sm" onclick="app.backToPlaylists()"><i class="fa-solid fa-arrow-left"></i> Back</button>
                    <div class="playlist-detail-info">
                        <h2>${this.escapeHtml(pl.name)}</h2>
                        <span>${allList.length} song${allList.length === 1 ? '' : 's'}</span>
                    </div>
                    <button class="btn-primary-sm" onclick="app.playPlaylist(${pl.id})"><i class="fa-solid fa-play"></i> Play All</button>
                </div>
                ${rows}
            </div>
        `;
    }

    backToPlaylists() {
        this._openPlaylistId = null;
        this.el.searchInput.value = '';
        this.render();
    }

    openEditPlaylist(id) {
        this._editingPlaylistId = id;
        this._editPlaylistCoverData = null;
        this.getPlaylistsFromDB().then(playlists => {
            const pl = playlists.find(p => p.id === id);
            if (!pl) return;
            this.el.editPlaylistName.value = pl.name || '';
            this._editPlaylistCoverData = pl.coverArt || null;
            this.updateEditPlaylistCoverPreview();
            this.el.editPlaylistModal.style.display = 'flex';
        });
    }

    closeEditPlaylist() {
        this.el.editPlaylistModal.style.display = 'none';
        this._editingPlaylistId = null;
        this._editPlaylistCoverData = null;
        if (this.el.editPlaylistCoverInput) this.el.editPlaylistCoverInput.value = '';
    }

    updateEditPlaylistCoverPreview() {
        const preview = this.el.editPlaylistCoverPreview;
        if (!preview) return;
        if (this._editPlaylistCoverData) {
            preview.innerHTML = `<img src="${this._editPlaylistCoverData}" alt="">`;
            if (this.el.btnEditPlaylistRemoveCover) this.el.btnEditPlaylistRemoveCover.style.display = 'inline-flex';
        } else {
            preview.innerHTML = '<i class="fa-solid fa-list-ul"></i>';
            if (this.el.btnEditPlaylistRemoveCover) this.el.btnEditPlaylistRemoveCover.style.display = 'none';
        }
    }

    async saveEditPlaylist() {
        const name = (this.el.editPlaylistName.value || '').trim();
        if (!name) return;
        const playlists = await this.getPlaylistsFromDB();
        const pl = playlists.find(p => p.id === this._editingPlaylistId);
        if (!pl) return;
        pl.name = name;
        pl.coverArt = this._editPlaylistCoverData || null;
        await this.savePlaylistToDB(pl);
        this.closeEditPlaylist();
        this.render();
        this.showToast('Playlist updated', 'fa-pen-to-square');
    }

    async removeFromPlaylist(playlistId, songId) {
        const playlists = await this.getPlaylistsFromDB();
        const pl = playlists.find(p => p.id === playlistId);
        if (!pl) return;
        const song = this.songs.find(s => s.id === songId);
        const key = song && (song.filePath || song.fileUrl);
        if (key && pl.songPaths) pl.songPaths = pl.songPaths.filter(p => p !== key);
        pl.songIds = (pl.songIds || []).filter(id => id !== songId);
        await this.savePlaylistToDB(pl);
        this.openPlaylist(playlistId);
        this.showToast(`Removed from "${pl.name}"`, 'fa-list-ul');
    }

    async deletePlaylist(id) {
        const playlists = await this.getPlaylistsFromDB();
        const pl = playlists.find(p => p.id === id);
        if (!pl) return;

        const modal = document.getElementById('delete-playlist-modal');
        const nameEl = document.getElementById('delete-playlist-name');
        const metaEl = document.getElementById('delete-playlist-meta');
        const cancelBtn = document.getElementById('btn-cancel-delete-playlist');
        const confirmBtn = document.getElementById('btn-confirm-delete-playlist');

        if (!modal || !confirmBtn || !cancelBtn) {
            await this.deletePlaylistFromDB(id);
            this.render();
            return;
        }

        const songCount = this.getPlaylistSongs(pl).length;
        if (nameEl) nameEl.textContent = pl.name || 'Untitled Playlist';
        if (metaEl) metaEl.textContent = `${songCount} song${songCount === 1 ? '' : 's'}`;

        const closeModal = () => {
            modal.style.display = 'none';
            document.removeEventListener('keydown', onKey);
        };
        const onKey = (e) => {
            if (e.key === 'Escape') closeModal();
        };

        cancelBtn.onclick = closeModal;
        modal.onclick = (e) => { if (e.target === modal) closeModal(); };
        confirmBtn.onclick = async () => {
            closeModal();
            await this.deletePlaylistFromDB(id);
            if (this._openPlaylistId === id) this._openPlaylistId = null;
            this.render();
        };

        document.addEventListener('keydown', onKey);
        modal.style.display = 'flex';
    }

    renderHistory() {
        if (this.el.tableHeader) this.el.tableHeader.style.display = 'none';

        const rawQuery = (this.el.searchInput.value || '').trim();
        const query = rawQuery.toLowerCase();
        const histSongs = this.history
            .map(h => { const s = this.resolveHistorySong(h); return s ? { song: s, t: h.t } : null; })
            .filter(Boolean)
            .filter(({ song }) =>
                !query ||
                song.title.toLowerCase().includes(query) ||
                song.artist.toLowerCase().includes(query) ||
                (song.album || '').toLowerCase().includes(query)
            )
            .slice(0, 100);
        this._viewList = histSongs.map(h => h.song);

        if (!histSongs.length) {
            this.el.songsRowsList.innerHTML = `
                <div class="tab-empty-msg">
                    <i class="fa-solid fa-clock-rotate-left"></i>
                    <p>${query ? 'No history matches your search' : 'Nothing played yet — start listening and your history will appear here'}</p>
                </div>
            `;
            return;
        }

        const currentId = this.getCurrentTrack()?.id ?? null;
        this.el.songsRowsList.innerHTML = histSongs.map(({ song, t }, i) => {
            const isCurrent = currentId !== null && currentId === song.id;
            const artHtml = song.coverArt
                ? `<img src="${song.coverArt}" class="row-cover-art" alt="">`
                : `<div class="row-cover-placeholder"><i class="fa-solid fa-music"></i></div>`;
            const titleHtml = rawQuery ? this.highlightSearchText(song.title, rawQuery) : this.escapeHtml(song.title);
            const artistHtml = rawQuery ? this.highlightSearchText(song.artist || 'Unknown Artist', rawQuery) : this.escapeHtml(song.artist || 'Unknown Artist');
            return `
                <div class="song-card-row ${isCurrent ? 'playing' : ''}" data-index="${i}" onclick="app.playIndex(${i})">
                    <div class="title-cell">
                        ${artHtml}
                        <div class="row-title-stack">
                            <div class="row-title-wrapper">
                                <span class="row-title-text ${isCurrent ? 'highlight-text' : ''}">${titleHtml}</span>
                            </div>
                            <div class="row-sub-line">
                                <span class="row-sub-artist">${artistHtml}</span>
                            </div>
                        </div>
                    </div>
                    <div class="cell-text ${isCurrent ? 'highlight-text' : ''}">${artistHtml}</div>
                    <div class="cell-text">${this.escapeHtml(song.album)}</div>
                    <div class="cell-text">${this.formatTimeAgo(t)}</div>
                    <div class="cell-text">${song.duration ? this.formatTime(song.duration) : '--:--'}</div>
                    <div class="col-actions-cell">
                        <button class="row-action-btn ${song.isFav ? 'active' : ''}" data-fav-id="${song.id}" title="Favorite" onclick="event.stopPropagation(); app.toggleFav(${song.id})">
                            <i class="fa-${song.isFav ? 'solid' : 'regular'} fa-heart"></i>
                        </button>
                    </div>
                    <div class="cell-text"></div>
                </div>
            `;
        }).join('');
    }

    /* ======================= Download (YouTube / Spotify) ======================= */

    _detectDownloadSource(url) {
        const u = (url || '').trim().toLowerCase();
        if (!u) return null;
        if (u.includes('youtube.com/') || u.includes('youtu.be/') || u.includes('music.youtube.com/')) return 'youtube';
        if (u.includes('open.spotify.com/') || u.includes('spotify.com/')) return 'spotify';
        return null;
    }

    renderDownload() {
        if (this.el.tableHeader) this.el.tableHeader.style.display = 'none';
        if (!this._downloadState) {
            this._downloadState = {
                busy: false,
                percent: 0,
                statusText: '',
                statusType: '',
                lastUrl: '',
                format: localStorage.getItem('melosik_dl_format') || 'mp3',
                history: [],
                secretUnlocked: false,
                secretClicks: 0,
                secretLastClick: 0,
                importUrl: localStorage.getItem('melosik_import_url') || '',
                importSkipExisting: true,
                importBusy: false,
                importPercent: 0,
                importStatusText: '',
                importStatusType: ''
            };
        }
        const st = this._downloadState;
        const folderPath = this.currentFolderPath || localStorage.getItem('melosik_folder_path') || '';
        const src = this._detectDownloadSource(st.lastUrl);
        const validImportUrl = /^https?:\/\/.+/i.test((st.importUrl || '').trim());

        const historyHtml = st.history.length
            ? st.history.map(item => `
                <div class="download-history-item">
                    <div class="download-history-meta">
                        <div class="download-history-title">${this.escapeHtml(item.title || item.fileName || 'Downloaded Track')}</div>
                        <div class="download-history-sub">${this.escapeHtml(item.source === 'spotify' ? 'Spotify' : 'YouTube')} · ${this.escapeHtml(item.timeStr || '')}</div>
                    </div>
                    ${item.filePath ? `<button type="button" class="btn-secondary-sm" onclick="app.playDownloadedTrack('${encodeURIComponent(item.filePath)}')"><i class="fa-solid fa-play"></i> Play</button>` : ''}
                </div>
            `).join('')
            : '<div class="tab-empty-msg" style="padding: 18px 0;"><i class="fa-solid fa-cloud-arrow-down"></i><p>Downloaded songs will appear here and are added automatically to your library</p></div>';

        const secretImportHtml = st.secretUnlocked ? `
                <div class="download-import-card" id="dl-secret-import-card">
                    <div class="download-card-head">
                        <div class="download-card-title">
                            <i class="fa-solid fa-file-import"></i>
                            <span>Import Shared Library</span>
                            <span class="download-import-badge"><i class="fa-solid fa-key"></i> Secret</span>
                        </div>
                        <button type="button" class="icon-btn-sm" id="btn-hide-secret-import" title="Hide Import Panel" aria-label="Hide Import Panel">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </div>

                    <div class="download-input-row">
                        <div class="download-url-wrap">
                            <i class="fa-solid fa-server"></i>
                            <input type="url" id="dl-import-url-input" placeholder="http://waleed-top.duckdns.org:8765/" value="${this.escapeHtml(st.importUrl)}" ${st.importBusy ? 'disabled' : ''}>
                        </div>
                        ${st.importBusy
                            ? `<button type="button" class="btn-danger-solid download-submit-btn" id="btn-cancel-import"><i class="fa-solid fa-stop"></i><span>Stop</span></button>`
                            : `<button type="button" class="btn-primary-sm download-submit-btn" id="btn-start-import" ${!validImportUrl || !folderPath ? 'disabled' : ''}><i class="fa-solid fa-download"></i><span>Import All</span></button>`}
                    </div>

                    <div class="download-import-options">
                        <label class="download-import-check">
                            <input type="checkbox" id="dl-import-skip-existing" ${st.importSkipExisting ? 'checked' : ''} ${st.importBusy ? 'disabled' : ''}>
                            <span>Skip files already in your music folder</span>
                        </label>
                        <span>Downloads audio + lyrics (.lrc / .txt)</span>
                    </div>

                    <div class="download-status-box ${st.importStatusType === 'error' ? 'is-error' : (st.importStatusType === 'success' ? 'is-success' : '')}" id="dl-import-status-box" style="display: ${st.importStatusText ? 'flex' : 'none'};">
                        <div class="download-status-top">
                            <span id="dl-import-status-text">${this.escapeHtml(st.importStatusText)}</span>
                            <span id="dl-import-status-pct">${st.importBusy || st.importPercent > 0 ? `${Math.round(st.importPercent)}%` : ''}</span>
                        </div>
                        <div class="download-progress-track">
                            <div class="download-progress-fill" id="dl-import-progress-fill" style="width: ${Math.max(0, Math.min(100, st.importPercent))}%;"></div>
                        </div>
                    </div>
                </div>
        ` : '';

        this.el.songsRowsList.innerHTML = `
            <div class="download-page">
                <div class="download-hero-card">
                    <div class="download-card-head">
                        <div class="download-card-title dl-secret-trigger" id="dl-secret-trigger">
                            <i class="fa-solid fa-cloud-arrow-down"></i>
                            <span>Download Audio Track</span>
                        </div>
                        <div class="download-source-badges">
                            <span class="dl-source-pill ${src === 'youtube' ? 'active-yt' : ''}" id="dl-pill-yt">
                                <i class="fa-brands fa-youtube"></i> YouTube
                            </span>
                            <span class="dl-source-pill ${src === 'spotify' ? 'active-sp' : ''}" id="dl-pill-sp">
                                <i class="fa-brands fa-spotify"></i> Spotify
                            </span>
                        </div>
                    </div>

                    <div class="download-input-row">
                        <div class="download-url-wrap">
                            <i class="fa-solid fa-link"></i>
                            <input type="url" id="dl-url-input" placeholder="Paste a YouTube or Spotify song URL..." value="${this.escapeHtml(st.lastUrl)}" ${st.busy ? 'disabled' : ''}>
                        </div>
                        <select id="dl-format-select" class="download-format-select" ${st.busy ? 'disabled' : ''}>
                            <option value="mp3" ${st.format === 'mp3' ? 'selected' : ''}>MP3</option>
                            <option value="m4a" ${st.format === 'm4a' ? 'selected' : ''}>M4A</option>
                            <option value="flac" ${st.format === 'flac' ? 'selected' : ''}>FLAC</option>
                        </select>
                        <button type="button" class="btn-primary-sm download-submit-btn" id="btn-start-download" ${st.busy || !src || !folderPath ? 'disabled' : ''}>
                            <i class="fa-solid ${st.busy ? 'fa-spinner fa-spin' : 'fa-download'}"></i>
                            <span>${st.busy ? 'Downloading...' : 'Download'}</span>
                        </button>
                    </div>

                    <div class="download-folder-bar">
                        <div class="download-folder-path">
                            <i class="fa-solid fa-folder-open"></i>
                            <span>${folderPath ? this.escapeHtml(folderPath) : 'No music folder selected yet'}</span>
                        </div>
                        <button type="button" class="btn-secondary-sm" id="btn-dl-choose-folder">
                            <i class="fa-solid fa-folder-plus"></i> ${folderPath ? 'Change Folder' : 'Choose Folder'}
                        </button>
                    </div>

                    <div class="download-status-box ${st.statusType === 'error' ? 'is-error' : (st.statusType === 'success' ? 'is-success' : '')}" id="dl-status-box" style="display: ${st.statusText ? 'flex' : 'none'};">
                        <div class="download-status-top">
                            <span id="dl-status-text">${this.escapeHtml(st.statusText)}</span>
                            <span id="dl-status-pct">${st.busy || st.percent > 0 ? `${Math.round(st.percent)}%` : ''}</span>
                        </div>
                        <div class="download-progress-track">
                            <div class="download-progress-fill" id="dl-progress-fill" style="width: ${Math.max(0, Math.min(100, st.percent))}%;"></div>
                        </div>
                    </div>
                </div>

                ${secretImportHtml}

                <div class="download-history-card">
                    <div class="download-card-head">
                        <div class="download-card-title">
                            <i class="fa-solid fa-clock-rotate-left"></i>
                            <span>Recent Downloads</span>
                        </div>
                    </div>
                    <div class="download-history-list">${historyHtml}</div>
                </div>
            </div>
        `;

        const secretTrigger = document.getElementById('dl-secret-trigger');
        if (secretTrigger) {
            secretTrigger.addEventListener('click', () => {
                const now = Date.now();
                if (now - st.secretLastClick > 2500) st.secretClicks = 0;
                st.secretLastClick = now;
                st.secretClicks += 1;
                if (st.secretClicks >= 5) {
                    st.secretClicks = 0;
                    st.secretUnlocked = !st.secretUnlocked;
                    this.renderDownload();
                }
            });
        }

        const hideSecretBtn = document.getElementById('btn-hide-secret-import');
        if (hideSecretBtn) {
            hideSecretBtn.addEventListener('click', () => {
                st.secretUnlocked = false;
                this.renderDownload();
            });
        }

        const importUrlInput = document.getElementById('dl-import-url-input');
        const importSkipChk = document.getElementById('dl-import-skip-existing');
        const startImportBtn = document.getElementById('btn-start-import');
        const cancelImportBtn = document.getElementById('btn-cancel-import');

        if (importUrlInput && startImportBtn) {
            const syncImportBtn = () => {
                st.importUrl = (importUrlInput.value || '').trim();
                const ok = /^https?:\/\/.+/i.test(st.importUrl);
                const curFolder = this.currentFolderPath || localStorage.getItem('melosik_folder_path') || '';
                startImportBtn.disabled = st.importBusy || !ok || !curFolder;
            };
            importUrlInput.addEventListener('input', syncImportBtn);
            importUrlInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !startImportBtn.disabled) this.startLibraryImport();
            });
        }
        if (importSkipChk) {
            importSkipChk.addEventListener('change', () => {
                st.importSkipExisting = !!importSkipChk.checked;
            });
        }
        if (startImportBtn) startImportBtn.addEventListener('click', () => this.startLibraryImport());
        if (cancelImportBtn) cancelImportBtn.addEventListener('click', () => this.cancelLibraryImport());

        const urlInput = document.getElementById('dl-url-input');
        const fmtSelect = document.getElementById('dl-format-select');
        const dlBtn = document.getElementById('btn-start-download');
        const folderBtn = document.getElementById('btn-dl-choose-folder');
        const pillYt = document.getElementById('dl-pill-yt');
        const pillSp = document.getElementById('dl-pill-sp');

        const syncDlUI = () => {
            const val = (urlInput.value || '').trim();
            st.lastUrl = val;
            const detected = this._detectDownloadSource(val);
            if (pillYt) pillYt.classList.toggle('active-yt', detected === 'youtube');
            if (pillSp) pillSp.classList.toggle('active-sp', detected === 'spotify');
            const curFolder = this.currentFolderPath || localStorage.getItem('melosik_folder_path') || '';
            dlBtn.disabled = st.busy || !detected || !curFolder;
        };

        if (urlInput) {
            urlInput.addEventListener('input', syncDlUI);
            urlInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !dlBtn.disabled) this.startTrackDownload();
            });
        }
        if (fmtSelect) {
            fmtSelect.addEventListener('change', () => {
                st.format = fmtSelect.value;
                try { localStorage.setItem('melosik_dl_format', st.format); } catch { }
            });
        }
        if (dlBtn) dlBtn.addEventListener('click', () => this.startTrackDownload());
        if (folderBtn) folderBtn.addEventListener('click', () => this.chooseFolder());
    }

    startTrackDownload() {
        if (!this._downloadState || this._downloadState.busy) return;
        const url = (this._downloadState.lastUrl || '').trim();
        const source = this._detectDownloadSource(url);
        const folderPath = this.currentFolderPath || localStorage.getItem('melosik_folder_path') || '';
        if (!source || !folderPath) return;

        if (!(window.chrome && window.chrome.webview)) {
            this._downloadState.statusType = 'error';
            this._downloadState.statusText = 'Download requires the Windows desktop app.';
            this.renderDownload();
            return;
        }

        this._downloadState.busy = true;
        this._downloadState.percent = 4;
        this._downloadState.statusType = '';
        this._downloadState.statusText = source === 'spotify'
            ? 'Resolving Spotify track and starting download...'
            : 'Fetching YouTube audio stream...';
        this.renderDownload();

        window.chrome.webview.postMessage(JSON.stringify({
            type: 'DOWNLOAD_TRACK',
            url,
            source,
            format: this._downloadState.format || 'mp3',
            folderPath
        }));
    }

    handleDownloadProgress(data) {
        if (!this._downloadState) return;
        this._downloadState.busy = true;
        if (typeof data.percent === 'number' && isFinite(data.percent)) {
            this._downloadState.percent = Math.max(0, Math.min(100, data.percent));
        }
        if (data.message) this._downloadState.statusText = data.message;
        this._downloadState.statusType = '';

        const box = document.getElementById('dl-status-box');
        const txt = document.getElementById('dl-status-text');
        const pct = document.getElementById('dl-status-pct');
        const fill = document.getElementById('dl-progress-fill');
        if (box) {
            box.style.display = 'flex';
            box.classList.remove('is-error', 'is-success');
        }
        if (txt) txt.textContent = this._downloadState.statusText;
        if (pct) pct.textContent = `${Math.round(this._downloadState.percent)}%`;
        if (fill) fill.style.width = `${this._downloadState.percent}%`;
    }

    handleDownloadComplete(data) {
        if (!this._downloadState) return;
        this._downloadState.busy = false;
        this._downloadState.percent = 100;
        this._downloadState.statusType = 'success';
        this._downloadState.statusText = `Saved to your music folder: ${data.title || data.fileName || 'Track'}`;
        this._downloadState.lastUrl = '';
        this._downloadState.history.unshift({
            title: data.title || data.fileName || 'Downloaded Track',
            fileName: data.fileName || '',
            filePath: data.filePath || '',
            source: data.source || 'youtube',
            timeStr: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        });
        if (this._downloadState.history.length > 20) this._downloadState.history.length = 20;
        if (this.currentTab === 'download') this.renderDownload();
    }

    handleDownloadError(data) {
        if (!this._downloadState) return;
        this._downloadState.busy = false;
        this._downloadState.statusType = 'error';
        this._downloadState.statusText = data.message || 'Download failed. Please check the URL and try again.';
        if (this.currentTab === 'download') this.renderDownload();
    }

    playDownloadedTrack(encodedPath) {
        const target = decodeURIComponent(encodedPath || '').trim().toLowerCase().replace(/\\/g, '/');
        if (!target) return;
        const idx = this.songs.findIndex(s => s.filePath && s.filePath.trim().toLowerCase().replace(/\\/g, '/') === target);
        if (idx !== -1) {
            this.playQueue(this.songs, idx);
        }
    }

    startLibraryImport() {
        if (!this._downloadState || this._downloadState.importBusy) return;
        const url = (this._downloadState.importUrl || '').trim();
        const folderPath = this.currentFolderPath || localStorage.getItem('melosik_folder_path') || '';
        if (!/^https?:\/\/.+/i.test(url) || !folderPath) return;

        try { localStorage.setItem('melosik_import_url', url); } catch { }

        if (!(window.chrome && window.chrome.webview)) {
            this._downloadState.importStatusType = 'error';
            this._downloadState.importStatusText = 'Library import requires the Windows desktop app.';
            this.renderDownload();
            return;
        }

        this._downloadState.importBusy = true;
        this._downloadState.importPercent = 2;
        this._downloadState.importStatusType = '';
        this._downloadState.importStatusText = 'Connecting to share server...';
        this.renderDownload();

        window.chrome.webview.postMessage(JSON.stringify({
            type: 'IMPORT_FROM_SHARE',
            url,
            folderPath,
            skipExisting: !!this._downloadState.importSkipExisting
        }));
    }

    cancelLibraryImport() {
        if (window.chrome && window.chrome.webview) {
            window.chrome.webview.postMessage(JSON.stringify({ type: 'CANCEL_IMPORT_SHARE' }));
        }
    }

    handleImportProgress(data) {
        if (!this._downloadState) return;
        this._downloadState.importBusy = true;
        if (typeof data.percent === 'number' && isFinite(data.percent)) {
            this._downloadState.importPercent = Math.max(0, Math.min(100, data.percent));
        }
        if (data.message) this._downloadState.importStatusText = data.message;
        this._downloadState.importStatusType = '';

        const box = document.getElementById('dl-import-status-box');
        const txt = document.getElementById('dl-import-status-text');
        const pct = document.getElementById('dl-import-status-pct');
        const fill = document.getElementById('dl-import-progress-fill');
        if (box) {
            box.style.display = 'flex';
            box.classList.remove('is-error', 'is-success');
        }
        if (txt) txt.textContent = this._downloadState.importStatusText;
        if (pct) pct.textContent = `${Math.round(this._downloadState.importPercent)}%`;
        if (fill) fill.style.width = `${this._downloadState.importPercent}%`;
    }

    handleImportComplete(data) {
        if (!this._downloadState) return;
        this._downloadState.importBusy = false;
        this._downloadState.importPercent = 100;
        this._downloadState.importStatusType = 'success';
        const dl = data.downloaded || 0;
        const sk = data.skipped || 0;
        const cancelled = !!data.cancelled;
        this._downloadState.importStatusText = cancelled
            ? `Import stopped — ${dl} downloaded, ${sk} skipped.`
            : `Import complete — ${dl} file${dl === 1 ? '' : 's'} downloaded${sk ? `, ${sk} already existed` : ''}.`;
        if (this.currentTab === 'download') this.renderDownload();
    }

    handleImportError(data) {
        if (!this._downloadState) return;
        this._downloadState.importBusy = false;
        this._downloadState.importStatusType = 'error';
        this._downloadState.importStatusText = data.message || 'Could not connect to share server.';
        if (this.currentTab === 'download') this.renderDownload();
    }

    /* ======================= Playlists modal ======================= */

    openPlaylistPicker(songId) {
        this._pendingPlaylistSongId = songId;
        const song = this.songs.find(s => s.id === songId);
        const infoEl = document.getElementById('playlist-modal-song-info');
        if (infoEl) {
            infoEl.textContent = song ? `Add "${song.title}" to a playlist` : 'Select a playlist or create a new one';
        }
        if (this.el.newPlaylistName) this.el.newPlaylistName.value = '';
        this.el.playlistModal.style.display = 'flex';
        this.renderPlaylistPicker();
    }

    closePlaylistPicker() {
        this.el.playlistModal.style.display = 'none';
        this._pendingPlaylistSongId = null;
    }

    async renderPlaylistPicker() {
        const playlists = await this.getPlaylistsFromDB();
        const songId = this._pendingPlaylistSongId;
        const countBadge = document.getElementById('playlist-picker-count');
        if (countBadge) countBadge.textContent = playlists.length;

        if (!playlists.length) {
            this.el.playlistPickerList.innerHTML = `
                <div class="playlist-picker-empty">
                    <div class="picker-empty-icon-glow">
                        <i class="fa-solid fa-folder-open"></i>
                    </div>
                    <h4>No playlists created yet</h4>
                    <p>Type a name above to create your first playlist</p>
                </div>
            `;
            return;
        }

        const song = this.songs.find(s => s.id === songId);
        const key = song && (song.filePath || song.fileUrl);

        this.el.playlistPickerList.innerHTML = playlists.map(pl => {
            const contains = (pl.songIds || []).includes(songId) || (key && (pl.songPaths || []).includes(key));
            const songCount = (pl.songIds ? pl.songIds.length : (pl.songPaths ? pl.songPaths.length : 0));
            return `
                <div class="playlist-picker-item ${contains ? 'added' : ''}" onclick="app.addSongToPlaylist(${pl.id})">
                    <div class="picker-item-cover">
                        ${pl.cover
                            ? `<img src="${pl.cover}" class="picker-cover-img" alt="">`
                            : `<div class="picker-cover-placeholder"><i class="fa-solid fa-music"></i></div>`}
                    </div>
                    <div class="picker-item-info">
                        <span class="picker-item-name">${this.escapeHtml(pl.name)}</span>
                        <span class="picker-item-count">${songCount} ${songCount === 1 ? 'song' : 'songs'}</span>
                    </div>
                    <div class="picker-check-badge">
                        <i class="fa-${contains ? 'solid' : 'regular'} fa-circle-check picker-check"></i>
                    </div>
                </div>
            `;
        }).join('');
    }

    async addSongToPlaylist(playlistId) {
        const playlists = await this.getPlaylistsFromDB();
        const pl = playlists.find(p => p.id === playlistId);
        if (!pl || this._pendingPlaylistSongId === null) return;
        const song = this.songs.find(s => s.id === this._pendingPlaylistSongId);
        const key = song && (song.filePath || song.fileUrl);
        if (!pl.songIds) pl.songIds = [];
        if (!pl.songPaths) pl.songPaths = [];
        const contains = pl.songIds.includes(this._pendingPlaylistSongId) || (key && pl.songPaths.includes(key));
        if (contains) {
            if (key) pl.songPaths = pl.songPaths.filter(p => p !== key);
            pl.songIds = pl.songIds.filter(id => id !== this._pendingPlaylistSongId);
        } else {
            if (key) pl.songPaths.push(key);
            pl.songIds.push(this._pendingPlaylistSongId);
        }
        await this.savePlaylistToDB(pl);
        const added = pl.songIds.includes(this._pendingPlaylistSongId) || (key && pl.songPaths.includes(key));
        if (added) {
            // Successfully added -> close the modal so the user sees the result
            this.closePlaylistPicker();
            this.showToast(`Added to "${pl.name}"`, 'fa-circle-check');
        } else {
            this.renderPlaylistPicker();
            this.showToast(`Removed from "${pl.name}"`, 'fa-list-ul');
        }
    }

    /* ======================= Sleep timer ======================= */

    toggleSleepPopup() {
        if (!this.el.sleepPopup) return;
        if (this.el.volumePopup) this.el.volumePopup.style.display = 'none';
        this.el.sleepPopup.style.display = this.el.sleepPopup.style.display === 'none' ? 'block' : 'none';
        this.updateSleepStatus();
    }

    setSleepTimer(minutes) {
        if (this.el.sleepPopup) this.el.sleepPopup.style.display = 'none';
        this.clearSleepTimer();

        if (minutes === 'end') {
            this.sleepAtEndOfSong = true;
            if (this.el.sleepStatus) this.el.sleepStatus.textContent = 'Stops at end of current song';
            if (this.el.sleepBadge) { this.el.sleepBadge.style.display = 'inline-flex'; this.el.sleepBadge.textContent = 'End'; }
            this.showToast('Sleep timer: end of song', 'fa-moon');
        } else if (minutes > 0) {
            this.sleepTimerEnd = Date.now() + minutes * 60000;
            if (this.el.sleepBadge) { this.el.sleepBadge.style.display = 'inline-flex'; this.el.sleepBadge.textContent = minutes + 'm'; }
            this.showToast(`Sleep timer: ${minutes} min`, 'fa-moon');
            this.updateSleepStatus();
            this._sleepTick = setInterval(() => {
                const remaining = Math.ceil((this.sleepTimerEnd - Date.now()) / 60000);
                if (remaining <= 0) {
                    this.audio.pause();
                    this.isPlaying = false;
                    this.syncPlayIcons(false);
                    this.clearSleepTimer();
                    this.showToast('Sleep timer ended', 'fa-moon');
                } else {
                    if (this.el.sleepBadge) this.el.sleepBadge.textContent = remaining + 'm';
                    this.updateSleepStatus();
                }
            }, 10000);
        } else {
            this.showToast('Sleep timer off', 'fa-moon');
        }
    }

    clearSleepTimer() {
        this.sleepTimerEnd = null;
        this.sleepAtEndOfSong = false;
        if (this._sleepTick) { clearInterval(this._sleepTick); this._sleepTick = null; }
        if (this.el.sleepBadge) this.el.sleepBadge.style.display = 'none';
        if (this.el.sleepStatus) this.el.sleepStatus.textContent = '';
    }

    updateSleepStatus() {
        if (!this.el.sleepStatus) return;
        if (this.sleepAtEndOfSong) {
            this.el.sleepStatus.textContent = 'Stops at end of current song';
        } else if (this.sleepTimerEnd) {
            const remaining = Math.max(0, Math.ceil((this.sleepTimerEnd - Date.now()) / 60000));
            this.el.sleepStatus.textContent = `Stops in ${remaining} min`;
        } else {
            this.el.sleepStatus.textContent = 'No timer active';
        }
    }

    setRefreshLoading(loading) {
        if (!this.el.btnRefresh) return;
        if (loading) {
            this.el.btnRefresh.classList.add('is-refreshing');
            this.el.btnRefresh.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
            this.el.btnRefresh.disabled = true;
            this.el.btnRefresh.title = 'Refreshing library...';
            if (this._refreshTimeout) clearTimeout(this._refreshTimeout);
            this._refreshTimeout = setTimeout(() => {
                this.setRefreshLoading(false);
            }, 30000);
        } else {
            if (this._refreshTimeout) {
                clearTimeout(this._refreshTimeout);
                this._refreshTimeout = null;
            }
            this.el.btnRefresh.classList.remove('is-refreshing');
            this.el.btnRefresh.innerHTML = '<i class="fa-solid fa-rotate-right"></i>';
            this.el.btnRefresh.disabled = false;
            this.el.btnRefresh.title = 'Refresh Library';
        }
    }

    /* ======================= Welcome & Onboarding ======================= */

    showWelcomeScreen() {
        if (!this.el.welcomeScreen) return;
        if (this.el.welcomeStepInitial) this.el.welcomeStepInitial.style.display = 'flex';
        if (this.el.welcomeStepScanning) this.el.welcomeStepScanning.style.display = 'none';
        this.el.welcomeScreen.style.display = 'flex';
    }

    showWelcomeScanning() {
        if (!this.el.welcomeScreen) return;
        if (this.el.welcomeStepInitial) this.el.welcomeStepInitial.style.display = 'none';
        if (this.el.welcomeStepScanning) this.el.welcomeStepScanning.style.display = 'flex';
        this.el.welcomeScreen.style.display = 'flex';
    }

    hideWelcomeScreen() {
        if (!this.el.welcomeScreen) return;
        this.el.welcomeScreen.style.display = 'none';
    }

    handleScanProgress(data) {
        // Only show the progress overlay if there are no songs yet or user explicitly requested a folder scan
        if (!this.songs.length || this._isExplicitScan) {
            this.showWelcomeScanning();
            const percent = Math.min(100, Math.max(0, data.percent || 0));
            if (this.el.welcomePercentDisplay) this.el.welcomePercentDisplay.textContent = `${percent}%`;
            if (this.el.welcomeBarFill) this.el.welcomeBarFill.style.width = `${percent}%`;
            if (this.el.welcomeScanStatusText) {
                this.el.welcomeScanStatusText.textContent = (data.total > 0)
                    ? `Loading ${data.processed} / ${data.total} songs...`
                    : 'Scanning audio files...';
            }
            if (this.el.welcomeScanFileName) {
                this.el.welcomeScanFileName.textContent = data.currentFile || '';
            }
        }
    }

    resetPlayerBarUI() {
        if (this.el.playerTitle) this.el.playerTitle.textContent = 'Select a song to play';
        if (this.el.playerArtist) this.el.playerArtist.textContent = 'Melosik Player';
        const titleBox = document.getElementById('player-title-box');
        const artistBox = document.getElementById('player-artist-box');
        if (titleBox) { titleBox.classList.remove('is-marquee-active'); titleBox.innerHTML = '<span class="row-title-text player-title-text">Select a song to play</span>'; }
        if (artistBox) { artistBox.classList.remove('is-marquee-active'); artistBox.innerHTML = '<span class="row-title-text player-artist-text">Melosik Player</span>'; }
        if (this.el.playerCoverArt) this.el.playerCoverArt.style.display = 'none';
        if (this.el.playerCoverPlaceholder) this.el.playerCoverPlaceholder.style.display = 'flex';
        if (this.el.playerFavBtn) {
            this.el.playerFavBtn.innerHTML = '<i class="fa-regular fa-heart"></i>';
            this.el.playerFavBtn.classList.remove('active');
        }
        if (this.el.timeCurrent) this.el.timeCurrent.textContent = '00:00';
        if (this.el.timeTotal) this.el.timeTotal.textContent = '00:00';
        if (this.el.progressFill) this.el.progressFill.style.width = '0%';
        if (this.el.progressHandle) this.el.progressHandle.style.left = '0%';
        if (this.el.lyricsContainer) this.el.lyricsContainer.innerHTML = '<div class="lyrics-empty-msg"><i class="fa-solid fa-music"></i><p>Select a song to display lyrics</p></div>';
    }

    /* ======================= Settings ======================= */

    updateFolderSettingsUI() {
        if (!this.el.settingsCurrentFolderPath) return;
        const saved = this.currentFolderPath || localStorage.getItem('melosik_folder_path') || '';
        this.el.settingsCurrentFolderPath.textContent = saved || 'No folder selected';
        this.el.settingsCurrentFolderPath.title = saved || 'No folder selected';
    }

    openSettings() {
        this.syncVolumeUI();
        this.el.settingsShowLyrics.checked = this.el.lyricsSidebar.style.display !== 'none';
        this.updateFolderSettingsUI();
        const currentTheme = localStorage.getItem('melosik_ui_theme') || 'glass';
        this.applyUITheme(currentTheme, false);
        this.el.settingsModal.style.display = 'flex';
    }

    applyUITheme() {
        // Default locked to Glass Studio
        document.body.classList.add('ui-apple-glass', 'ui-mode-glass');
        document.body.classList.remove('ui-mode-flat');
        const glassLink = document.getElementById('glass-theme-stylesheet');
        if (glassLink) glassLink.disabled = false;
    }

    applyLyricsStyle(style) {
        const mode = (style === 'text' || style === 'karaoke') ? style : 'box';
        this.lyricsStyle = mode;
        try { localStorage.setItem('melosik_lyrics_style', mode); } catch { }
        document.body.classList.toggle('lyrics-style-text', mode === 'text');
        document.body.classList.toggle('lyrics-style-karaoke', mode === 'karaoke');
        document.querySelectorAll('[data-lyrics-style]').forEach(b => {
            b.classList.toggle('active', b.getAttribute('data-lyrics-style') === mode);
        });
        this._lastSidebarLyricIdx = -2;
        if (this.audio) this.updateSyncedLyricsHighlight(this.audio.currentTime || 0);
    }

    _prepareKaraokeWords(el, rawText) {
        if (!el || !rawText || el.dataset.karaokeWrapped === '1') return;
        const tokens = rawText.split(/(\s+)/);
        let html = '';
        for (const tok of tokens) {
            if (!tok) continue;
            if (/^\s+$/.test(tok)) {
                html += tok;
            } else {
                const safeTok = this.escapeHtml(tok);
                html += `<span class="k-word" data-text="${safeTok}">${safeTok}</span>`;
            }
        }
        el.innerHTML = el.classList.contains('fs-line')
            ? `<span class="fs-k-wrap">${html}</span>`
            : html;
        el.dataset.karaokeWrapped = '1';
    }

    _applyKaraokeToElement(el, targetIdx, progress) {
        if (!el || el.classList.contains('lyric-empty') || el.classList.contains('is-empty-line')) return;
        if (el.dataset.karaokeWrapped !== '1') {
            this._prepareKaraokeWords(el, this.currentLyrics[targetIdx]?.text || '');
        }
        const words = el.querySelectorAll('.k-word');
        if (!words.length) return;

        let totalChars = 0;
        for (const w of words) totalChars += (w.textContent.length + 1);
        let acc = 0;
        for (let i = 0; i < words.length; i++) {
            const len = words[i].textContent.length + 1;
            const startFrac = totalChars > 0 ? acc / totalChars : i / words.length;
            const endFrac = totalChars > 0 ? (acc + len) / totalChars : (i + 1) / words.length;
            const wordEl = words[i];
            if (progress >= endFrac) {
                wordEl.classList.add('k-done');
                wordEl.classList.remove('k-filling');
            } else if (progress > startFrac) {
                const wFill = ((progress - startFrac) / Math.max(0.001, endFrac - startFrac)) * 100;
                wordEl.classList.remove('k-done');
                wordEl.classList.add('k-filling');
                wordEl.style.setProperty('--w-fill', `${wFill.toFixed(1)}%`);
            } else {
                wordEl.classList.remove('k-done', 'k-filling');
            }
            acc += len;
        }
    }

    _updateKaraokeProgress(targetIdx, currentTime) {
        const startT = this.currentLyrics[targetIdx]?.time ?? 0;
        let endT = null;
        for (let i = targetIdx + 1; i < this.currentLyrics.length; i++) {
            if (this.currentLyrics[i]?.time != null && this.currentLyrics[i].time > startT) {
                endT = this.currentLyrics[i].time;
                break;
            }
        }
        const lineDur = Math.max(0.4, Math.min(10, (endT !== null ? endT - startT : (this.audio?.duration ? this.audio.duration - startT : 4))));
        const progress = Math.max(0, Math.min(1, (currentTime - startT) / (lineDur * 0.92)));

        const sidebarEl = document.querySelector(`.lyric-line[data-index="${targetIdx}"]`);
        this._applyKaraokeToElement(sidebarEl, targetIdx, progress);

        if (this.isFullscreen && this.el.fs5lineWrapper) {
            const fsEl = this.el.fs5lineWrapper.querySelector(`.fs-line[data-index="${targetIdx}"]`);
            this._applyKaraokeToElement(fsEl, targetIdx, progress);
        }
    }

    _drawSeekWave(ampScale) {
        const canvas = document.getElementById('seek-wave-canvas');
        if (!canvas) return;
        const w = Math.round(canvas.clientWidth);
        const h = Math.round(canvas.clientHeight) || 15;
        if (w < 6 || ampScale <= 0.005) {
            const ctx0 = canvas.getContext('2d');
            if (ctx0) ctx0.clearRect(0, 0, canvas.width, canvas.height);
            return;
        }
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);

        const rgb = getComputedStyle(document.documentElement).getPropertyValue('--dynamic-accent-rgb').trim() || '156, 163, 175';
        const t = performance.now() * 0.0026;
        const layers = [
            { amp: 9.5, freq: 0.024, speed: 1.0, phase: 0.0, alpha: 0.28 },
            { amp: 7.5, freq: 0.036, speed: -1.35, phase: 2.1, alpha: 0.50 },
            { amp: 5.5, freq: 0.052, speed: 1.75, phase: 4.2, alpha: 0.78 }
        ];

        for (const layer of layers) {
            ctx.beginPath();
            ctx.moveTo(0, h);
            const stepX = Math.max(2, Math.floor(w / 60));
            for (let x = 0; x <= w; x += stepX) {
                const norm = x / w;
                const env = Math.pow(Math.sin(norm * Math.PI), 1.35);
                const wave = 0.5 + 0.5 * Math.sin(x * layer.freq + t * layer.speed + layer.phase);
                const y = h - env * (2 + wave * layer.amp) * ampScale;
                ctx.lineTo(x, y);
            }
            ctx.lineTo(w, h);
            ctx.closePath();
            ctx.fillStyle = `rgba(${rgb}, ${(layer.alpha * Math.min(1, ampScale * 1.25)).toFixed(3)})`;
            ctx.fill();
        }
    }

    _startSmoothProgressLoop() {
        if (this._progressRafId) return;
        if (this._waveAmp === undefined) this._waveAmp = 0;
        const step = () => {
            const playing = !!(this.audio && !this.audio.paused && !this.audio.ended);
            const targetAmp = playing ? 1 : 0;
            this._waveAmp += (targetAmp - this._waveAmp) * (playing ? 0.11 : 0.14);

            if (playing && !this._isSeekDragging) {
                const dur = this.audio.duration;
                const cur = this.audio.currentTime;
                if (dur > 0 && isFinite(dur)) {
                    const pct = Math.max(0, Math.min(100, (cur / dur) * 100));
                    const pctStr = `${pct.toFixed(3)}%`;
                    if (this.el.progressFill) this.el.progressFill.style.width = pctStr;
                    if (this.el.progressHandle) this.el.progressHandle.style.left = pctStr;
                    if (this.isFullscreen && this.el.fsHoverProgressFill) {
                        this.el.fsHoverProgressFill.style.width = pctStr;
                    }
                }
            }

            if (!playing && this._waveAmp < 0.01) {
                this._waveAmp = 0;
                this._drawSeekWave(0);
                this._progressRafId = null;
                return;
            }

            this._drawSeekWave(this._waveAmp);
            this._progressRafId = requestAnimationFrame(step);
        };
        this._progressRafId = requestAnimationFrame(step);
    }

    _ensureKaraokeRaf() {
        if (this._karaokeRafId) return;
        const tick = () => {
            if (!this.isPlaying || this.lyricsStyle !== 'karaoke' || !this._lyricsCanSync || !this.currentLyrics.length) {
                this._karaokeRafId = null;
                return;
            }
            const cur = this.audio ? (this.audio.currentTime || 0) : 0;
            const idx = this.getActiveLyricsIndex(cur);
            if (idx >= 0) {
                if (idx !== this._lastSidebarLyricIdx) {
                    this.updateSyncedLyricsHighlight(cur);
                } else {
                    this._updateKaraokeProgress(idx, cur);
                }
            }
            this._karaokeRafId = requestAnimationFrame(tick);
        };
        this._karaokeRafId = requestAnimationFrame(tick);
    }

    updateGlassViewHeader(tab) {
        const titleEl = document.getElementById('glass-view-title');
        const kickerEl = document.getElementById('glass-view-kicker');
        if (!titleEl || !kickerEl) return;
        const meta = {
            home: ['OVERVIEW', 'Home'],
            songs: ['LIBRARY', 'Songs'],
            artists: ['LIBRARY', 'Artists'],
            albums: ['LIBRARY', 'Albums'],
            playlists: ['COLLECTIONS', 'Playlists'],
            favorites: ['LIKED TRACKS', 'Favorites'],
            history: ['RECENTLY PLAYED', 'History'],
            download: ['TOOLS', 'Download']
        }[tab] || ['LIBRARY', 'Songs'];
        kickerEl.textContent = meta[0];
        titleEl.textContent = meta[1];

        if (this._lastAnimatedTab !== tab) {
            this._lastAnimatedTab = tab;
            const listEl = this.el && this.el.songsRowsList;
            if (listEl) {
                listEl.classList.remove('view-animate-in');
                void listEl.offsetWidth;
                listEl.classList.add('view-animate-in');
            }
        }
    }

    applyAccentColor(hex, notify = false) {
        const cleanHex = /^#[0-9a-fA-F]{6}$/.test(hex || '') ? hex.toLowerCase() : '#9ca3af';
        if (this.accentMode !== 'auto') {
            try { localStorage.setItem('melosik_accent_color', cleanHex); } catch { }
        }

        const r = parseInt(cleanHex.slice(1, 3), 16);
        const g = parseInt(cleanHex.slice(3, 5), 16);
        const b = parseInt(cleanHex.slice(5, 7), 16);
        const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;

        const root = document.documentElement;
        root.style.setProperty('--dynamic-accent', cleanHex);
        root.style.setProperty('--dynamic-accent-rgb', `${r}, ${g}, ${b}`);
        root.style.setProperty('--accent-contrast-text', lum > 0.56 ? '#111318' : '#ffffff');

        const isAuto = this.accentMode === 'auto';
        const hexLabel = document.getElementById('settings-accent-hex');
        if (hexLabel) hexLabel.textContent = isAuto ? `Auto (${cleanHex})` : cleanHex;
        const customInput = document.getElementById('settings-accent-custom');
        if (customInput) customInput.value = cleanHex;
        const autoBtn = document.getElementById('btn-accent-auto');
        if (autoBtn) autoBtn.classList.toggle('active', isAuto);

        document.querySelectorAll('.accent-swatch').forEach(btn => {
            btn.classList.toggle('active', !isAuto && (btn.getAttribute('data-accent') || '').toLowerCase() === cleanHex);
        });
    }

    applyAccentMode(mode) {
        this.accentMode = mode === 'auto' ? 'auto' : 'fixed';
        try { localStorage.setItem('melosik_accent_mode', this.accentMode); } catch { }
        const autoBtn = document.getElementById('btn-accent-auto');
        if (autoBtn) autoBtn.classList.toggle('active', this.accentMode === 'auto');
        if (this.accentMode === 'auto') {
            document.querySelectorAll('.accent-swatch').forEach(btn => btn.classList.remove('active'));
            const cur = (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex]) ? this.songs[this.currentTrackIndex] : null;
            this.updateGlassAmbientTheme(cur);
        } else {
            const savedAccent = localStorage.getItem('melosik_accent_color') || '#9ca3af';
            this.applyAccentColor(savedAccent, false);
        }
    }

    updateGlassAmbientTheme(track) {
        if (this.accentMode !== 'auto') return;
        if (!track || !track.coverArt) {
            this.applyAccentColor('#9ca3af', false);
            return;
        }
        const img = new Image();
        img.crossOrigin = 'Anonymous';
        img.onload = () => {
            if (this.accentMode !== 'auto') return;
            try {
                const canvas = document.createElement('canvas');
                canvas.width = 32;
                canvas.height = 32;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, 32, 32);
                const data = ctx.getImageData(0, 0, 32, 32).data;

                // Quantized color histogram to pick the true proportional dominant color
                const buckets = new Map();
                let allR = 0, allG = 0, allB = 0, allCnt = 0;

                for (let i = 0; i < data.length; i += 4) {
                    if (data[i + 3] < 128) continue;
                    const r = data[i], g = data[i + 1], b = data[i + 2];
                    allR += r; allG += g; allB += b; allCnt++;

                    const max = Math.max(r, g, b);
                    const min = Math.min(r, g, b);
                    const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
                    // Skip near-pure black and near-pure white backgrounds
                    if (lum < 0.10 || lum > 0.92) continue;

                    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
                    let bkt = buckets.get(key);
                    if (!bkt) {
                        bkt = { count: 0, r: 0, g: 0, b: 0, satSum: 0 };
                        buckets.set(key, bkt);
                    }
                    bkt.count++;
                    bkt.r += r;
                    bkt.g += g;
                    bkt.b += b;
                    bkt.satSum += (max === 0 ? 0 : (max - min) / max);
                }

                let best = null;
                let bestWeight = -1;
                for (const bkt of buckets.values()) {
                    const avgSat = bkt.satSum / bkt.count;
                    // Heavily favor the largest proportional color area, with mild preference for chromatic colors over flat gray
                    const weight = bkt.count * (0.75 + avgSat * 0.85);
                    if (weight > bestWeight) {
                        bestWeight = weight;
                        best = bkt;
                    }
                }

                let finalR, finalG, finalB;
                if (best && best.count > 0) {
                    finalR = Math.round(best.r / best.count);
                    finalG = Math.round(best.g / best.count);
                    finalB = Math.round(best.b / best.count);
                } else if (allCnt > 0) {
                    finalR = Math.round(allR / allCnt);
                    finalG = Math.round(allG / allCnt);
                    finalB = Math.round(allB / allCnt);
                } else {
                    this.applyAccentColor('#9ca3af', false);
                    return;
                }

                // Ensure readable contrast on dark UI if the dominant cover color is very dark
                const finalLum = (finalR * 0.299 + finalG * 0.587 + finalB * 0.114) / 255;
                if (finalLum < 0.34) {
                    const boost = (0.38 - finalLum) * 255;
                    finalR = Math.min(245, Math.round(finalR + boost));
                    finalG = Math.min(245, Math.round(finalG + boost));
                    finalB = Math.min(245, Math.round(finalB + boost));
                }

                const toHex = (n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
                this.applyAccentColor(`#${toHex(finalR)}${toHex(finalG)}${toHex(finalB)}`, false);
            } catch {
                this.applyAccentColor('#9ca3af', false);
            }
        };
        img.src = track.coverArt;
    }

    applyLyricsFontSize(size, notify = false) {
        const mode = (size === 'sm' || size === 'lg') ? size : 'md';
        try { localStorage.setItem('melosik_lyrics_size', mode); } catch { }
        document.body.classList.remove('lyrics-size-sm', 'lyrics-size-lg');
        if (mode === 'sm') document.body.classList.add('lyrics-size-sm');
        if (mode === 'lg') document.body.classList.add('lyrics-size-lg');
        document.querySelectorAll('[data-lyrics-size]').forEach(b => {
            b.classList.toggle('active', b.getAttribute('data-lyrics-size') === mode);
        });
        if (notify) this.showToast(`Lyrics size: ${mode === 'sm' ? 'Small' : mode === 'lg' ? 'Large' : 'Normal'}`, 'fa-text-height');
    }

    applyRowDensity(density, notify = false) {
        const isCompact = density === 'compact';
        try { localStorage.setItem('melosik_row_density', isCompact ? 'compact' : 'comfortable'); } catch { }
        document.body.classList.toggle('ui-compact-rows', isCompact);
        document.querySelectorAll('[data-density]').forEach(b => {
            b.classList.toggle('active', b.getAttribute('data-density') === (isCompact ? 'compact' : 'comfortable'));
        });
        if (notify) this.showToast(`List density: ${isCompact ? 'Compact' : 'Comfortable'}`, 'fa-bars');
    }

    applyRowLayout(layout) {
        const isStacked = layout === 'stacked';
        try { localStorage.setItem('melosik_row_layout', isStacked ? 'stacked' : 'separate'); } catch { }
        document.body.classList.toggle('row-layout-stacked', isStacked);
        document.querySelectorAll('[data-row-layout]').forEach(b => {
            b.classList.toggle('active', b.getAttribute('data-row-layout') === (isStacked ? 'stacked' : 'separate'));
        });
    }

    applyPlaybackSpeed(speed, notify = false) {
        const s = (!isNaN(speed) && speed >= 0.5 && speed <= 2) ? speed : 1;
        this.playbackSpeed = s;
        if (this.audio) this.audio.playbackRate = s;
        try { localStorage.setItem('melosik_playback_speed', String(s)); } catch { }
        const label = document.getElementById('settings-speed-val');
        if (label) label.textContent = `${s}x`;
        document.querySelectorAll('[data-speed]').forEach(b => {
            b.classList.toggle('active', parseFloat(b.getAttribute('data-speed')) === s);
        });
        if (notify) this.showToast(`Playback speed: ${s}x`, 'fa-gauge-high');
    }

    shuffleUpcomingQueue() {
        if (this.upNext && this.upNext.length > 1) {
            for (let i = this.upNext.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [this.upNext[i], this.upNext[j]] = [this.upNext[j], this.upNext[i]];
            }
        } else {
            this.isShuffle = true;
            this.shuffleManager.enabled = true;
            const cur = (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex]) ? this.songs[this.currentTrackIndex] : null;
            this.shuffleManager.setQueue((this.queue && this.queue.length) ? this.queue : this.songs, cur ? cur.id : null);
            this.updateShuffleUI();
        }
        this.renderQueue();
        this.showToast('Upcoming queue shuffled', 'fa-shuffle');
    }

    initCustomDropdowns() {
        const closeAll = () => {
            document.querySelectorAll('.custom-dd-wrap.open').forEach(w => {
                w.classList.remove('open');
                const m = w.querySelector('.custom-dd-menu');
                if (m) m.style.display = 'none';
            });
        };

        const bind = (wrapId, triggerId, menuId, isGenre) => {
            const wrap = document.getElementById(wrapId);
            const trigger = document.getElementById(triggerId);
            const menu = document.getElementById(menuId);
            if (!wrap || !trigger || !menu) return;
            trigger.addEventListener('click', (e) => {
                e.stopPropagation();
                const wasOpen = wrap.classList.contains('open');
                closeAll();
                if (!wasOpen) {
                    this.populateCustomDropdownMenu(isGenre);
                    wrap.classList.add('open');
                    menu.style.display = 'flex';
                    const searchEl = menu.querySelector('.custom-dd-search');
                    if (searchEl) searchEl.focus();
                }
            });
            menu.addEventListener('click', (e) => e.stopPropagation());
        };

        bind('sort-dd-wrap', 'sort-dd-trigger', 'sort-dd-menu', false);
        bind('genre-dd-wrap', 'genre-dd-trigger', 'genre-dd-menu', true);
        document.addEventListener('click', closeAll);
        this.syncCustomDropdowns();
    }

    syncCustomDropdowns() {
        const sortLabel = document.getElementById('sort-dd-label');
        if (sortLabel && this.el.sortSelect) {
            const opt = this.el.sortSelect.options[this.el.sortSelect.selectedIndex];
            sortLabel.textContent = opt ? opt.textContent : 'BY FILE DATE';
        }
        const genreLabel = document.getElementById('genre-dd-label');
        if (genreLabel && this.el.genreSelect) {
            const opt = this.el.genreSelect.options[this.el.genreSelect.selectedIndex];
            genreLabel.textContent = opt ? opt.textContent : 'All Genres';
        }
    }

    populateCustomDropdownMenu(isGenre, filterText = '') {
        const selectEl = isGenre ? this.el.genreSelect : this.el.sortSelect;
        const menu = document.getElementById(isGenre ? 'genre-dd-menu' : 'sort-dd-menu');
        const wrap = document.getElementById(isGenre ? 'genre-dd-wrap' : 'sort-dd-wrap');
        if (!selectEl || !menu) return;

        const options = Array.from(selectEl.options);
        const q = filterText.trim().toLowerCase();
        const showSearch = isGenre && options.length > 6;

        let itemsHtml = '';
        for (const opt of options) {
            if (q && !opt.textContent.toLowerCase().includes(q)) continue;
            const isActive = opt.value === selectEl.value;
            let countBadge = '';
            if (isGenre) {
                const c = opt.value === 'all' ? this.songs.length : (this._genreCounts?.get(opt.value) || 0);
                countBadge = `<span class="custom-dd-count">${c}</span>`;
            }
            itemsHtml += `
                <button type="button" class="custom-dd-item ${isActive ? 'active' : ''}" data-dd-val="${this.escapeHtml(opt.value)}">
                    <span class="custom-dd-item-left">
                        <i class="fa-solid fa-check custom-dd-check"></i>
                        <span>${this.escapeHtml(opt.textContent)}</span>
                    </span>
                    ${countBadge}
                </button>`;
        }

        if (!menu.querySelector('.custom-dd-search') || !q) {
            menu.innerHTML = (showSearch ? `<input type="text" class="custom-dd-search" placeholder="Filter genres..." value="${this.escapeHtml(filterText)}">` : '') +
                `<div class="custom-dd-items-list">${itemsHtml || '<div style="padding:10px;font-size:11.5px;color:#6b7280;text-align:center;">No matches</div>'}</div>`;
            const searchEl = menu.querySelector('.custom-dd-search');
            if (searchEl) {
                searchEl.addEventListener('input', (e) => {
                    this.populateCustomDropdownMenu(true, e.target.value);
                });
            }
        } else {
            const listWrap = menu.querySelector('.custom-dd-items-list');
            if (listWrap) listWrap.innerHTML = itemsHtml || '<div style="padding:10px;font-size:11.5px;color:#6b7280;text-align:center;">No matches</div>';
        }

        menu.querySelectorAll('.custom-dd-item').forEach(btn => {
            btn.addEventListener('click', () => {
                const val = btn.getAttribute('data-dd-val');
                selectEl.value = val;
                selectEl.dispatchEvent(new Event('change'));
                this.syncCustomDropdowns();
                if (wrap) wrap.classList.remove('open');
                menu.style.display = 'none';
            });
        });
    }

    closeSettings() {
        this.el.settingsModal.style.display = 'none';
    }

    async clearLibrary() {
        if (!confirm('Clear the entire library? All songs, favorites and lyrics will be removed.')) return;
        await this.clearSongsDB();
        const playlists = await this.getPlaylistsFromDB();
        for (const pl of playlists) await this.deletePlaylistFromDB(pl.id);
        this.songs = [];
        this.history = [];
        try { localStorage.setItem('melosik_history_v1', '[]'); } catch { }
        this.audio.pause();
        this.currentTrackIndex = -1;
        this.queue = null;
        this.isPlaying = false;
        this.syncPlayIcons(false);
        this.closeSettings();
        this.render();
        this.showToast('Library cleared', 'fa-broom');
    }

    /* ======================= Toast ======================= */

    showToast(message, icon = 'fa-circle-info') {
        // Toast notifications disabled
        return;
    }

    _unusedShowToastBody(message, icon = 'fa-circle-info') {
        if (!this.el.toastContainer) return;
        const toast = document.createElement('div');
        toast.className = 'toast';
        toast.innerHTML = `<i class="fa-solid ${icon}"></i><span>${this.escapeHtml(message)}</span>`;
        this.el.toastContainer.appendChild(toast);
        setTimeout(() => {
            toast.style.animation = 'toastOut 0.3s forwards ease';
            setTimeout(() => toast.remove(), 300);
        }, 3000);
    }

    /* ======================= Fullscreen ======================= */

    openFullscreen() {
        if (this.isFullscreen) return;
        this.isFullscreen = true;
        this.el.fsOverlay.style.display = 'flex';
        this.el.fsOverlay.classList.remove('closing');
        this.updateSyncUI();
        this.updateShuffleUI();
        this._resetFullscreenCursorTimer();

        if (window.chrome && window.chrome.webview) {
            window.chrome.webview.postMessage("ENTER_FULLSCREEN");
        } else {
            const elem = document.documentElement;
            if (elem.requestFullscreen) elem.requestFullscreen().catch(() => {});
        }

        if (this.currentTrackIndex !== -1 && this.songs[this.currentTrackIndex]) {
            const currentSong = this.songs[this.currentTrackIndex];
            this.updateFullscreenCoverAndMeta(currentSong);
            this.renderFullscreenLyrics();
            const cur = this.audio ? (this.audio.currentTime || 0) : 0;
            const idx = this.getActiveLyricsIndex(cur);
            requestAnimationFrame(() => {
                this.updateFullscreenLines(idx);
            });
        }
        this.syncPlayIcons(this.isPlaying);
    }

    closeFullscreen() {
        if (!this.isFullscreen) return;
        if (this.isLyricsEditMode) {
            this.exitLyricsEditMode();
        }
        this.isFullscreen = false;
        this._clearFullscreenCursorHide();
        this.el.fsOverlay.classList.add('closing');
        setTimeout(() => {
            if (!this.isFullscreen) this.el.fsOverlay.style.display = 'none';
        }, 400);

        if (window.chrome && window.chrome.webview) {
            window.chrome.webview.postMessage("EXIT_FULLSCREEN");
        } else {
            if (document.fullscreenElement && document.exitFullscreen) {
                document.exitFullscreen().catch(() => {});
            }
        }
    }

    updateFullscreenCoverAndMeta(song) {
        if (!song) return;
        const coverUrl = song.coverArt || '';
        if (coverUrl) {
            if (this.el.fsCoverArt) {
                this.el.fsCoverArt.src = coverUrl;
                this.el.fsCoverArt.style.display = 'block';
            }
            if (this.el.fsCoverPlaceholder) {
                this.el.fsCoverPlaceholder.style.display = 'none';
            }
            if (this.el.fsBgBlur) {
                this.el.fsBgBlur.style.backgroundImage = `url("${coverUrl}")`;
                this.el.fsBgBlur.style.opacity = '1.0';
            }

            const img = new Image();
            img.crossOrigin = "Anonymous";
            img.onload = () => {
                try {
                    const canvas = document.createElement('canvas');
                    canvas.width = 16;
                    canvas.height = 16;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, 16, 16);
                    const data = ctx.getImageData(0, 0, 16, 16).data;
                    let r = 0, g = 0, b = 0, count = 0;
                    for (let i = 0; i < data.length; i += 4) {
                        r += data[i]; g += data[i + 1]; b += data[i + 2]; count++;
                    }
                    r = Math.floor(r / count); g = Math.floor(g / count); b = Math.floor(b / count);
                    if (this.el.fsOverlay) {
                        this.el.fsOverlay.style.backgroundColor = `rgb(${Math.floor(r * 0.25)}, ${Math.floor(g * 0.25)}, ${Math.floor(b * 0.25)})`;
                    }
                } catch (e) { }
            };
            img.src = coverUrl;
        } else {
            if (this.el.fsCoverArt) this.el.fsCoverArt.style.display = 'none';
            if (this.el.fsCoverPlaceholder) this.el.fsCoverPlaceholder.style.display = 'flex';
            if (this.el.fsOverlay) this.el.fsOverlay.style.backgroundColor = '#0b0c10';
            if (this.el.fsBgBlur) this.el.fsBgBlur.style.backgroundImage = 'linear-gradient(135deg, #1a1a2e 0%, #16213e 50%, #0f3460 100%)';
        }

        const fsTitleBox = document.getElementById('fs-song-title-box');
        const fsArtistBox = document.getElementById('fs-song-artist-box');
        if (fsTitleBox) {
            this.applyTrackMarquee(fsTitleBox, song.title || 'Unknown Title', 'fs-song-title-text');
        } else if (this.el.fsSongTitle) {
            this.el.fsSongTitle.textContent = song.title || 'Unknown Title';
        }

        if (fsArtistBox) {
            this.applyTrackMarquee(fsArtistBox, song.artist || 'Unknown Artist', 'fs-song-artist-text');
        } else if (this.el.fsSongArtist) {
            this.el.fsSongArtist.textContent = song.artist || 'Unknown Artist';
        }

        this.updateFullscreenNextTrackCard();
    }

    updateFullscreenNextTrackCard() {
        if (!this.isFullscreen || !this.songs || !this.songs.length || this.currentTrackIndex === -1) {
            if (this.el.fsNextTrackCard) this.el.fsNextTrackCard.style.display = 'none';
            this._lastFsNextTrackId = null;
            return;
        }

        const dur = this.audio?.duration || 0;
        const cur = this.audio?.currentTime || 0;
        const timeLeft = dur - cur;

        if (dur > 0 && timeLeft > 0 && timeLeft <= 15) {
            const nextTrack = this.getNextTrackPreview();
            if (nextTrack) {
                if (this._lastFsNextTrackId !== nextTrack.id || this.el.fsNextTrackCard.style.display === 'none') {
                    this._lastFsNextTrackId = nextTrack.id;
                    const nextTitle = nextTrack.title || 'Next Song';
                    const nextArtist = nextTrack.artist || 'Unknown Artist';
                    const fsNextTitleBox = document.getElementById('fs-next-title-box');
                    const fsNextArtistBox = document.getElementById('fs-next-artist-box');
                    this.applyTrackMarquee(fsNextTitleBox, nextTitle, 'fs-next-title-text');
                    this.applyTrackMarquee(fsNextArtistBox, nextArtist, 'fs-next-artist-text');

                    if (nextTrack.coverArt) {
                        if (this.el.fsNextCoverArt) {
                            this.el.fsNextCoverArt.src = nextTrack.coverArt;
                            this.el.fsNextCoverArt.style.display = 'block';
                        }
                        if (this.el.fsNextCoverPlaceholder) this.el.fsNextCoverPlaceholder.style.display = 'none';
                    } else {
                        if (this.el.fsNextCoverArt) this.el.fsNextCoverArt.style.display = 'none';
                        if (this.el.fsNextCoverPlaceholder) this.el.fsNextCoverPlaceholder.style.display = 'flex';
                    }

                    if (this.el.fsNextTrackCard && this.el.fsNextTrackCard.style.display !== 'flex') {
                        this.el.fsNextTrackCard.style.display = 'flex';
                    }
                }
                return;
            }
        }
        if (this.el.fsNextTrackCard && this.el.fsNextTrackCard.style.display !== 'none') {
            this.el.fsNextTrackCard.style.display = 'none';
            this._lastFsNextTrackId = null;
        }
    }

    applyTrackMarquee(wrapEl, text, extraClass = '') {
        if (!wrapEl) return;
        if (wrapEl._marqueeAnim) {
            try { wrapEl._marqueeAnim.cancel(); } catch { }
            wrapEl._marqueeAnim = null;
        }
        wrapEl.classList.remove('is-marquee-active');
        wrapEl.innerHTML = `<span class="row-title-text ${extraClass}" dir="auto">${this.escapeHtml(text)}</span>`;

        requestAnimationFrame(() => {
            const titleEl = wrapEl.querySelector('.row-title-text');
            if (!titleEl) return;
            const textWidth = titleEl.scrollWidth;
            const containerWidth = wrapEl.clientWidth;

            if (textWidth > containerWidth + 4) {
                const isPlayerTitle = extraClass === 'player-title-text';
                const reducedMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
                if (isPlayerTitle && reducedMotion) return;

                const trackClass = isPlayerTitle ? 'row-marquee-track player-marquee-track' : 'row-marquee-track';
                wrapEl.innerHTML = `
                    <div class="${trackClass}">
                        <span class="row-title-text ${extraClass}" dir="auto">${this.escapeHtml(text)}</span>
                        <span class="row-title-text row-title-dup ${extraClass}" dir="auto">${this.escapeHtml(text)}</span>
                    </div>
                `;
                const track = wrapEl.querySelector('.row-marquee-track');
                const firstSpan = track ? track.children[0] : null;
                const spanWidth = firstSpan ? firstSpan.offsetWidth : 200;
                const baseDuration = Math.max(6, (spanWidth + 36) / 28);

                if (isPlayerTitle && track && typeof track.animate === 'function') {
                    const pauseSeconds = 2;
                    const totalSeconds = baseDuration + pauseSeconds;
                    const pauseOffset = pauseSeconds / totalSeconds;
                    wrapEl._marqueeAnim = track.animate(
                        [
                            { transform: 'translateX(0)', offset: 0 },
                            { transform: 'translateX(0)', offset: pauseOffset },
                            { transform: 'translateX(calc(-50% - 18px))', offset: 1 }
                        ],
                        {
                            duration: Math.round(totalSeconds * 1000),
                            iterations: Infinity,
                            easing: 'linear'
                        }
                    );
                } else if (track) {
                    track.style.setProperty('--marquee-speed', `${baseDuration}s`);
                }
                wrapEl.classList.add('is-marquee-active');
            }
        });
    }

    applyMarquee(el) {
        if (!el) return;
        const parent = el.parentElement;
        if (!parent) return;

        // Reset any existing marquee track
        const oldTrack = parent.querySelector('.marquee-track-box');
        if (oldTrack && oldTrack.contains(el)) {
            parent.insertBefore(el, oldTrack);
            oldTrack.remove();
        }
        parent.querySelectorAll('.marquee-text-dup').forEach(d => d.remove());
        parent.classList.remove('is-marquee-active');

        requestAnimationFrame(() => {
            if (!parent) return;
            const scrollWidth = el.scrollWidth;
            const clientWidth = parent.clientWidth;

            if (scrollWidth > clientWidth + 4) {
                const track = document.createElement('div');
                track.className = 'marquee-track-box';
                const dup = el.cloneNode(true);
                dup.classList.add('marquee-text-dup');
                dup.removeAttribute('id');

                parent.insertBefore(track, el);
                track.appendChild(el);
                track.appendChild(dup);

                const duration = Math.max(6, (scrollWidth + 32) / 26);
                track.style.setProperty('--marquee-speed', `${duration}s`);
                parent.classList.add('is-marquee-active');
            }
        });
    }

    showTrackSwitchPreview(track, direction = 'next', persistent = false) {
        if (!this.isFullscreen || !track || !this.el.fsTrackSwitchCard) return;
        if (this.el.fsTrackSwitchTitle) this.el.fsTrackSwitchTitle.textContent = track.title || 'Song Title';
        if (this.el.fsTrackSwitchArtist) this.el.fsTrackSwitchArtist.textContent = track.artist || 'Unknown Artist';
        if (this.el.fsTrackSwitchLabel) this.el.fsTrackSwitchLabel.textContent = direction === 'prev' ? 'Previous Song' : 'Next Song';

        if (track.coverArt) {
            if (this.el.fsTrackSwitchCover) {
                this.el.fsTrackSwitchCover.src = track.coverArt;
                this.el.fsTrackSwitchCover.style.display = 'block';
            }
            if (this.el.fsTrackSwitchPlaceholder) this.el.fsTrackSwitchPlaceholder.style.display = 'none';
        } else {
            if (this.el.fsTrackSwitchCover) {
                this.el.fsTrackSwitchCover.removeAttribute('src');
                this.el.fsTrackSwitchCover.style.display = 'none';
            }
            if (this.el.fsTrackSwitchPlaceholder) this.el.fsTrackSwitchPlaceholder.style.display = 'flex';
        }

        this.el.fsTrackSwitchCard.classList.remove('from-next', 'from-prev', 'is-visible');
        this.el.fsTrackSwitchCard.classList.add('is-visible', direction === 'prev' ? 'from-prev' : 'from-next');
        this._fsTrackSwitchVisible = true;

        if (this._fsTrackSwitchTimer) {
            clearTimeout(this._fsTrackSwitchTimer);
            this._fsTrackSwitchTimer = null;
        }

        if (!persistent) {
            this._fsTrackSwitchTimer = setTimeout(() => {
                this.hideTrackSwitchPreview();
            }, 750);
        }
    }

    hideTrackSwitchPreview() {
        if (!this.el.fsTrackSwitchCard) return;
        this.el.fsTrackSwitchCard.classList.remove('is-visible', 'from-next', 'from-prev');
        this._fsTrackSwitchVisible = false;
        if (this._fsTrackSwitchTimer) {
            clearTimeout(this._fsTrackSwitchTimer);
            this._fsTrackSwitchTimer = null;
        }
    }

    toggleLyricsSync() {
        if (!this._lyricsCanSync) {
            this.updateSyncUI();
            return;
        }
        this.isSyncEnabled = !this.isSyncEnabled;
        this.updateSyncUI();
    }

    updateSyncUI() {
        const btn = this.el.btnToggleFsSync;
        const label = this.el.fsSyncLabel;
        const centerBox = document.querySelector('.fs-center-lyrics-box');

        if (!this._lyricsCanSync) {
            if (btn) {
                btn.classList.remove('active');
                btn.classList.add('disabled');
                btn.disabled = true;
                btn.title = 'Lyrics Sync: Unavailable (no timestamps)';
            }
            if (label) label.textContent = 'Lyrics Sync: Unavailable';
            if (centerBox) centerBox.classList.add('free-scroll-mode');
            if (this.el.fs5lineWrapper) {
                this.el.fs5lineWrapper.style.transform = 'translateY(0px)';
                this.el.fs5lineWrapper.style.transition = 'none';
            }
            this._lastRenderedFsIdx = -999;
            const idx = (this._fsActiveIdx >= 0) ? this._fsActiveIdx : 0;
            this.updateFullscreenLines(idx);
            return;
        }

        if (btn) {
            btn.classList.remove('disabled');
            btn.disabled = false;
            btn.title = 'Toggle Lyrics Sync';
        }

        if (this.isSyncEnabled) {
            if (btn) btn.classList.add('active');
            if (label) label.textContent = 'Lyrics Sync: Enabled';
            if (centerBox) {
                centerBox.classList.remove('free-scroll-mode');
                centerBox.scrollTop = 0;
            }
            if (this.el.fs5lineWrapper) {
                this.el.fs5lineWrapper.style.transition = '';
            }
            this._lastRenderedFsIdx = -999;
            const idx = (this._fsActiveIdx >= 0) ? this._fsActiveIdx : 0;
            this.updateFullscreenLines(idx);
        } else {
            if (btn) btn.classList.remove('active');
            if (label) label.textContent = 'Lyrics Sync: Disabled';
            if (centerBox) {
                centerBox.classList.add('free-scroll-mode');
            }
            const idx = (this._fsActiveIdx >= 0) ? this._fsActiveIdx : 0;
            this.updateFullscreenLines(idx);
        }
    }

    /* ======================= DB load ======================= */

    async loadSongsFromDB() {
        const rawSongs = await this.getSongsFromDB();
        const seen = new Set();
        this.songs = [];
        for (const s of rawSongs) {
            const key = (s.filePath || s.fileUrl || (s.title + '___' + s.artist)).toLowerCase();
            if (!seen.has(key)) {
                seen.add(key);
                this.songs.push(s);
            }
        }

        // If duplicate songs were stored in DB from previous scans/races, clean and resync DB
        if (this.songs.length < rawSongs.length) {
            await this.clearSongsDB();
            const ids = await this.saveSongsToDBBatch(this.songs);
            this.songs.forEach((s, i) => { s.id = ids[i]; });
        }

        const savedFolder = localStorage.getItem('melosik_folder_path') || '';
        this.currentFolderPath = savedFolder;
        if (localStorage.getItem('melosik_shuffle') === '1') {
            this.isShuffle = true;
            this.shuffleManager.enabled = true;
            this.updateShuffleUI();
        }
        if (this.el.fsOverlay) this.el.fsOverlay.style.display = 'none';
        this.isFullscreen = false;

        this.render();
        if (this.songs && this.songs.length > 0) {
            this.hideWelcomeScreen();
            this.restoreLastPlayed();
        } else if (!savedFolder) {
            this.showWelcomeScreen();
        }
        this.hideLoadingSkeleton();
    }

    setSidebarCollapsed(collapsed) {
        document.body.classList.toggle('sidebar-collapsed', !!collapsed);
        try {
            localStorage.setItem('melosik_sidebar_collapsed', collapsed ? '1' : '0');
        } catch { }
        const btn = document.getElementById('btn-toggle-sidebar');
        if (btn) {
            btn.title = collapsed ? 'Expand Sidebar' : 'Collapse Sidebar';
        }
    }

    toggleSidebar() {
        this.setSidebarCollapsed(!document.body.classList.contains('sidebar-collapsed'));
    }

    applyFullscreenLinesCount(count, persist = true) {
        const valid = (count === 3 || count === 5 || count === 7) ? count : 5;
        this.fsVisibleLines = valid;
        document.querySelectorAll('[data-fs-lines]').forEach(btn => {
            btn.classList.toggle('active', parseInt(btn.getAttribute('data-fs-lines'), 10) === valid);
        });
        if (persist) {
            try { localStorage.setItem('melosik_fs_lines', String(valid)); } catch { }
        }
        if (this.isFullscreen && this.el.fs5lineWrapper) {
            this._lastRenderedFsIdx = -999;
            this.updateFullscreenLines(this._fsActiveIdx >= 0 ? this._fsActiveIdx : 0);
        }
    }

    _clearFullscreenCursorHide() {
        if (this._fsCursorTimer) {
            clearTimeout(this._fsCursorTimer);
            this._fsCursorTimer = null;
        }
        if (this.el.fsOverlay) {
            this.el.fsOverlay.classList.remove('fs-hide-cursor');
        }
    }

    _resetFullscreenCursorTimer() {
        this._clearFullscreenCursorHide();
        if (!this.isFullscreen || !this.el.fsOverlay) return;
        if (!this.audio || this.audio.paused) return;
        this._fsCursorTimer = setTimeout(() => {
            if (this.isFullscreen && this.audio && !this.audio.paused && this.el.fsOverlay) {
                this.el.fsOverlay.classList.add('fs-hide-cursor');
            }
        }, 2000);
    }

    /* ======================= Auto-Update UI ======================= */

    checkForUpdates(manual = false) {
        const statusEl = document.getElementById('settings-update-status');
        if (manual && statusEl) {
            statusEl.textContent = 'Checking 192.168.1.14 → 10.8.0.1 → Public IP...';
        }
        let publicUrl = '';
        try { publicUrl = (localStorage.getItem('melosik_update_public_url') || '').trim(); } catch { }
        if (window.chrome && window.chrome.webview) {
            window.chrome.webview.postMessage(JSON.stringify({
                type: 'CHECK_UPDATES',
                publicUrl: publicUrl,
                manual: !!manual
            }));
        } else if (manual && statusEl) {
            statusEl.textContent = 'Update check requires the desktop app.';
        }
    }

    handleUpdateCheckResult(data) {
        const statusEl = document.getElementById('settings-update-status');
        const verTag = document.getElementById('settings-app-version');
        if (verTag && data.currentVersion) verTag.textContent = `v${data.currentVersion}`;

        if (data.status === 'available') {
            this._latestUpdateInfo = data;
            const banner = document.getElementById('update-banner');
            const verPill = document.getElementById('update-banner-version');
            const summaryEl = document.getElementById('update-banner-summary');
            if (verPill) verPill.textContent = `v${data.version}`;
            if (summaryEl) summaryEl.textContent = data.summary || `Version ${data.version} is ready to install.`;
            if (banner) banner.style.display = 'flex';
            if (statusEl) {
                statusEl.textContent = `Update v${data.version} available (via ${data.source || 'server'}).`;
            }
        } else if (data.status === 'up_to_date') {
            if (data.manual && statusEl) {
                statusEl.textContent = `Up to date (v${data.currentVersion}) · Checked via ${data.source || 'server'}.`;
            }
        } else if (data.manual && statusEl) {
            statusEl.textContent = 'Could not reach update servers (192.168.1.14 / 10.8.0.1 / Public IP).';
        }
    }

    openUpdateDetailsModal() {
        const info = this._latestUpdateInfo;
        const modal = document.getElementById('update-details-modal');
        if (!info || !modal) return;
        const verEl = document.getElementById('update-modal-versions');
        const dateEl = document.getElementById('update-modal-date');
        const sizeEl = document.getElementById('update-modal-size');
        const srcEl = document.getElementById('update-modal-source');
        const sumEl = document.getElementById('update-modal-summary');
        const listEl = document.getElementById('update-highlights-list');

        if (verEl) verEl.textContent = `v${info.currentVersion || '2.0.0'} → v${info.version}`;
        if (dateEl) {
            dateEl.textContent = info.releaseDate || '';
            dateEl.style.display = info.releaseDate ? 'inline-flex' : 'none';
        }
        if (sizeEl) {
            sizeEl.textContent = info.size || '';
            sizeEl.style.display = info.size ? 'inline-flex' : 'none';
        }
        if (srcEl) {
            srcEl.textContent = info.source ? `via ${info.source}` : '';
            srcEl.style.display = info.source ? 'inline-flex' : 'none';
        }
        if (sumEl) sumEl.textContent = info.summary || `Melosik Pro v${info.version} includes improvements and fixes.`;
        if (listEl) {
            const items = Array.isArray(info.highlights) && info.highlights.length
                ? info.highlights
                : ['Performance improvements and bug fixes.'];
            listEl.innerHTML = items.map(h => `<li>${this.escapeHtml(h)}</li>`).join('');
        }
        modal.style.display = 'flex';
    }

    closeUpdateDetailsModal() {
        const modal = document.getElementById('update-details-modal');
        if (modal) modal.style.display = 'none';
    }

    triggerInstallUpdate() {
        const info = this._latestUpdateInfo;
        if (!info || !info.downloadUrl) return;
        const btn = document.getElementById('btn-update-install');
        const track = document.getElementById('update-progress-track');
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Downloading...';
        }
        if (track) track.style.display = 'block';
        if (window.chrome && window.chrome.webview) {
            window.chrome.webview.postMessage(JSON.stringify({
                type: 'INSTALL_UPDATE',
                downloadUrl: info.downloadUrl,
                version: info.version || ''
            }));
        }
    }

    handleUpdateDownloadProgress(data) {
        const btn = document.getElementById('btn-update-install');
        const track = document.getElementById('update-progress-track');
        const fill = document.getElementById('update-progress-fill');
        const pct = Math.max(0, Math.min(100, Number(data.percent) || 0));
        if (track) track.style.display = 'block';
        if (fill) fill.style.width = `${pct}%`;
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> ${this.escapeHtml(data.status || (pct + '%'))}`;
        }
    }

    handleUpdateDownloadError(data) {
        const btn = document.getElementById('btn-update-install');
        const track = document.getElementById('update-progress-track');
        const summaryEl = document.getElementById('update-banner-summary');
        if (track) track.style.display = 'none';
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-rotate-right"></i> Retry';
        }
        if (summaryEl) {
            summaryEl.textContent = `Update failed: ${data.message || 'Download error'}`;
        }
    }
}

const app = new MelosikApp();
