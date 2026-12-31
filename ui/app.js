/* VK Player — интерфейсный контроллер.
 * Вся музыкальная логика находится в Rust-модулях (audio_engine, library, playback,
 * playlist, metadata, settings); этот файл только отображает состояние и вызывает команды. */
(() => {
  'use strict';

  const TAURI = window.__TAURI__ || null;
  const invoke = TAURI && TAURI.core ? TAURI.core.invoke.bind(TAURI.core) : null;
  const listen = TAURI && TAURI.event ? TAURI.event.listen.bind(TAURI.event) : null;
  const icon = (name, cls = '') => (typeof window.icon === 'function' ? window.icon(name, cls) : '');
  const $ = (id) => document.getElementById(id);

  const el = {
    app: $('app'), titlebar: $('titlebar'), winMin: $('winMin'), winMax: $('winMax'), winClose: $('winClose'),
    workspace: $('workspace'), searchInput: $('searchInput'), searchClear: $('searchClear'),
    sortBtn: $('sortBtn'), addFolderBtn: $('addFolderBtn'), scanBanner: $('scanBanner'),
    scanText: $('scanText'), scanCount: $('scanCount'),
    trackViewport: $('trackViewport'), trackSpacer: $('trackSpacer'), trackRows: $('trackRows'),
    emptyState: $('emptyState'), emptyAddBtn: $('emptyAddBtn'),
    playlistBtn: $('playlistBtn'), playlistName: $('playlistName'), listCount: $('listCount'),
    favBtn: $('favBtn'), moreBtn: $('moreBtn'), fullscreenBtn: $('fullscreenBtn'),
    coverShell: $('coverShell'), coverImage: $('coverImage'),
    trackTitle: $('trackTitle'), trackArtist: $('trackArtist'),
    seek: $('seek'), timeCurrent: $('timeCurrent'), timeTotal: $('timeTotal'),
    shuffleBtn: $('shuffleBtn'), prevBtn: $('prevBtn'), playBtn: $('playBtn'), nextBtn: $('nextBtn'), repeatBtn: $('repeatBtn'),
    volumeIcon: $('volumeIcon'), volume: $('volume'), miniBtn: $('miniBtn'),
    miniView: $('miniView'), miniCover: $('miniCover'), miniFallback: $('miniFallback'),
    miniTitle: $('miniTitle'), miniArtist: $('miniArtist'), miniPlay: $('miniPlay'), miniNext: $('miniNext'), miniRestore: $('miniRestore'),
    bgA: $('bgA'), bgB: $('bgB'),
    toastStack: $('toastStack'), popoverRoot: $('popoverRoot'), modalRoot: $('modalRoot'),
  };
  el.miniArt = el.miniView.querySelector('.mini-art');
  el.emptyTitle = el.emptyState.querySelector('h2');
  el.emptyText = el.emptyState.querySelector('p');

  const DEFAULT_SETTINGS = { volume: 0.8, shuffle: false, repeat: 'off', sortBy: 'title', sortDir: 'asc', view: 'all', alwaysOnTop: false };
  const SORT_LABELS = { title: 'по названию', artist: 'по исполнителю', album: 'по альбому', duration: 'по длительности', added: 'по дате добавления' };
  const REPEAT_LABELS = { off: 'Повтор выключен', all: 'Повтор всех треков', one: 'Повтор одной композиции' };
  const SORTER = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });

  const state = {
    tracks: [], byId: new Map(), folders: [], playlists: [],
    playlistIds: null, playlistIdSet: null,
    settings: { ...DEFAULT_SETTINGS },
    visibleTracks: [], baseCount: 0,
    search: '',
    playback: { currentId: null, playing: false, paused: false, position: 0, duration: 0, volume: 0.8, shuffle: false, repeatMode: 'off', finished: false, error: null },
    nowPlayingSnapshot: null,
    coverCache: new Map(), coverLoading: new Map(), coverGen: 0,
    rowH: 72, renderedRange: null,
    popover: null, menuTrackId: null,
    heroCoverKey: null, heroCoverToken: 0, bgIndex: 0,
    scanning: false, addDialogOpen: false,
    polling: false, pollTimer: 0, pollFailShown: false,
    lastPlayStamp: null, lastShownError: null,
    uiPlaying: null, uiVolumeZero: null, uiHeroTitle: null, uiHeroArtist: null,
    seekDragging: false, fullscreen: false, maximized: false, mini: false,
    booted: false,
  };

  /* ─────────────────────────── общие помощники ─────────────────────────── */

  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  function errText(error) {
    if (typeof error === 'string') return error;
    if (error && typeof error.message === 'string') return error.message;
    try { return JSON.stringify(error); } catch (_) { return String(error); }
  }

  function plural(n, one, few, many) {
    const abs = Math.abs(n) % 100;
    const last = abs % 10;
    if (abs > 10 && abs < 20) return many;
    if (last > 1 && last < 5) return few;
    if (last === 1) return one;
    return many;
  }
  const tracksWord = (n) => plural(n, 'трек', 'трека', 'треков');

  function fmtTime(seconds) {
    let total = Number(seconds);
    if (!Number.isFinite(total) || total < 0) total = 0;
    total = Math.floor(total);
    const m = Math.floor(total / 60);
    const s = total % 60;
    if (m >= 60) return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function shortFolder(path) {
    const text = String(path || '').replace(/[\\/]+$/, '');
    const parts = text.split(/[\\/]/).filter(Boolean);
    const last = parts.length ? parts[parts.length - 1] : text;
    return /^[A-Za-z]:$/.test(last) ? `${last}\\` : (last || text);
  }

  function clampText(text, length) {
    const s = String(text == null ? '' : text);
    return s.length > length ? `${s.slice(0, length - 1)}…` : s;
  }

  function updateRangeFill(input) {
    const min = parseFloat(input.min) || 0;
    const max = parseFloat(input.max) || 100;
    const value = parseFloat(input.value) || 0;
    const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
    input.style.setProperty('--pct', `${clamp(pct, 0, 100).toFixed(2)}%`);
  }

  function hydrateIcons(root) {
    root.querySelectorAll('[data-icon]').forEach((node) => {
      const name = node.getAttribute('data-icon');
      if (name) node.innerHTML = icon(name, node.getAttribute('data-icon-class') || '');
    });
  }

  function toast(message, opts = {}) {
    const text = String(message == null ? '' : message);
    if (!text || !el.toastStack) return;
    const visible = Array.from(el.toastStack.children).find((n) => n.dataset.text === text && !n.classList.contains('out'));
    if (visible) return;
    while (el.toastStack.children.length >= 4) el.toastStack.firstElementChild.remove();
    const node = document.createElement('div');
    node.className = `toast${opts.type === 'error' ? ' error' : ''}`;
    node.dataset.text = text;
    node.setAttribute('role', opts.type === 'error' ? 'alert' : 'status');
    node.textContent = text;
    el.toastStack.appendChild(node);
    const duration = opts.duration != null ? opts.duration : (opts.type === 'error' ? 5200 : 2600);
    setTimeout(() => {
      node.classList.add('out');
      setTimeout(() => node.remove(), 240);
    }, duration);
  }

  async function saveSettingsNow() {
    if (!invoke) return;
    try {
      await invoke('save_settings', { settings: { ...state.settings } });
    } catch (error) {
      toast(`Настройки не сохранены: ${errText(error)}`, { type: 'error' });
    }
  }

  let saveTimer = 0;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveTimer = 0; void saveSettingsNow(); }, 220);
  }

  /* ─────────────────────────── обложки ─────────────────────────── */

  function cacheCover(id, value) {
    if (state.coverCache.has(id)) state.coverCache.delete(id);
    state.coverCache.set(id, value);
    while (state.coverCache.size > 500) {
      const oldest = state.coverCache.keys().next().value;
      state.coverCache.delete(oldest);
    }
  }

  function clearCoverCache() {
    state.coverCache.clear();
    state.coverLoading.clear();
    state.coverGen += 1;
    state.heroCoverKey = null;
    state.heroCoverToken += 1;
  }

  function getCover(id) {
    if (state.coverCache.has(id)) return Promise.resolve(state.coverCache.get(id));
    if (state.coverLoading.has(id)) return state.coverLoading.get(id);
    const track = state.byId.get(id);
    if (!track || !track.hasCover || !invoke) return Promise.resolve(null);
    const gen = state.coverGen;
    const promise = invoke('get_cover', { id }).then((data) => {
      const value = typeof data === 'string' && data ? data : null;
      if (gen === state.coverGen) {
        cacheCover(id, value);
        state.coverLoading.delete(id);
      }
      return value;
    }).catch(() => {
      if (gen === state.coverGen) {
        cacheCover(id, null);
        state.coverLoading.delete(id);
      }
      return null;
    });
    state.coverLoading.set(id, promise);
    return promise;
  }

  function attachRowCover(id) {
    const track = state.byId.get(id);
    if (!track || !track.hasCover) return;
    const gen = state.coverGen;
    void getCover(id).then((data) => {
      if (!data || gen !== state.coverGen) return;
      const thumb = el.trackRows.querySelector(`.track-thumb[data-thumb="${id}"]`);
      if (!thumb || thumb.querySelector('img')) return;
      const img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      img.src = data;
      thumb.replaceChildren(img);
    });
  }

  function setBackdrop(dataUrl) {
    const layers = [el.bgA, el.bgB];
    const next = state.bgIndex === 0 ? 1 : 0;
    state.bgIndex = next;
    layers[next].style.backgroundImage = dataUrl ? `url("${dataUrl}")` : '';
    layers[next].classList.add('visible');
    layers[1 - next].classList.remove('visible');
  }

  function applyCoverVisuals(track, data, token) {
    if (token !== state.heroCoverToken) return;
    if (data) {
      const alt = `Обложка: ${track ? track.title : ''}`;
      el.coverImage.src = data;
      el.coverImage.alt = alt;
      el.coverImage.classList.add('visible');
      el.coverShell.classList.add('has-image');
      el.miniCover.src = data;
      el.miniCover.alt = alt;
      el.miniArt.classList.add('has-image');
    } else {
      el.coverImage.classList.remove('visible');
      el.coverShell.classList.remove('has-image');
      el.coverImage.removeAttribute('src');
      el.coverImage.alt = '';
      el.miniCover.classList.remove('visible');
      el.miniCover.removeAttribute('src');
      el.miniCover.alt = '';
      el.miniArt.classList.remove('has-image');
    }
    setBackdrop(data || null);
  }

  async function applyHeroCover(track) {
    const token = ++state.heroCoverToken;
    if (!track || !track.hasCover) {
      applyCoverVisuals(track, null, token);
      return;
    }
    const data = await getCover(track.id).catch(() => null);
    if (token !== state.heroCoverToken) return;
    applyCoverVisuals(track, data, token);
  }

  /* ─────────────────────────── список и герой ─────────────────────────── */

  function currentTrack() {
    const id = state.playback ? state.playback.currentId : null;
    if (id == null) return null;
    return state.byId.get(id) || state.nowPlayingSnapshot || null;
  }

  function displayedTrack() {
    const s = state.playback;
    if (s && s.currentId != null) return state.byId.get(s.currentId) || state.nowPlayingSnapshot || null;
    return state.visibleTracks.length ? state.visibleTracks[0] : null;
  }

  function updateSnapshot(s) {
    const id = s ? s.currentId : null;
    if (id == null) { state.nowPlayingSnapshot = null; return; }
    const track = state.byId.get(id);
    if (track) { state.nowPlayingSnapshot = track; return; }
    if (!state.nowPlayingSnapshot || state.nowPlayingSnapshot.id !== id) {
      state.nowPlayingSnapshot = {
        id, title: 'Трек недоступен', artist: 'Файл отсутствует в библиотеке', album: '',
        duration: Number(s.duration) || 0, favorite: false, hasCover: false, folder: '', addedAt: 0, _missing: true,
      };
    }
  }

  function updateHero() {
    const track = displayedTrack();
    const title = track ? (track.title || 'Без названия') : 'Выберите трек';
    const artist = track ? (track.artist || 'Неизвестный исполнитель') : 'Локальная музыкальная библиотека';
    if (state.uiHeroTitle !== title) {
      state.uiHeroTitle = title;
      el.trackTitle.textContent = title;
      el.trackTitle.title = title;
      el.miniTitle.textContent = title;
      el.miniTitle.title = title;
    }
    if (state.uiHeroArtist !== artist) {
      state.uiHeroArtist = artist;
      el.trackArtist.textContent = artist;
      el.trackArtist.title = artist;
      el.miniArtist.textContent = artist;
      el.miniArtist.title = artist;
    }
    const inLibrary = !!track && state.byId.has(track.id);
    const favorite = !!(track && track.favorite);
    el.favBtn.disabled = !inLibrary;
    el.favBtn.setAttribute('aria-pressed', favorite ? 'true' : 'false');
    el.favBtn.setAttribute('aria-label', favorite ? 'Убрать из избранного' : 'Добавить в избранное');
    el.favBtn.title = favorite ? 'Убрать из избранного' : 'В избранное';
    const key = track ? `${track.id}:${track.hasCover ? 1 : 0}` : 'none';
    if (state.heroCoverKey !== key) {
      state.heroCoverKey = key;
      void applyHeroCover(track);
    }
  }

  function viewName() {
    const view = state.settings.view;
    if (view === 'favorites') return 'Избранное';
    if (view.startsWith('playlist:')) {
      const id = Number(view.slice(9));
      const playlist = state.playlists.find((p) => p.id === id);
      return playlist ? playlist.name : 'Вся музыка';
    }
    return 'Вся музыка';
  }

  function buildVisible() {
    const settings = state.settings;
    let base = state.tracks;
    if (settings.view === 'favorites') {
      base = base.filter((t) => t.favorite);
    } else if (settings.view.startsWith('playlist:')) {
      const ids = state.playlistIdSet || new Set();
      base = base.filter((t) => ids.has(t.id));
    }
    state.baseCount = base.length;
    const query = state.search.trim().toLocaleLowerCase('ru');
    if (query) {
      const tokens = query.split(/\s+/).filter(Boolean);
      base = base.filter((t) => {
        const haystack = `${t.title || ''} ${t.artist || ''} ${t.album || ''}`.toLocaleLowerCase('ru');
        return tokens.every((token) => haystack.includes(token));
      });
    }
    const key = settings.sortBy;
    const direction = settings.sortDir === 'desc' ? -1 : 1;
    const rows = base.slice();
    rows.sort((a, b) => {
      let result = 0;
      if (key === 'duration') {
        result = (Number(a.duration) || 0) - (Number(b.duration) || 0);
      } else if (key === 'added') {
        result = (Number(a.addedAt) || 0) - (Number(b.addedAt) || 0);
      } else {
        const av = String(a[key] || '').trim();
        const bv = String(b[key] || '').trim();
        if (!av && bv) result = 1;
        else if (av && !bv) result = -1;
        else result = SORTER.compare(av, bv);
        if (result === 0 && key !== 'title') result = SORTER.compare(String(a.title || ''), String(b.title || ''));
        if (result === 0 && key !== 'artist') result = SORTER.compare(String(a.artist || ''), String(b.artist || ''));
      }
      if (result === 0) result = a.id - b.id;
      return result * direction;
    });
    state.visibleTracks = rows;
  }

  function updateFooter() {
    const total = state.visibleTracks.length;
    if (state.search.trim() && total !== state.baseCount) {
      el.listCount.textContent = `Найдено: ${total} из ${state.baseCount}`;
    } else {
      el.listCount.textContent = `Всего: ${total} ${tracksWord(total)}`;
    }
    el.playlistName.textContent = viewName();
    el.playlistBtn.title = `Плейлист: ${viewName()}`;
  }

  function updateEmpty() {
    const count = state.visibleTracks.length;
    el.trackViewport.hidden = count === 0;
    if (count > 0) {
      el.emptyState.hidden = true;
      return;
    }
    el.emptyState.hidden = false;
    const view = state.settings.view;
    let title = 'Нет треков';
    let text = '';
    let showAdd = false;
    if (!state.tracks.length) {
      title = 'Библиотека пуста';
      text = 'Добавьте папку с музыкой — плеер прочитает теги, обложки и длительность сам.';
      showAdd = true;
    } else if (state.search.trim() && state.baseCount > 0) {
      title = 'Ничего не найдено';
      text = 'Попробуйте изменить запрос или очистить поиск.';
    } else if (view === 'favorites') {
      title = 'В избранном пока пусто';
      text = 'Нажмите на сердечко рядом с треком или в плеере — композиция появится здесь.';
    } else if (view.startsWith('playlist:')) {
      title = 'В плейлисте пока нет треков';
      text = 'Добавьте композиции через меню «⋯» рядом с треком в общем списке.';
    } else {
      text = 'Добавьте папку с музыкой, чтобы начать слушать.';
      showAdd = true;
    }
    el.emptyTitle.textContent = title;
    el.emptyText.textContent = text;
    el.emptyAddBtn.hidden = !showAdd;
  }

  function measureRowHeight() {
    const probe = document.createElement('div');
    probe.className = 'track-row';
    probe.style.cssText = 'position:fixed;left:0;right:0;top:0;visibility:hidden;pointer-events:none;z-index:-1;';
    document.body.appendChild(probe);
    const height = probe.getBoundingClientRect().height;
    probe.remove();
    return height > 10 ? height : 72;
  }

  function visibleRange() {
    const total = state.visibleTracks.length;
    if (!total) return [0, 0];
    const vp = el.trackViewport;
    const scrollTop = Math.max(0, vp.scrollTop || 0);
    const height = vp.clientHeight || 600;
    const overscan = 3;
    const first = Math.max(0, Math.floor(scrollTop / state.rowH) - overscan);
    const last = Math.min(total, Math.ceil((scrollTop + height) / state.rowH) + overscan);
    return [first, Math.max(last, Math.min(total, first + 1))];
  }

  function currentActiveId() {
    const s = state.playback;
    if (s && s.currentId != null) return s.currentId;
    return state.visibleTracks.length ? state.visibleTracks[0].id : null;
  }

  function renderRows() {
    const tracks = state.visibleTracks;
    el.trackSpacer.style.height = `${tracks.length * state.rowH}px`;
    if (!tracks.length) {
      el.trackRows.innerHTML = '';
      state.renderedRange = null;
      return;
    }
    const [first, last] = visibleRange();
    state.renderedRange = [first, last];
    const activeId = currentActiveId();
    const s = state.playback;
    const parts = [];
    const pendingCovers = [];
    for (let i = first; i < last; i += 1) {
      const t = tracks[i];
      const active = t.id === activeId;
      const cached = state.coverCache.get(t.id);
      const thumb = cached
        ? `<img src="${cached}" alt="" draggable="false">`
        : `<span class="thumb-placeholder">${icon('music-2')}</span>`;
      if (t.hasCover && !cached) pendingCovers.push(t.id);
      const showEq = !!s && s.currentId === t.id && !s.finished && (s.playing || s.paused);
      const eq = showEq ? `<span class="track-eq${s.playing && !s.paused ? '' : ' paused'}" aria-hidden="true"><span></span><span></span><span></span><span></span></span>` : '';
      const title = t.title || 'Без названия';
      const artist = t.artist || 'Неизвестный исполнитель';
      parts.push(`<div class="track-row${active ? ' active' : ''}" role="listitem" tabindex="0" data-id="${t.id}" data-index="${i}" aria-current="${active ? 'true' : 'false'}" style="top:${Math.round(i * state.rowH)}px">
  <div class="track-thumb" data-thumb="${t.id}">${thumb}</div>
  <div class="track-main"><span class="track-title" title="${esc(title)}">${esc(title)}</span><span class="track-artist" title="${esc(artist)}">${esc(artist)}</span></div>
  <div class="track-side">${eq}<span class="track-duration">${fmtTime(t.duration)}</span><button class="track-more${state.menuTrackId === t.id ? ' menu-open' : ''}" type="button" data-more-track="${t.id}" aria-label="Действия с треком" title="Ещё">${icon('ellipsis', 'dots')}</button></div>
</div>`);
    }
    el.trackRows.innerHTML = parts.join('');
    pendingCovers.forEach(attachRowCover);
  }

  function recompute({ resetScroll = false } = {}) {
    buildVisible();
    if (resetScroll) el.trackViewport.scrollTop = 0;
    el.trackSpacer.style.height = `${state.visibleTracks.length * state.rowH}px`;
    updateFooter();
    updateEmpty();
    renderRows();
    updateHero();
    updateTransport(state.playback);
  }

  /* ─────────────────────────── воспроизведение ─────────────────────────── */

  function updatePlayButtons(playing) {
    if (state.uiPlaying === playing) return;
    state.uiPlaying = playing;
    const label = playing ? 'Пауза' : 'Воспроизвести';
    const name = playing ? 'pause' : 'play';
    el.playBtn.innerHTML = icon(name, 'filled');
    el.miniPlay.innerHTML = icon(name, 'filled');
    el.playBtn.setAttribute('aria-label', label);
    el.playBtn.title = label;
    el.miniPlay.setAttribute('aria-label', label);
    el.miniPlay.title = label;
  }

  function updateTransport(s) {
    s = s || state.playback || {};
    const current = s.currentId != null;
    const track = displayedTrack();
    const playing = !!s.playing && !s.paused && !s.finished;
    const duration = current
      ? (Number(s.duration) > 0 ? Number(s.duration) : (Number(track && track.duration) || 0))
      : (Number(track && track.duration) || 0);
    const position = current ? clamp(Number(s.position) || 0, 0, duration || 0) : 0;
    updatePlayButtons(playing);
    el.timeTotal.textContent = fmtTime(duration);
    if (!state.seekDragging) {
      const usable = current && duration > 0;
      el.seek.disabled = !usable;
      el.seek.max = String(usable ? duration : 1);
      el.seek.value = String(usable ? position : 0);
      el.timeCurrent.textContent = fmtTime(usable ? position : 0);
      updateRangeFill(el.seek);
    }
  }

  function applyPlayback(s, force = false) {
    if (!s || typeof s !== 'object') return;
    state.playback = s;
    updateSnapshot(s);
    const stamp = [s.currentId == null ? '' : s.currentId, s.playing ? 1 : 0, s.paused ? 1 : 0, s.finished ? 1 : 0].join('|');
    const changed = force || stamp !== state.lastPlayStamp;
    if (changed) {
      state.lastPlayStamp = stamp;
      renderRows();
      updateHero();
    }
    updateTransport(s);
    if (s.error) {
      if (s.error !== state.lastShownError) {
        state.lastShownError = s.error;
        toast(s.error, { type: 'error', duration: 5200 });
      }
    } else {
      state.lastShownError = null;
    }
  }

  async function refreshPlayback() {
    if (state.polling || !invoke) return;
    state.polling = true;
    try {
      const s = await invoke('get_playback_state');
      state.pollFailShown = false;
      applyPlayback(s);
    } catch (error) {
      if (!state.pollFailShown) {
        state.pollFailShown = true;
        toast(`Аудиодвижок не отвечает: ${errText(error)}`, { type: 'error' });
      }
    } finally {
      state.polling = false;
    }
  }

  function startPolling() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(() => { void refreshPlayback(); }, 250);
  }

  async function runPlayback(command, args) {
    if (!invoke) return false;
    try {
      await invoke(command, args);
    } catch (error) {
      toast(errText(error), { type: 'error' });
      return false;
    }
    await refreshPlayback();
    return true;
  }

  async function startVisibleAt(index) {
    const ids = state.visibleTracks.map((t) => t.id);
    if (!ids.length) {
      toast('Нет треков для воспроизведения', { duration: 1800 });
      return;
    }
    const start = clamp(index, 0, ids.length - 1);
    await runPlayback('play_queue', { ids, start });
  }

  async function onPlayPause() {
    const s = state.playback || {};
    if (s.currentId != null && !s.finished) {
      await runPlayback('toggle_playback');
      return;
    }
    if (state.visibleTracks.length) {
      let index = 0;
      if (s.currentId != null) {
        const found = state.visibleTracks.findIndex((t) => t.id === s.currentId);
        index = found >= 0 ? found : 0;
      }
      await startVisibleAt(index);
      return;
    }
    if (s.currentId != null) {
      await runPlayback('toggle_playback');
      return;
    }
    toast('Нет треков для воспроизведения', { duration: 1800 });
  }

  async function onNext() {
    if (state.playback.currentId == null) { await startVisibleAt(0); return; }
    await runPlayback('next_track');
  }

  async function onPrev() {
    if (state.playback.currentId == null) { await startVisibleAt(state.visibleTracks.length - 1); return; }
    await runPlayback('prev_track');
  }

  async function activateRow(id) {
    const index = state.visibleTracks.findIndex((t) => t.id === id);
    if (index < 0) return;
    const s = state.playback || {};
    if (s.currentId === id && !s.finished) {
      await runPlayback('toggle_playback');
    } else {
      await startVisibleAt(index);
    }
  }

  async function toggleFavorite(trackId) {
    const track = state.byId.get(trackId);
    if (!track) return;
    const next = !track.favorite;
    try {
      await invoke('toggle_favorite', { id: trackId, favorite: next });
    } catch (error) {
      toast(errText(error), { type: 'error' });
      return;
    }
    track.favorite = next;
    toast(next ? 'Добавлено в избранное' : 'Удалено из избранного', { duration: 1700 });
    if (state.settings.view === 'favorites') {
      recompute({ resetScroll: false });
    } else {
      renderRows();
      updateHero();
      updateFooter();
    }
  }

  /* ─────────────────────────── режимы и настройки ─────────────────────────── */

  function updateModeButtons() {
    const settings = state.settings;
    el.shuffleBtn.setAttribute('aria-pressed', settings.shuffle ? 'true' : 'false');
    el.shuffleBtn.setAttribute('aria-label', settings.shuffle ? 'Перемешивание включено' : 'Перемешивание выключено');
    el.shuffleBtn.title = settings.shuffle ? 'Перемешивание: включено' : 'Перемешивание: выключено';
    const mode = settings.repeat;
    el.repeatBtn.innerHTML = icon(mode === 'one' ? 'repeat-1' : 'repeat-2');
    el.repeatBtn.setAttribute('aria-pressed', mode !== 'off' ? 'true' : 'false');
    el.repeatBtn.setAttribute('aria-label', REPEAT_LABELS[mode] || REPEAT_LABELS.off);
    el.repeatBtn.title = REPEAT_LABELS[mode] || REPEAT_LABELS.off;
  }

  function updateVolumeUi() {
    const volume = clamp(Number(state.settings.volume) || 0, 0, 1);
    const zero = volume <= 0.0001;
    if (state.uiVolumeZero !== zero) {
      state.uiVolumeZero = zero;
      el.volumeIcon.innerHTML = icon(zero ? 'volume-x' : 'volume-2');
    }
    el.volumeIcon.title = zero ? 'Звук выключен' : `Громкость: ${Math.round(volume * 100)}%`;
  }

  function updateSortButtonTitle() {
    const s = state.settings;
    el.sortBtn.title = `Сортировка: ${SORT_LABELS[s.sortBy] || SORT_LABELS.title}, ${s.sortDir === 'desc' ? 'по убыванию' : 'по возрастанию'}`;
  }

  function updateAlwaysOnTopUi() {
    el.moreBtn.title = state.settings.alwaysOnTop ? 'Ещё · окно поверх всех' : 'Ещё';
  }

  function updateFullscreenButton() {
    el.fullscreenBtn.innerHTML = icon(state.fullscreen ? 'minimize-2' : 'maximize-2');
    const label = state.fullscreen ? 'Выйти из полноэкранного режима' : 'Полный экран';
    el.fullscreenBtn.setAttribute('aria-label', label);
    el.fullscreenBtn.title = label;
  }

  async function onShuffle() {
    state.settings.shuffle = !state.settings.shuffle;
    updateModeButtons();
    persist();
    try { await invoke('set_shuffle', { enabled: state.settings.shuffle }); }
    catch (error) { toast(errText(error), { type: 'error' }); }
    toast(state.settings.shuffle ? 'Перемешивание включено' : 'Перемешивание выключено', { duration: 1500 });
    await refreshPlayback();
  }

  async function onRepeat() {
    const order = ['off', 'all', 'one'];
    const next = order[(order.indexOf(state.settings.repeat) + 1) % order.length];
    state.settings.repeat = next;
    updateModeButtons();
    persist();
    try { await invoke('set_repeat', { mode: next }); }
    catch (error) { toast(errText(error), { type: 'error' }); }
    toast(REPEAT_LABELS[next], { duration: 1500 });
    await refreshPlayback();
  }

  function onVolumeInput() {
    const value = clamp(parseFloat(el.volume.value) || 0, 0, 1);
    state.settings.volume = value;
    updateRangeFill(el.volume);
    updateVolumeUi();
    if (invoke) {
      invoke('set_volume', { volume: value }).catch((error) => {
        toast(`Громкость: ${errText(error)}`, { type: 'error', duration: 3000 });
      });
    }
    persist();
  }

  function onSeekInput() {
    const s = state.playback || {};
    if (s.currentId == null) return;
    state.seekDragging = true;
    const value = parseFloat(el.seek.value) || 0;
    updateRangeFill(el.seek);
    el.timeCurrent.textContent = fmtTime(value);
  }

  async function onSeekChange() {
    const s = state.playback || {};
    if (s.currentId == null) { state.seekDragging = false; return; }
    const value = parseFloat(el.seek.value) || 0;
    try { await invoke('seek_playback', { seconds: value }); }
    catch (error) { toast(errText(error), { type: 'error' }); }
    state.seekDragging = false;
    void refreshPlayback();
  }

  /* ─────────────────────────── библиотека и сканирование ─────────────────────────── */

  async function syncPlaylistViewIds() {
    const view = state.settings.view;
    if (!view.startsWith('playlist:')) {
      state.playlistIds = null;
      state.playlistIdSet = null;
      return;
    }
    const id = Number(view.slice(9));
    if (!Number.isFinite(id)) {
      state.settings.view = 'all';
      state.playlistIds = null;
      state.playlistIdSet = null;
      persist();
      return;
    }
    try {
      const ids = await invoke('get_playlist_track_ids', { id });
      if (state.settings.view === view) {
        state.playlistIds = Array.isArray(ids) ? ids : [];
        state.playlistIdSet = new Set(state.playlistIds);
      }
    } catch (error) {
      if (state.settings.view === view) {
        state.settings.view = 'all';
        state.playlistIds = null;
        state.playlistIdSet = null;
        persist();
        toast(`Плейлист недоступен: ${errText(error)}`, { type: 'error' });
      }
    }
  }

  async function setView(view) {
    let next = typeof view === 'string' ? view : 'all';
    if (next.startsWith('playlist:')) {
      const id = Number(next.slice(9));
      if (!Number.isFinite(id) || !state.playlists.some((p) => p.id === id)) next = 'all';
    } else if (next !== 'favorites') {
      next = 'all';
    }
    state.settings.view = next;
    await syncPlaylistViewIds();
    persist();
    closePopover({ restoreFocus: false });
    recompute({ resetScroll: true });
    if (state.mini) updateHero();
  }

  function validateView() {
    const view = state.settings.view;
    if (view === 'all' || view === 'favorites') return;
    if (view.startsWith('playlist:')) {
      const id = Number(view.slice(9));
      if (Number.isFinite(id) && state.playlists.some((p) => p.id === id)) return;
    }
    state.settings.view = 'all';
    state.playlistIds = null;
    state.playlistIdSet = null;
    persist();
  }

  async function reloadLibrary({ clearCovers = false } = {}) {
    if (!invoke) return;
    try {
      if (clearCovers) clearCoverCache();
      const [tracks, folders, playlists] = await Promise.all([
        invoke('get_library'),
        invoke('get_folders'),
        invoke('get_playlists'),
      ]);
      state.tracks = Array.isArray(tracks) ? tracks : [];
      state.byId = new Map(state.tracks.map((t) => [t.id, t]));
      state.folders = Array.isArray(folders) ? folders : [];
      state.playlists = Array.isArray(playlists) ? playlists : [];
      validateView();
      await syncPlaylistViewIds();
      updateSnapshot(state.playback);
      recompute({ resetScroll: false });
      renderFoldersModalList();
    } catch (error) {
      toast(`Не удалось загрузить библиотеку: ${errText(error)}`, { type: 'error' });
    }
  }

  let reloadTimer = 0;
  let pendingClearCovers = false;
  function scheduleLibraryReload(clearCovers) {
    pendingClearCovers = pendingClearCovers || clearCovers;
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      reloadTimer = 0;
      const clear = pendingClearCovers;
      pendingClearCovers = false;
      void reloadLibrary({ clearCovers: clear });
    }, 140);
  }

  function syncAddButtons() {
    const disabled = state.scanning || state.addDialogOpen;
    el.addFolderBtn.disabled = disabled;
    el.emptyAddBtn.disabled = disabled;
  }

  function onScanEvent(p) {
    if (!p) return;
    if (p.phase === 'start' || p.phase === 'progress') {
      state.scanning = true;
      el.scanBanner.hidden = false;
      el.scanText.textContent = p.folder ? `Сканирование: ${shortFolder(p.folder)}` : 'Сканирование библиотеки…';
      el.scanCount.textContent = p.total > 0 ? `${Math.min(p.processed || 0, p.total)} / ${p.total}` : '';
      syncAddButtons();
    } else if (p.phase === 'done') {
      state.scanning = false;
      el.scanBanner.hidden = true;
      syncAddButtons();
      const total = Number(p.total) || 0;
      if (total === 0) {
        toast('В папке не найдено поддерживаемых аудиофайлов', { duration: 3200 });
      } else {
        const parts = [];
        if (p.added) parts.push(`новых: ${p.added}`);
        if (p.updated) parts.push(`обновлено: ${p.updated}`);
        if (p.skipped) parts.push(`без изменений: ${p.skipped}`);
        if (p.errors) parts.push(`ошибок: ${p.errors}`);
        const suffix = parts.length ? ` — ${parts.join(', ')}` : '';
        toast(`Сканирование завершено: ${total} ${tracksWord(total)}${suffix}`, {
          type: p.errors ? 'error' : 'info',
          duration: 4200,
        });
      }
      scheduleLibraryReload(false);
    } else if (p.phase === 'error') {
      state.scanning = false;
      el.scanBanner.hidden = true;
      syncAddButtons();
      toast(p.message || 'Не удалось просканировать папку', { type: 'error', duration: 5200 });
      scheduleLibraryReload(false);
    }
  }

  async function addFolder() {
    if (state.scanning || state.addDialogOpen) {
      toast('Сканирование уже выполняется');
      return;
    }
    state.addDialogOpen = true;
    syncAddButtons();
    try {
      const folder = await invoke('add_folder');
      if (folder && !state.scanning) {
        state.scanning = true;
        el.scanBanner.hidden = false;
        el.scanText.textContent = `Сканирование: ${shortFolder(folder)}`;
        el.scanCount.textContent = '';
      }
    } catch (error) {
      toast(errText(error), { type: 'error' });
    } finally {
      state.addDialogOpen = false;
      syncAddButtons();
    }
  }

  async function rescanLibrary() {
    if (state.scanning) {
      toast('Сканирование уже выполняется');
      return;
    }
    try {
      await invoke('rescan_library');
      state.scanning = true;
      if (el.scanBanner.hidden) {
        el.scanBanner.hidden = false;
        el.scanText.textContent = 'Сканирование библиотеки…';
        el.scanCount.textContent = '';
      }
      syncAddButtons();
    } catch (error) {
      toast(errText(error), { type: 'error' });
    }
  }

  async function refreshPlaylists() {
    try {
      const lists = await invoke('get_playlists');
      state.playlists = Array.isArray(lists) ? lists : [];
      validateView();
    } catch (error) {
      toast(`Не удалось обновить плейлисты: ${errText(error)}`, { type: 'error' });
    }
  }

  async function bindTauriEvents() {
    if (!listen) return;
    try {
      await listen('library-scan', (event) => onScanEvent(event.payload));
      await listen('library-updated', () => { scheduleLibraryReload(true); });
    } catch (error) {
      console.error(error);
      toast(`Не удалось подписаться на события библиотеки: ${errText(error)}`, { type: 'error' });
    }
  }

  /* ─────────────────────────── всплывающие меню ─────────────────────────── */

  function closePopover({ restoreFocus = false } = {}) {
    const popover = state.popover;
    if (!popover) return;
    state.popover = null;
    state.menuTrackId = null;
    popover.el.remove();
    el.trackRows.querySelectorAll('.track-more.menu-open').forEach((b) => b.classList.remove('menu-open'));
    if (restoreFocus && popover.anchorEl && popover.anchorEl.isConnected) {
      try { popover.anchorEl.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
    }
  }

  function openPopover(anchor, html, opts = {}) {
    closePopover({ restoreFocus: false });
    const popover = document.createElement('div');
    popover.className = 'popover';
    popover.setAttribute('role', 'menu');
    popover.innerHTML = html;
    el.popoverRoot.appendChild(popover);
    hydrateIcons(popover);
    const anchorEl = anchor && typeof anchor.getBoundingClientRect === 'function' ? anchor : null;
    const rect = anchorEl ? anchorEl.getBoundingClientRect() : (anchor || { left: 0, right: 0, top: 0, bottom: 0 });
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pw = popover.offsetWidth;
    const ph = popover.offsetHeight;
    const side = opts.side || 'bottom';
    const align = opts.align || 'end';
    let left = align === 'start' ? rect.left : rect.right - pw;
    let top = side === 'top' ? rect.top - ph - 8 : rect.bottom + 8;
    if (side === 'bottom' && top + ph > vh - 8) {
      const alternate = rect.top - ph - 8;
      if (alternate >= 8) top = alternate;
    }
    if (side === 'top' && top < 8) {
      const alternate = rect.bottom + 8;
      if (alternate + ph <= vh - 8) top = alternate;
    }
    left = Math.max(8, Math.min(left, vw - pw - 8));
    top = Math.max(8, Math.min(top, vh - ph - 8));
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
    state.popover = { el: popover, trigger: opts.trigger || null, anchorEl, menuTrackId: opts.menuTrackId ?? null };
    return popover;
  }

  const lead = (active) => `<span class="menu-lead">${active ? icon('check') : ''}</span>`;

  function openSortMenu() {
    if (state.popover && state.popover.trigger === el.sortBtn) { closePopover(); return; }
    const s = state.settings;
    const sortItems = Object.keys(SORT_LABELS).map((key) => `<button class="menu-item" type="button" role="menuitemradio" aria-checked="${s.sortBy === key}" data-sort="${key}">${lead(s.sortBy === key)}<span class="menu-label">${esc(SORT_LABELS[key][0].toUpperCase() + SORT_LABELS[key].slice(1))}</span></button>`).join('');
    const dirItems = [['asc', 'По возрастанию'], ['desc', 'По убыванию']].map(([key, label]) => `<button class="menu-item" type="button" role="menuitemradio" aria-checked="${s.sortDir === key}" data-dir="${key}">${lead(s.sortDir === key)}<span class="menu-label">${label}</span></button>`).join('');
    const html = `<div class="menu-heading">Сортировка</div>${sortItems}<div class="menu-sep"></div>${dirItems}`;
    const pop = openPopover(el.sortBtn, html, { trigger: el.sortBtn, align: 'end', side: 'bottom' });
    pop.addEventListener('click', (event) => {
      const sortButton = event.target.closest('[data-sort]');
      const dirButton = event.target.closest('[data-dir]');
      if (!sortButton && !dirButton) return;
      let changed = false;
      if (sortButton) {
        const value = sortButton.getAttribute('data-sort');
        if (SORT_LABELS[value] && state.settings.sortBy !== value) { state.settings.sortBy = value; changed = true; }
      }
      if (dirButton) {
        const value = dirButton.getAttribute('data-dir');
        if ((value === 'asc' || value === 'desc') && state.settings.sortDir !== value) { state.settings.sortDir = value; changed = true; }
      }
      closePopover();
      if (changed) {
        persist();
        updateSortButtonTitle();
        recompute({ resetScroll: true });
      }
    });
  }

  function openMoreMenu() {
    if (state.popover && state.popover.trigger === el.moreBtn) { closePopover(); return; }
    const s = state.settings;
    const html = `<div class="menu-heading">VK Player</div>
      <button class="menu-item" type="button" data-more="add-folder">${icon('folder-plus')}<span class="menu-label">Добавить папку</span></button>
      <button class="menu-item" type="button" data-more="rescan">${icon('refresh-cw')}<span class="menu-label">Обновить библиотеку</span></button>
      <button class="menu-item" type="button" data-more="folders">${icon('folder')}<span class="menu-label">Папки в библиотеке</span><span class="menu-meta">${state.folders.length}</span></button>
      <div class="menu-sep"></div>
      <button class="menu-item" type="button" data-more="top">${icon('pin')}<span class="menu-label">Поверх всех окон</span>${s.alwaysOnTop ? `<span class="menu-check">${icon('check')}</span>` : ''}</button>
      <div class="menu-sep"></div>
      <button class="menu-item" type="button" data-more="about">${icon('info')}<span class="menu-label">О плеере и горячие клавиши</span></button>`;
    const pop = openPopover(el.moreBtn, html, { trigger: el.moreBtn, align: 'end', side: 'bottom' });
    pop.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-more]');
      if (!button) return;
      const action = button.getAttribute('data-more');
      if (action === 'add-folder') { closePopover(); await addFolder(); return; }
      if (action === 'rescan') { closePopover(); await rescanLibrary(); return; }
      if (action === 'folders') { closePopover(); openFoldersModal(); return; }
      if (action === 'top') { closePopover(); await toggleAlwaysOnTop(); return; }
      if (action === 'about') { closePopover(); openAboutModal(); }
    });
  }

  function openPlaylistMenu() {
    if (state.popover && state.popover.trigger === el.playlistBtn) { closePopover(); return; }
    const view = state.settings.view;
    const favorites = state.tracks.filter((t) => t.favorite).length;
    const viewItem = (key, label, count) => `<button class="menu-item" type="button" role="menuitemradio" aria-checked="${view === key}" data-view="${esc(key)}">${lead(view === key)}<span class="menu-label">${esc(label)}</span><span class="menu-meta">${count}</span></button>`;
    const playlists = state.playlists.map((p) => {
      const key = `playlist:${p.id}`;
      return `<div class="playlist-option"><button class="menu-item" type="button" role="menuitemradio" aria-checked="${view === key}" data-view="${key}">${lead(view === key)}<span class="menu-label">${esc(p.name)}</span><span class="menu-meta">${p.trackCount}</span></button><button class="menu-trash" type="button" data-delete-playlist="${p.id}" aria-label="Удалить плейлист «${esc(p.name)}»" title="Удалить плейлист">${icon('trash-2')}</button></div>`;
    }).join('');
    const html = `<div class="menu-heading">Библиотека</div>
      ${viewItem('all', 'Вся музыка', state.tracks.length)}
      ${viewItem('favorites', 'Избранное', favorites)}
      <div class="menu-sep"></div>
      <div class="menu-heading">Плейлисты</div>
      ${playlists || '<div class="popover-note">Плейлистов пока нет. Создайте первый — треки добавляются через меню «⋯».</div>'}
      <button class="menu-item" type="button" data-new-playlist>${icon('plus')}<span class="menu-label">Новый плейлист…</span></button>
      <div class="menu-sep"></div>
      <button class="menu-item" type="button" data-folders>${icon('folder')}<span class="menu-label">Папки в библиотеке</span><span class="menu-meta">${state.folders.length}</span></button>`;
    const pop = openPopover(el.playlistBtn, html, { trigger: el.playlistBtn, align: 'start', side: 'top' });
    pop.addEventListener('click', async (event) => {
      const viewButton = event.target.closest('[data-view]');
      if (viewButton) { closePopover(); await setView(viewButton.getAttribute('data-view')); return; }
      const newButton = event.target.closest('[data-new-playlist]');
      if (newButton) { closePopover(); await createPlaylistFlow(); return; }
      const deleteButton = event.target.closest('[data-delete-playlist]');
      if (deleteButton) { closePopover(); await requestDeletePlaylist(Number(deleteButton.getAttribute('data-delete-playlist'))); return; }
      if (event.target.closest('[data-folders]')) { closePopover(); openFoldersModal(); }
    });
  }

  async function openRowMenu(trackId, anchor) {
    const track = state.byId.get(trackId);
    if (!track) return;
    const anchorEl = anchor && typeof anchor.getBoundingClientRect === 'function' ? anchor : null;
    if (state.popover && state.popover.menuTrackId === trackId && (!anchorEl || state.popover.trigger === anchorEl)) {
      closePopover();
      return;
    }
    closePopover({ restoreFocus: false });
    const membership = new Set();
    if (state.playlists.length) {
      try {
        const lists = await Promise.all(state.playlists.map((p) => invoke('get_playlist_track_ids', { id: p.id })));
        state.playlists.forEach((p, index) => {
          if (Array.isArray(lists[index]) && lists[index].includes(trackId)) membership.add(p.id);
        });
      } catch (_) { /* меню всё равно откроется, просто без отметок */ }
    }
    if (state.popover) return;
    const fresh = state.byId.get(trackId) || track;
    const view = state.settings.view;
    const viewing = view.startsWith('playlist:') ? state.playlists.find((p) => `playlist:${p.id}` === view) : null;
    const removeItem = viewing
      ? `<button class="menu-item danger" type="button" data-act="remove-from-playlist" data-pl="${viewing.id}">${icon('trash-2')}<span class="menu-label">Убрать из «${esc(viewing.name)}»</span></button><div class="menu-sep"></div>`
      : '';
    const playlistItems = state.playlists.filter((p) => !viewing || p.id !== viewing.id).map((p) => {
      const has = membership.has(p.id);
      return `<button class="menu-item" type="button" data-act="add-to-playlist" data-pl="${p.id}">${icon(has ? 'check' : 'plus')}<span class="menu-label">${esc(p.name)}</span>${has ? '<span class="menu-meta">уже в списке</span>' : ''}</button>`;
    }).join('');
    const html = `<div class="menu-heading">${esc(clampText(fresh.title || 'Без названия', 36))}</div>
      <button class="menu-item" type="button" data-act="favorite">${icon('heart', fresh.favorite ? 'filled' : '')}<span class="menu-label">${fresh.favorite ? 'Убрать из избранного' : 'В избранное'}</span></button>
      <div class="menu-sep"></div>
      ${removeItem}
      <div class="menu-heading">Добавить в плейлист</div>
      ${playlistItems || '<div class="popover-note">Других плейлистов пока нет — создайте новый.</div>'}
      <button class="menu-item" type="button" data-act="new-playlist">${icon('plus')}<span class="menu-label">Новый плейлист…</span></button>`;
    const pop = openPopover(anchorEl || anchor, html, {
      trigger: anchorEl, menuTrackId: trackId, align: anchorEl ? 'end' : 'start', side: 'bottom',
    });
    state.menuTrackId = trackId;
    el.trackRows.querySelectorAll('.track-more').forEach((button) => {
      const row = button.closest('.track-row');
      if (row && Number(row.dataset.id) === trackId) button.classList.add('menu-open');
    });
    pop.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-act]');
      if (!button) return;
      const action = button.getAttribute('data-act');
      if (action === 'favorite') {
        closePopover();
        await toggleFavorite(trackId);
        return;
      }
      if (action === 'new-playlist') {
        closePopover();
        await createPlaylistFlow(trackId);
        return;
      }
      if (action === 'add-to-playlist') {
        const playlistId = Number(button.getAttribute('data-pl'));
        const playlist = state.playlists.find((p) => p.id === playlistId);
        try {
          const added = await invoke('playlist_add_track', { playlist: playlistId, track: trackId });
          toast(added ? `Добавлено в «${playlist ? playlist.name : 'плейлист'}»` : `Трек уже в плейлисте «${playlist ? playlist.name : ''}»`, { duration: 1900 });
          await refreshPlaylists();
        } catch (error) {
          toast(errText(error), { type: 'error' });
        }
        closePopover();
        return;
      }
      if (action === 'remove-from-playlist') {
        const playlistId = Number(button.getAttribute('data-pl'));
        const playlist = state.playlists.find((p) => p.id === playlistId);
        try {
          await invoke('playlist_remove_track', { playlist: playlistId, track: trackId });
          toast(playlist ? `Убрано из «${playlist.name}»` : 'Трек убран из плейлиста', { duration: 1900 });
          await refreshPlaylists();
          if (state.settings.view === `playlist:${playlistId}`) {
            await syncPlaylistViewIds();
            recompute({ resetScroll: false });
          }
        } catch (error) {
          toast(errText(error), { type: 'error' });
        }
        closePopover();
      }
    });
  }

  /* ─────────────────────────── модальные окна ─────────────────────────── */

  const modalStack = [];
  let foldersModalRefresh = null;

  function openModal({ html = '', onMount, onClose }) {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.innerHTML = html;
    backdrop.appendChild(modal);
    el.modalRoot.appendChild(backdrop);
    hydrateIcons(modal);
    const entry = { backdrop, modal, closed: false };
    entry.close = (result = null) => {
      if (entry.closed) return;
      entry.closed = true;
      const index = modalStack.indexOf(entry);
      if (index >= 0) modalStack.splice(index, 1);
      backdrop.remove();
      if (typeof onClose === 'function') {
        try { onClose(result); } catch (error) { console.error(error); }
      }
    };
    modalStack.push(entry);
    backdrop.addEventListener('pointerdown', (event) => {
      if (event.target === backdrop) entry.close(null);
    });
    if (typeof onMount === 'function') onMount(modal, entry.close);
    requestAnimationFrame(() => {
      if (entry.closed) return;
      const target = modal.querySelector('[autofocus]') || modal.querySelector('input:not([type="hidden"]), textarea, select') || modal.querySelector('.btn-primary, .btn-secondary, .btn-danger, button');
      if (target) {
        try {
          target.focus();
          if (target.tagName === 'INPUT' && typeof target.select === 'function') target.select();
        } catch (_) { /* ignore */ }
      }
    });
    return entry;
  }

  function promptPlaylistName() {
    return new Promise((resolve) => {
      openModal({
        html: `<h2>Новый плейлист</h2>
          <p>Дайте плейлисту название. Треки можно добавить через меню «⋯» рядом с композицией.</p>
          <form novalidate autocomplete="off">
            <label for="playlistNameInput">Название</label>
            <input id="playlistNameInput" type="text" maxlength="60" placeholder="Например, Вечерний плейлист" spellcheck="false">
            <div class="modal-error" role="alert" hidden></div>
            <div class="modal-actions">
              <button class="btn-secondary" type="button" data-cancel>Отмена</button>
              <button class="btn-primary" type="submit">Создать</button>
            </div>
          </form>`,
        onMount(modal, close) {
          const input = modal.querySelector('#playlistNameInput');
          const form = modal.querySelector('form');
          const error = modal.querySelector('.modal-error');
          const fail = (message) => {
            error.textContent = message;
            error.hidden = false;
            input.focus();
          };
          form.addEventListener('submit', (event) => {
            event.preventDefault();
            const name = input.value.replace(/\s+/g, ' ').trim();
            if (!name) return fail('Введите название плейлиста');
            if (name.length > 60) return fail('Название не должно быть длиннее 60 символов');
            if (state.playlists.some((p) => p.name.toLocaleLowerCase('ru') === name.toLocaleLowerCase('ru'))) {
              return fail('Плейлист с таким названием уже есть');
            }
            close(name);
            return undefined;
          });
          input.addEventListener('input', () => { error.hidden = true; });
          modal.querySelector('[data-cancel]').addEventListener('click', () => close(null));
        },
        onClose(result) { resolve(result); },
      });
    });
  }

  function confirmDialog({ title, message, confirmText = 'Удалить', cancelText = 'Отмена', danger = true }) {
    return new Promise((resolve) => {
      openModal({
        html: `<h2>${esc(title)}</h2>
          <p>${esc(message)}</p>
          <div class="modal-actions">
            <button class="btn-secondary" type="button" data-cancel>${esc(cancelText)}</button>
            <button class="${danger ? 'btn-danger' : 'btn-primary'}" type="button" data-confirm>${esc(confirmText)}</button>
          </div>`,
        onMount(modal, close) {
          modal.querySelector('[data-cancel]').addEventListener('click', () => close(false));
          modal.querySelector('[data-confirm]').addEventListener('click', () => close(true));
        },
        onClose(result) { resolve(result === true); },
      });
    });
  }

  async function createPlaylistFlow(pendingTrackId = null) {
    const name = await promptPlaylistName();
    if (!name) return null;
    let playlist = null;
    try {
      playlist = await invoke('create_playlist', { name });
    } catch (error) {
      toast(errText(error), { type: 'error' });
      return null;
    }
    if (pendingTrackId != null) {
      try {
        await invoke('playlist_add_track', { playlist: playlist.id, track: pendingTrackId });
        toast(`Плейлист «${playlist.name}» создан — трек добавлен`, { duration: 2400 });
      } catch (error) {
        toast(`Плейлист создан, но трек не добавлен: ${errText(error)}`, { type: 'error' });
      }
    } else {
      toast(`Плейлист «${playlist.name}» создан`, { duration: 2000 });
    }
    await refreshPlaylists();
    return playlist;
  }

  async function requestDeletePlaylist(id) {
    const playlist = state.playlists.find((p) => p.id === id);
    if (!playlist) return;
    const ok = await confirmDialog({
      title: 'Удалить плейлист?',
      message: `Плейлист «${playlist.name}» будет удалён. Треки останутся в библиотеке.`,
      confirmText: 'Удалить плейлист',
    });
    if (!ok) return;
    try {
      await invoke('delete_playlist', { id });
    } catch (error) {
      toast(errText(error), { type: 'error' });
      return;
    }
    toast(`Плейлист «${playlist.name}» удалён`, { duration: 2000 });
    const wasCurrent = state.settings.view === `playlist:${id}`;
    await refreshPlaylists();
    if (wasCurrent || !state.settings.view.startsWith('playlist:')) {
      if (wasCurrent) {
        state.settings.view = 'all';
        state.playlistIds = null;
        state.playlistIdSet = null;
        persist();
      }
      await syncPlaylistViewIds();
      recompute({ resetScroll: true });
    }
  }

  function renderFoldersModalList() {
    if (typeof foldersModalRefresh === 'function') foldersModalRefresh();
  }

  function openFoldersModal() {
    openModal({
      html: '<h2>Папки в библиотеке</h2><p>Файлы на диске не изменяются: папку можно убрать из библиотеки и добавить снова.</p><div class="folder-list"></div><div class="modal-actions"><button class="btn-secondary" type="button" data-add-folder></button><button class="btn-primary" type="button" data-close autofocus>Готово</button></div>',
      onMount(modal, close) {
        const list = modal.querySelector('.folder-list');
        const addButton = modal.querySelector('[data-add-folder]');
        addButton.innerHTML = `${icon('folder-plus')} Добавить папку`;
        const render = () => {
          const rows = state.folders.map((folder) => `<div class="folder-row">
            <span class="folder-ico">${icon('folder')}</span>
            <div class="folder-info"><span class="folder-path" title="${esc(folder.path)}">${esc(folder.path)}</span><span class="folder-meta">${folder.trackCount} ${tracksWord(folder.trackCount)}</span></div>
            <button class="menu-trash" type="button" data-remove-folder="${esc(folder.path)}" aria-label="Убрать папку из библиотеки" title="Убрать из библиотеки">${icon('trash-2')}</button>
          </div>`).join('');
          list.innerHTML = rows || '<div class="modal-empty">Папок пока нет. Добавьте папку с музыкой.</div>';
        };
        render();
        foldersModalRefresh = () => { if (!modal.isConnected) return; render(); };
        modal.addEventListener('click', async (event) => {
          if (event.target.closest('[data-close]')) { close(null); return; }
          if (event.target.closest('[data-add-folder]')) { await addFolder(); return; }
          const removeButton = event.target.closest('[data-remove-folder]');
          if (removeButton) {
            const path = removeButton.getAttribute('data-remove-folder');
            const ok = await confirmDialog({
              title: 'Убрать папку из библиотеки?',
              message: `«${shortFolder(path)}» и все её треки исчезнут из списка. Файлы на диске останутся.`,
              confirmText: 'Убрать из библиотеки',
            });
            if (!ok) return;
            try {
              await invoke('remove_folder', { path });
              toast('Папка убрана из библиотеки', { duration: 2000 });
              await reloadLibrary({ clearCovers: false });
            } catch (error) {
              toast(errText(error), { type: 'error' });
            }
          }
        });
      },
      onClose() { foldersModalRefresh = null; },
    });
  }

  function openAboutModal() {
    openModal({
      html: `<h2>VK Player</h2>
        <p>Локальный музыкальный плеер для Windows. Версия 1.0.0.</p>
        <p>Форматы: MP3, WAV, FLAC, OGG, M4A/AAC — в зависимости от кодека в файле. Если обложки нет, показывается заглушка.</p>
        <p>Ctrl+F — поиск, Пробел — пауза или воспроизведение, F11 — полный экран, Esc — закрыть меню или выйти из полного экрана.</p>
        <div class="modal-actions"><button class="btn-primary" type="button" data-close>Закрыть</button></div>`,
      onMount(modal, close) {
        modal.querySelector('[data-close]').addEventListener('click', () => close(null));
      },
    });
  }

  /* ─────────────────────────── окно ─────────────────────────── */

  async function toggleMaximize() {
    try {
      const value = await invoke('window_toggle_maximize');
      state.maximized = !!value;
      el.app.classList.toggle('maximized', state.maximized);
    } catch (error) {
      toast(errText(error), { type: 'error' });
    }
  }

  async function toggleFullscreen() {
    try {
      const value = await invoke('window_toggle_fullscreen');
      state.fullscreen = !!value;
      el.app.classList.toggle('fullscreen', state.fullscreen);
      updateFullscreenButton();
    } catch (error) {
      toast(errText(error), { type: 'error' });
    }
  }

  async function toggleAlwaysOnTop() {
    const next = !state.settings.alwaysOnTop;
    try {
      await invoke('window_set_always_on_top', { enabled: next });
      state.settings.alwaysOnTop = next;
      updateAlwaysOnTopUi();
      persist();
      toast(next ? 'Окно закреплено поверх других' : 'Закрепление снято', { duration: 1600 });
    } catch (error) {
      toast(errText(error), { type: 'error' });
    }
  }

  async function syncWindowFlags() {
    try {
      const win = window.__TAURI__ && window.__TAURI__.window && window.__TAURI__.window.getCurrentWindow
        ? window.__TAURI__.window.getCurrentWindow() : null;
      if (!win) return;
      const [maximized, fullscreen] = await Promise.all([win.isMaximized(), win.isFullscreen()]);
      if (!!maximized !== state.maximized) {
        state.maximized = !!maximized;
        el.app.classList.toggle('maximized', state.maximized);
      }
      if (!!fullscreen !== state.fullscreen) {
        state.fullscreen = !!fullscreen;
        el.app.classList.toggle('fullscreen', state.fullscreen);
        updateFullscreenButton();
      }
    } catch (_) { /* окно может быть уже закрыто */ }
  }

  async function enterMini() {
    if (state.mini) return;
    try {
      closePopover({ restoreFocus: false });
      if (state.fullscreen) {
        const value = await invoke('window_toggle_fullscreen');
        state.fullscreen = !!value;
        el.app.classList.toggle('fullscreen', state.fullscreen);
        updateFullscreenButton();
        if (state.fullscreen) return;
      }
      if (state.maximized) {
        const value = await invoke('window_toggle_maximize');
        state.maximized = !!value;
        el.app.classList.toggle('maximized', state.maximized);
        if (state.maximized) return;
      }
      await invoke('window_enter_mini');
      state.mini = true;
      el.app.classList.add('mini');
      el.miniView.hidden = false;
      updateHero();
      updateTransport(state.playback);
    } catch (error) {
      toast(errText(error), { type: 'error' });
    }
  }

  async function exitMini() {
    if (!state.mini) return;
    try {
      await invoke('window_exit_mini');
      state.mini = false;
      el.app.classList.remove('mini');
      el.miniView.hidden = true;
      requestAnimationFrame(() => {
        state.rowH = measureRowHeight();
        recompute({ resetScroll: false });
      });
    } catch (error) {
      toast(errText(error), { type: 'error' });
    }
  }

  /* ─────────────────────────── события интерфейса ─────────────────────────── */

  function bindStaticHandlers() {
    el.winMin.addEventListener('click', () => { invoke('window_minimize').catch((e) => toast(errText(e), { type: 'error' })); });
    el.winMax.addEventListener('click', () => { void toggleMaximize(); });
    el.winClose.addEventListener('click', async () => {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = 0;
        await saveSettingsNow();
      }
      try { await invoke('window_close'); } catch (error) { toast(errText(error), { type: 'error' }); }
    });
    el.titlebar.addEventListener('mousedown', (event) => {
      if (event.button !== 0 || event.target.closest('.win-controls')) return;
      invoke('window_start_drag').catch(() => {});
    });
    el.titlebar.addEventListener('dblclick', (event) => {
      if (event.target.closest('.win-controls')) return;
      void toggleMaximize();
    });

    el.searchInput.addEventListener('input', () => {
      state.search = el.searchInput.value;
      el.searchClear.hidden = state.search.length === 0;
      recompute({ resetScroll: true });
    });
    el.searchClear.addEventListener('click', () => {
      el.searchInput.value = '';
      state.search = '';
      el.searchClear.hidden = true;
      recompute({ resetScroll: true });
      el.searchInput.focus();
    });
    el.sortBtn.addEventListener('click', openSortMenu);
    el.moreBtn.addEventListener('click', openMoreMenu);
    el.playlistBtn.addEventListener('click', openPlaylistMenu);
    el.addFolderBtn.addEventListener('click', () => { void addFolder(); });
    el.emptyAddBtn.addEventListener('click', () => { void addFolder(); });

    el.trackViewport.addEventListener('scroll', () => {
      if (state.scrollQueued) return;
      state.scrollQueued = true;
      requestAnimationFrame(() => {
        state.scrollQueued = false;
        const [first, last] = visibleRange();
        if (!state.renderedRange || state.renderedRange[0] !== first || state.renderedRange[1] !== last) renderRows();
      });
    }, { passive: true });

    el.trackRows.addEventListener('click', (event) => {
      const more = event.target.closest('.track-more');
      if (more) {
        event.stopPropagation();
        const row = more.closest('.track-row');
        if (row) void openRowMenu(Number(row.dataset.id), more);
        return;
      }
      const row = event.target.closest('.track-row');
      if (row) void activateRow(Number(row.dataset.id));
    });
    el.trackRows.addEventListener('contextmenu', (event) => {
      const row = event.target.closest('.track-row');
      if (!row) return;
      event.preventDefault();
      const rect = { left: event.clientX, right: event.clientX, top: event.clientY, bottom: event.clientY, width: 0, height: 0 };
      void openRowMenu(Number(row.dataset.id), rect);
    });
    el.trackRows.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const row = event.target.closest('.track-row');
      if (!row || event.target.closest('button')) return;
      event.preventDefault();
      void activateRow(Number(row.dataset.id));
    });

    el.playBtn.addEventListener('click', () => { void onPlayPause(); });
    el.miniPlay.addEventListener('click', () => { void onPlayPause(); });
    el.nextBtn.addEventListener('click', () => { void onNext(); });
    el.miniNext.addEventListener('click', () => { void onNext(); });
    el.prevBtn.addEventListener('click', () => { void onPrev(); });
    el.shuffleBtn.addEventListener('click', () => { void onShuffle(); });
    el.repeatBtn.addEventListener('click', () => { void onRepeat(); });
    el.favBtn.addEventListener('click', () => {
      const track = displayedTrack();
      if (track && state.byId.has(track.id)) void toggleFavorite(track.id);
    });
    el.fullscreenBtn.addEventListener('click', () => { void toggleFullscreen(); });
    el.miniBtn.addEventListener('click', () => { void enterMini(); });
    el.miniRestore.addEventListener('click', () => { void exitMini(); });
    el.miniView.addEventListener('mousedown', (event) => {
      if (event.button !== 0 || event.target.closest('button')) return;
      invoke('window_start_drag').catch(() => {});
    });

    el.seek.addEventListener('input', onSeekInput);
    el.seek.addEventListener('change', () => { void onSeekChange(); });
    el.seek.addEventListener('pointercancel', () => { state.seekDragging = false; });
    window.addEventListener('pointerup', () => {
      if (!state.seekDragging) return;
      setTimeout(() => {
        if (state.seekDragging) {
          state.seekDragging = false;
          void refreshPlayback();
        }
      }, 450);
    });
    el.volume.addEventListener('input', onVolumeInput);

    window.addEventListener('pointerdown', (event) => {
      if (!state.popover) return;
      if (state.popover.el.contains(event.target)) return;
      if (state.popover.trigger && state.popover.trigger.contains(event.target)) return;
      if (event.target.closest && event.target.closest('#sortBtn, #moreBtn, #playlistBtn, .track-more')) return;
      closePopover({ restoreFocus: false });
    }, true);

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (state.popover) { event.preventDefault(); closePopover({ restoreFocus: true }); return; }
        if (modalStack.length) {
          event.preventDefault();
          modalStack[modalStack.length - 1].close(null);
          return;
        }
        if (state.fullscreen) { event.preventDefault(); void toggleFullscreen(); return; }
        if (state.mini) { event.preventDefault(); void exitMini(); }
        return;
      }
      if (event.key === 'F11') {
        event.preventDefault();
        void toggleFullscreen();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        el.searchInput.focus();
        el.searchInput.select();
        return;
      }
      if (event.code === 'Space' || event.key === ' ') {
        if (modalStack.length) return;
        const target = event.target;
        if (target && target.closest && target.closest('input, textarea, select, button, a, [contenteditable="true"], .track-row')) return;
        event.preventDefault();
        void onPlayPause();
      }
    });

    let resizeFrame = 0;
    window.addEventListener('resize', () => {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        closePopover({ restoreFocus: false });
        const height = measureRowHeight();
        if (Math.abs(height - state.rowH) > 0.01) {
          state.rowH = height;
          if (state.visibleTracks.length) renderRows();
        }
        void syncWindowFlags();
      });
    });
  }

  /* ─────────────────────────── запуск ─────────────────────────── */

  function showFatal() {
    el.trackViewport.hidden = true;
    el.emptyState.hidden = false;
    el.emptyTitle.textContent = 'Приложение не подключено';
    el.emptyText.textContent = 'Этот интерфейс работает только внутри VK Player. Запустите vk-player.exe.';
    el.emptyAddBtn.hidden = true;
    el.listCount.textContent = '';
    el.scanBanner.hidden = true;
  }

  async function boot() {
    hydrateIcons(document);
    bindStaticHandlers();
    if (!invoke) { showFatal(); return; }
    try {
      const loaded = await invoke('get_settings');
      state.settings = Object.assign({}, DEFAULT_SETTINGS, loaded || {});
      const s = state.settings;
      const volume = Number(s.volume);
      s.volume = Number.isFinite(volume) ? clamp(volume, 0, 1) : DEFAULT_SETTINGS.volume;
      if (!REPEAT_LABELS[s.repeat]) s.repeat = 'off';
      if (!SORT_LABELS[s.sortBy]) s.sortBy = 'title';
      if (s.sortDir !== 'desc') s.sortDir = 'asc';
      if (typeof s.view !== 'string') s.view = 'all';
      s.shuffle = !!s.shuffle;
      s.alwaysOnTop = !!s.alwaysOnTop;

      el.volume.value = String(s.volume);
      updateRangeFill(el.volume);
      updateVolumeUi();
      updateModeButtons();
      updateSortButtonTitle();
      updateAlwaysOnTopUi();
      updateFullscreenButton();
      syncAddButtons();

      const [tracks, folders, playlists] = await Promise.all([
        invoke('get_library'), invoke('get_folders'), invoke('get_playlists'),
      ]);
      state.tracks = Array.isArray(tracks) ? tracks : [];
      state.byId = new Map(state.tracks.map((t) => [t.id, t]));
      state.folders = Array.isArray(folders) ? folders : [];
      state.playlists = Array.isArray(playlists) ? playlists : [];
      validateView();
      await syncPlaylistViewIds();
      state.rowH = measureRowHeight();
      await bindTauriEvents();
      state.playback = await invoke('get_playback_state');
      updateSnapshot(state.playback);
      await Promise.allSettled([
        invoke('set_volume', { volume: s.volume }),
        invoke('set_shuffle', { enabled: !!s.shuffle }),
        invoke('set_repeat', { mode: s.repeat }),
        invoke('window_set_always_on_top', { enabled: !!s.alwaysOnTop }),
      ]);
      state.playback = await invoke('get_playback_state');
      updateSnapshot(state.playback);
      recompute({ resetScroll: false });
      applyPlayback(state.playback);
      await refreshPlayback();
      startPolling();
      void syncWindowFlags();
      state.booted = true;
    } catch (error) {
      console.error(error);
      el.scanBanner.hidden = false;
      el.scanText.textContent = 'Ошибка запуска плеера';
      el.scanCount.textContent = '';
      toast(`Не удалось запустить плеер: ${errText(error)}`, { type: 'error', duration: 8000 });
    }
  }

  void boot();
})();
