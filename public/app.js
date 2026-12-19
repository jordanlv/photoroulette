import { sound } from './sound.js';
import { uploadPhotosBatch } from './image-processor.js';

const PROFILE_KEY = 'photoroulette_profile_v1';
const SESSION_KEY = 'photoroulette_session_v1';

const DEFAULT_AVATARS = [
  '🦊', '🐸', '🦁', '🐼', '🐨', '🐯', '🐙', '🦄',
  '🦖', '🐧', '🐝', '🦋', '🦩', '🐬', '🐵', '🐶',
  '🐱', '🐰', '🐻', '🦉', '🦝', '🦥', '🐲', '👽',
];
const DEFAULT_COLORS = [
  '#ff4d6d', '#ff8c42', '#ffd166', '#06d6a0',
  '#00bbf9', '#7b61ff', '#f15bb5', '#38bdf8',
  '#a3e635', '#fb7185', '#c084fc', '#2dd4bf',
];

const $ = (id) => document.getElementById(id);

const state = {
  serverInfo: null,
  profile: loadProfile(),
  session: null, // { code, playerId, token, screenToken, isScreen }
  room: null,
  myPhotos: [],
  galleryExpanded: false,
  isUploading: false,
  sse: null,
  clockOffsetMs: 0,
  lastPhase: null,
  lastRoundIndex: null,
  displayedGuessPhotoId: null,
  displayedRevealPhotoId: null,
  suspenseInterval: null,
  timerRaf: null,
  lastTickSec: null,
  homePollTimer: null,
};

function loadProfile() {
  try {
    const saved = JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      return {
        name: String(saved.name || '').slice(0, 20),
        avatar: DEFAULT_AVATARS.includes(saved.avatar) ? saved.avatar : DEFAULT_AVATARS[0],
        color: DEFAULT_COLORS.includes(saved.color) ? saved.color : DEFAULT_COLORS[0],
      };
    }
  } catch {}
  return {
    name: '',
    avatar: DEFAULT_AVATARS[Math.floor(Math.random() * DEFAULT_AVATARS.length)],
    color: DEFAULT_COLORS[Math.floor(Math.random() * DEFAULT_COLORS.length)],
  };
}

function saveProfile() {
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(state.profile));
  } catch {}
}

function saveSession(session) {
  state.session = session;
  try {
    if (session) {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } else {
      localStorage.removeItem(SESSION_KEY);
    }
  } catch {}
}

function loadSavedSession() {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    if (s && s.code && (s.token || s.screenToken)) return s;
  } catch {}
  return null;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg, type = 'info', duration = 3000) {
  const container = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type === 'error' ? 'toast-error' : type === 'success' ? 'toast-success' : ''}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(-6px)';
    el.style.transition = 'opacity 0.2s, transform 0.2s';
    setTimeout(() => el.remove(), 220);
  }, duration);
}

function authHeaders(extra = {}) {
  const headers = { ...extra };
  if (state.session?.playerId) headers['x-player-id'] = state.session.playerId;
  if (state.session?.token) headers['x-player-token'] = state.session.token;
  if (state.session?.screenToken) headers['x-screen-token'] = state.session.screenToken;
  return headers;
}

async function apiJson(url, { method = 'GET', body } = {}) {
  const opts = {
    method,
    headers: authHeaders(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
  };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Erreur réseau (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function photoUrl(photoId) {
  if (!state.session || !photoId) return '';
  const params = new URLSearchParams();
  if (state.session.isScreen && state.session.screenToken) {
    params.set('screenToken', state.session.screenToken);
  } else {
    params.set('playerId', state.session.playerId || '');
    params.set('token', state.session.token || '');
  }
  return `/api/rooms/${encodeURIComponent(state.session.code)}/photo/${encodeURIComponent(photoId)}?${params.toString()}`;
}

function joinRoomUrl(code) {
  const base = state.serverInfo?.primaryUrl || window.location.origin;
  return code ? `${base}/?room=${encodeURIComponent(code)}` : base;
}

function qrSvgUrl(text) {
  return `/api/qr?text=${encodeURIComponent(text)}`;
}

function isMeHost() {
  if (!state.room || !state.session) return false;
  if (state.session.isScreen) return true;
  return state.room.hostId === state.session.playerId;
}

function getMePlayer() {
  if (!state.room || !state.session?.playerId) return null;
  return state.room.players.find((p) => p.id === state.session.playerId) || null;
}

// =========================================================
// CONFETTI & FLOATING REACTIONS
// =========================================================
let confettiParticles = [];
let confettiRunning = false;

function launchConfetti(count = 75) {
  const canvas = $('confetti-canvas');
  const ctx = canvas.getContext('2d');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = window.innerWidth * dpr;
  canvas.height = window.innerHeight * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const colors = ['#ff4d6d', '#ff8c42', '#ffd166', '#06d6a0', '#00bbf9', '#7b61ff', '#f15bb5'];
  for (let i = 0; i < count; i++) {
    confettiParticles.push({
      x: window.innerWidth * (0.15 + Math.random() * 0.7),
      y: -10 - Math.random() * 60,
      vx: (Math.random() - 0.5) * 6,
      vy: 2.5 + Math.random() * 5,
      size: 6 + Math.random() * 7,
      rot: Math.random() * Math.PI * 2,
      vrot: (Math.random() - 0.5) * 0.22,
      color: colors[i % colors.length],
      life: 1,
    });
  }

  if (confettiRunning) return;
  confettiRunning = true;

  const step = () => {
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    confettiParticles = confettiParticles.filter((p) => {
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.09;
      p.rot += p.vrot;
      p.life -= 0.008;
      if (p.y > window.innerHeight + 30 || p.life <= 0) return false;
      ctx.save();
      ctx.globalAlpha = Math.min(1, p.life * 1.4);
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size / 3, p.size, p.size * 0.65);
      ctx.restore();
      return true;
    });
    if (confettiParticles.length > 0) {
      requestAnimationFrame(step);
    } else {
      confettiRunning = false;
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    }
  };
  requestAnimationFrame(step);
}

function spawnFloatingReaction(emoji, senderName) {
  const layer = $('reactions-layer');
  const node = document.createElement('div');
  node.className = 'floating-reaction';
  node.style.left = `${10 + Math.random() * 80}%`;

  const eSpan = document.createElement('span');
  eSpan.className = 'react-emoji';
  eSpan.textContent = emoji;
  node.appendChild(eSpan);

  if (senderName) {
    const sSpan = document.createElement('span');
    sSpan.className = 'react-sender';
    sSpan.textContent = senderName;
    node.appendChild(sSpan);
  }

  layer.appendChild(node);
  setTimeout(() => node.remove(), 2700);
}

// =========================================================
// VIEW NAVIGATION
// =========================================================
function showView(viewId) {
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('active', v.id === viewId);
  });
  document.body.classList.toggle('tv-mode', Boolean(state.session?.isScreen));

  if (viewId !== 'view-suspense') stopSuspenseAnimation();
  if (viewId !== 'view-guessing') stopGuessTimer();

  if (viewId === 'view-home') {
    startHomePolling();
  } else {
    stopHomePolling();
  }
}

function updateSoundIcons() {
  const icon = sound.muted ? '🔇' : '🔊';
  document.querySelectorAll('.sound-toggle').forEach((btn) => {
    btn.textContent = icon;
  });
}

// =========================================================
// HOME VIEW LOGIC
// =========================================================
function renderHomeProfile() {
  $('input-name').value = state.profile.name;
  $('home-avatar-preview').textContent = state.profile.avatar;
  $('btn-pick-avatar').style.borderColor = state.profile.color;

  const avatarGrid = $('home-avatar-grid');
  avatarGrid.innerHTML = '';
  for (const av of DEFAULT_AVATARS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `avatar-opt ${av === state.profile.avatar ? 'selected' : ''}`;
    b.textContent = av;
    b.addEventListener('click', () => {
      sound.click();
      state.profile.avatar = av;
      saveProfile();
      renderHomeProfile();
    });
    avatarGrid.appendChild(b);
  }

  const colorGrid = $('home-color-grid');
  colorGrid.innerHTML = '';
  for (const col of DEFAULT_COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `color-opt ${col === state.profile.color ? 'selected' : ''}`;
    b.style.background = col;
    b.setAttribute('aria-label', col);
    b.addEventListener('click', () => {
      sound.click();
      state.profile.color = col;
      saveProfile();
      renderHomeProfile();
    });
    colorGrid.appendChild(b);
  }
}

async function refreshServerInfo() {
  try {
    const info = await apiJson('/api/info');
    state.serverInfo = info;

    // Show LAN URL card
    const lanCard = $('lan-info-card');
    if (info.primaryUrl) {
      $('lan-url-text').textContent = info.primaryUrl;
      lanCard.classList.remove('hidden');
    }

    // Show active LAN rooms
    const roomsSection = $('active-rooms-section');
    const roomsList = $('active-rooms-list');
    if (info.rooms && info.rooms.length > 0) {
      roomsSection.classList.remove('hidden');
      roomsList.innerHTML = '';
      for (const r of info.rooms) {
        const item = document.createElement('div');
        item.className = 'active-room-item';
        const phaseLabel = r.phase === 'lobby' ? 'Salon ouvert' : 'Partie en cours';
        item.innerHTML = `
          <div class="active-room-meta">
            <div class="active-room-title">Salon ${escapeHtml(r.code)} · ${escapeHtml(r.hostName)}</div>
            <div class="active-room-sub">${phaseLabel} · ${r.playerCount} joueur${r.playerCount > 1 ? 's' : ''} · ${r.photoCount} photo${r.photoCount > 1 ? 's' : ''}</div>
          </div>
          <button type="button" class="btn btn-sm btn-primary">Rejoindre</button>
        `;
        item.querySelector('button').addEventListener('click', () => {
          joinExistingRoom(r.code);
        });
        roomsList.appendChild(item);
      }
    } else {
      roomsSection.classList.add('hidden');
    }
  } catch {
    // Ignore transient poll errors
  }
}

function startHomePolling() {
  stopHomePolling();
  refreshServerInfo();
  state.homePollTimer = setInterval(refreshServerInfo, 5000);
}

function stopHomePolling() {
  if (state.homePollTimer) {
    clearInterval(state.homePollTimer);
    state.homePollTimer = null;
  }
}

function ensurePlayerName() {
  const input = $('input-name');
  const val = input.value.trim();
  if (!val) {
    input.focus();
    showToast('Choisis un pseudo avant de continuer !', 'error');
    return null;
  }
  state.profile.name = val.slice(0, 20);
  saveProfile();
  return state.profile.name;
}

async function createRoom({ asScreen = false } = {}) {
  sound.unlock();
  let name = null;
  if (!asScreen) {
    name = ensurePlayerName();
    if (!name) return;
  }
  try {
    const res = await apiJson('/api/rooms', {
      method: 'POST',
      body: asScreen
        ? { asScreen: true }
        : { name, avatar: state.profile.avatar, color: state.profile.color },
    });
    sound.join();
    enterRoomSession(
      {
        code: res.code,
        playerId: res.playerId,
        token: res.token,
        screenToken: res.screenToken,
        isScreen: asScreen,
      },
      res.state
    );
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function joinExistingRoom(codeRaw, { asScreen = false, silent = false, reconnectCreds = null } = {}) {
  sound.unlock();
  const code = String(codeRaw || '').trim().toUpperCase();
  if (code.length !== 4) {
    if (!silent) showToast('Entre un code à 4 caractères.', 'error');
    return false;
  }

  let name = state.profile.name;
  if (!asScreen && !reconnectCreds) {
    name = ensurePlayerName();
    if (!name) return false;
  }

  try {
    const payload = asScreen
      ? { asScreen: true, token: reconnectCreds?.screenToken }
      : {
          name,
          avatar: state.profile.avatar,
          color: state.profile.color,
          playerId: reconnectCreds?.playerId,
          token: reconnectCreds?.token,
        };
    const res = await apiJson(`/api/rooms/${encodeURIComponent(code)}/join`, {
      method: 'POST',
      body: payload,
    });
    if (!silent) sound.join();
    enterRoomSession(
      {
        code: res.code,
        playerId: res.playerId,
        token: res.token,
        screenToken: res.screenToken,
        isScreen: asScreen,
      },
      res.state
    );
    return true;
  } catch (err) {
    if (!silent) showToast(err.message, 'error');
    return false;
  }
}

// =========================================================
// ROOM SESSION & SSE STREAM
// =========================================================
function enterRoomSession(session, initialState) {
  saveSession(session);
  state.lastPhase = null;
  state.lastRoundIndex = null;
  state.displayedGuessPhotoId = null;
  state.displayedRevealPhotoId = null;
  state.myPhotos = [];
  state.galleryExpanded = false;

  // Update URL cleanly without reloading
  const url = new URL(window.location.href);
  url.searchParams.set('room', session.code);
  window.history.replaceState({}, '', url.toString());

  applyRoomState(initialState);
  connectSse();
  if (!session.isScreen) {
    fetchMyPhotos();
  }
}

function leaveRoomLocally({ notifyServer = false } = {}) {
  if (notifyServer && state.session && !state.session.isScreen) {
    apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/leave`, { method: 'POST' }).catch(() => {});
  }
  disconnectSse();
  saveSession(null);
  state.room = null;
  state.myPhotos = [];
  state.lastPhase = null;
  $('reconnect-banner').classList.add('hidden');

  const url = new URL(window.location.href);
  url.searchParams.delete('room');
  window.history.replaceState({}, '', url.toString());

  showView('view-home');
}

function disconnectSse() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
}

function connectSse() {
  disconnectSse();
  if (!state.session) return;
  const params = new URLSearchParams();
  if (state.session.isScreen && state.session.screenToken) {
    params.set('screenToken', state.session.screenToken);
  } else {
    params.set('playerId', state.session.playerId || '');
    params.set('token', state.session.token || '');
  }
  const url = `/api/rooms/${encodeURIComponent(state.session.code)}/events?${params.toString()}`;
  const es = new EventSource(url);
  state.sse = es;

  es.addEventListener('open', () => {
    $('reconnect-banner').classList.add('hidden');
  });

  es.addEventListener('state', (ev) => {
    $('reconnect-banner').classList.add('hidden');
    try {
      const next = JSON.parse(ev.data);
      applyRoomState(next);
    } catch {}
  });

  es.addEventListener('reaction', (ev) => {
    try {
      const data = JSON.parse(ev.data);
      spawnFloatingReaction(data.emoji, data.senderName);
    } catch {}
  });

  es.addEventListener('kicked', () => {
    showToast('Tu as été retiré du salon.', 'error');
    leaveRoomLocally({ notifyServer: false });
  });

  es.onerror = () => {
    if (!state.session) return;
    $('reconnect-banner').classList.remove('hidden');
    // Verify if the room still exists after a short delay
    setTimeout(async () => {
      if (!state.session || state.sse?.readyState === EventSource.OPEN) return;
      try {
        const snap = await apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/state`);
        applyRoomState(snap);
      } catch (err) {
        if (err.status === 404 || err.status === 401) {
          showToast('La partie a expiré ou a été fermée.', 'error');
          leaveRoomLocally({ notifyServer: false });
        }
      }
    }, 2500);
  };
}

// =========================================================
// ROOM STATE APPLICATION & DISPATCH
// =========================================================
function applyRoomState(next) {
  if (!next) return;
  if (next.serverNow) {
    state.clockOffsetMs = next.serverNow - Date.now();
  }
  const prevPhase = state.lastPhase;
  const prevRoundIndex = state.lastRoundIndex;
  const prevPlayerCount = state.room?.players?.length ?? 0;

  state.room = next;
  state.lastPhase = next.phase;
  state.lastRoundIndex = next.round?.index ?? null;

  const phaseChanged = prevPhase !== next.phase || prevRoundIndex !== state.lastRoundIndex;

  if (next.phase === 'lobby' && prevPhase === 'lobby' && next.players.length > prevPlayerCount) {
    sound.join();
  }

  switch (next.phase) {
    case 'lobby':
      showView('view-lobby');
      renderLobby();
      if (phaseChanged && !state.session?.isScreen) fetchMyPhotos();
      break;
    case 'suspense':
      showView('view-suspense');
      renderSuspense(phaseChanged);
      break;
    case 'guessing':
      showView('view-guessing');
      renderGuessing(phaseChanged);
      break;
    case 'reveal':
      showView('view-reveal');
      renderReveal(phaseChanged);
      break;
    case 'podium':
      showView('view-podium');
      renderPodium(phaseChanged);
      break;
  }
}

// =========================================================
// LOBBY VIEW RENDER & PHOTO MANAGEMENT
// =========================================================
async function fetchMyPhotos() {
  if (!state.session || state.session.isScreen) return;
  try {
    const res = await apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/my-photos`);
    state.myPhotos = res.photos || [];
    renderMyPhotosGrid();
  } catch {}
}

function renderMyPhotosGrid() {
  const count = state.myPhotos.length;
  $('my-photo-count-badge').textContent = String(count);
  $('btn-clear-photos').classList.toggle('hidden', count === 0);

  const wrap = $('my-photos-grid-wrap');
  const grid = $('my-photos-grid');
  const toggleBtn = $('btn-toggle-gallery');

  if (count === 0) {
    wrap.classList.add('hidden');
    grid.innerHTML = '';
    return;
  }

  wrap.classList.remove('hidden');
  grid.classList.toggle('expanded', state.galleryExpanded);
  grid.innerHTML = '';

  for (const photo of state.myPhotos) {
    const tile = document.createElement('div');
    tile.className = 'my-photo-tile';

    const img = document.createElement('img');
    img.src = photoUrl(photo.id);
    img.alt = 'Photo sélectionnée';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.addEventListener('click', () => openLightbox(img.src));

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'photo-del-btn';
    del.setAttribute('aria-label', 'Supprimer cette photo');
    del.textContent = '×';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteSinglePhoto(photo.id);
    });

    tile.appendChild(img);
    tile.appendChild(del);
    grid.appendChild(tile);
  }

  const threshold = window.innerWidth >= 820 ? 12 : 8;
  if (count > threshold) {
    toggleBtn.classList.remove('hidden');
    toggleBtn.textContent = state.galleryExpanded
      ? 'Réduire mes photos'
      : `Voir toutes mes ${count} photos`;
  } else {
    toggleBtn.classList.add('hidden');
  }
}

async function handlePhotoFilesSelected(fileList) {
  if (!fileList || fileList.length === 0 || !state.session || state.session.isScreen) return;
  if (state.isUploading) return;

  state.isUploading = true;
  const dropzone = $('upload-dropzone');
  const progWrap = $('upload-progress-wrap');
  const progLabel = $('upload-progress-label');
  const progPct = $('upload-progress-pct');
  const progBar = $('upload-progress-bar');

  dropzone.classList.add('uploading');
  progWrap.classList.remove('hidden');
  progLabel.textContent = `Préparation de ${fileList.length} photo${fileList.length > 1 ? 's' : ''}...`;
  progPct.textContent = '0%';
  progBar.style.width = '0%';

  try {
    const result = await uploadPhotosBatch(fileList, {
      concurrency: 2,
      uploadOne: async (jpegBlob) => {
        const res = await fetch(
          `/api/rooms/${encodeURIComponent(state.session.code)}/photos`,
          {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'image/jpeg' }),
            body: jpegBlob,
          }
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Échec upload');
        return data;
      },
      onProgress: ({ completed, total }) => {
        const pct = Math.round((completed / total) * 100);
        progLabel.textContent = `Envoi : ${completed} / ${total} photo${total > 1 ? 's' : ''}...`;
        progPct.textContent = `${pct}%`;
        progBar.style.width = `${pct}%`;
      },
    });

    if (result.uploaded.length > 0) {
      state.myPhotos = [...state.myPhotos, ...result.uploaded];
      renderMyPhotosGrid();
      sound.join();
      showToast(
        `${result.succeeded} photo${result.succeeded > 1 ? 's' : ''} ajoutée${result.succeeded > 1 ? 's' : ''} !`,
        'success'
      );
    }
    if (result.failed > 0) {
      showToast(
        `${result.failed} fichier${result.failed > 1 ? 's' : ''} ignoré${result.failed > 1 ? 's' : ''} (format non supporté).`,
        'error',
        4200
      );
    }
  } catch (err) {
    showToast(err.message || 'Erreur lors de l’envoi des photos.', 'error');
  } finally {
    state.isUploading = false;
    dropzone.classList.remove('uploading');
    setTimeout(() => {
      if (!state.isUploading) progWrap.classList.add('hidden');
    }, 650);
  }
}

async function deleteSinglePhoto(photoId) {
  if (!state.session) return;
  sound.click();
  try {
    await apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/photos/${encodeURIComponent(photoId)}`, {
      method: 'DELETE',
    });
    state.myPhotos = state.myPhotos.filter((p) => p.id !== photoId);
    renderMyPhotosGrid();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function clearAllMyPhotos() {
  if (!state.session || state.myPhotos.length === 0) return;
  if (!window.confirm(`Supprimer tes ${state.myPhotos.length} photos de cette partie ?`)) return;
  try {
    await apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/photos`, {
      method: 'DELETE',
    });
    state.myPhotos = [];
    renderMyPhotosGrid();
    showToast('Toutes tes photos ont été retirées.', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderLobby() {
  const room = state.room;
  if (!room) return;
  const host = isMeHost();
  const isScreen = Boolean(state.session?.isScreen);
  const me = getMePlayer();

  $('lobby-room-code').textContent = room.code;
  $('lobby-player-count').textContent = String(room.players.length);
  $('lobby-total-photos').textContent = `${room.totalPhotos} photo${room.totalPhotos > 1 ? 's' : ''}`;

  // TV mode vs Phone player mode
  $('tv-lobby-banner').classList.toggle('hidden', !isScreen);
  $('my-photos-section').classList.toggle('hidden', isScreen);
  if (isScreen) {
    const url = joinRoomUrl(room.code);
    $('tv-room-code').textContent = room.code;
    $('tv-join-url').textContent = url;
    const qrImg = $('tv-qr-img');
    const targetQr = qrSvgUrl(url);
    if (qrImg.dataset.src !== targetQr) {
      qrImg.dataset.src = targetQr;
      qrImg.src = targetQr;
    }
  }

  // Players list
  const list = $('lobby-players-list');
  list.innerHTML = '';
  if (room.players.length === 0) {
    list.innerHTML = '<div class="muted-text" style="text-align:center;padding:12px 0;">En attente des joueurs... Scannez le QR code !</div>';
  } else {
    for (const p of room.players) {
      const row = document.createElement('div');
      const isMe = p.id === state.session?.playerId;
      row.className = `player-row ${isMe ? 'is-me' : ''} ${!p.connected ? 'disconnected' : ''}`;

      const subParts = [];
      if (p.isHost) subParts.push('Hôte');
      if (isMe) subParts.push('Toi');
      if (!p.connected) subParts.push('Hors ligne');

      row.innerHTML = `
        <div class="player-left">
          <div class="player-avatar-chip" style="border-color:${escapeHtml(p.color)};background:${escapeHtml(p.color)}22;">
            ${escapeHtml(p.avatar)}
          </div>
          <div class="player-name-wrap">
            <div class="player-name">${escapeHtml(p.name)} ${p.isHost ? '👑' : ''}</div>
            <div class="player-status-sub">${escapeHtml(subParts.join(' · ') || 'Connecté')}</div>
          </div>
        </div>
        <div class="player-right">
          <span class="photo-badge ${p.photoCount > 0 ? 'has-photos' : ''}">📸 ${p.photoCount}</span>
          ${p.ready ? '<span class="ready-badge">Prêt ✓</span>' : ''}
        </div>
      `;

      if (host && !isMe) {
        const kick = document.createElement('button');
        kick.type = 'button';
        kick.className = 'kick-btn';
        kick.title = `Retirer ${p.name}`;
        kick.textContent = '×';
        kick.addEventListener('click', () => kickPlayer(p.id, p.name));
        row.querySelector('.player-right').appendChild(kick);
      }

      list.appendChild(row);
    }
  }

  // Host Settings
  const settingsSec = $('host-settings-section');
  settingsSec.classList.toggle('hidden', !host);
  if (host) {
    const s = room.settings;
    const roundsTxt = s.rounds >= 999 ? 'Toutes' : `${s.rounds} manches`;
    const modeTxt = s.selectionMode === 'fair' ? 'Équitable' : 'Hasard';
    $('settings-summary').textContent = `${roundsTxt} · ${s.roundDurationSec}s · ${modeTxt}`;

    settingsSec.querySelectorAll('.chip-row').forEach((row) => {
      const key = row.dataset.setting;
      const currentVal = String(s[key]);
      row.querySelectorAll('.chip').forEach((chip) => {
        chip.classList.toggle('active', chip.dataset.value === currentVal);
      });
    });
  }

  // Sticky Footer buttons
  const readyBtn = $('btn-ready-toggle');
  const startBtn = $('btn-start-game');

  if (isScreen) {
    readyBtn.classList.add('hidden');
  } else {
    readyBtn.classList.remove('hidden');
    const isReady = Boolean(me?.ready);
    readyBtn.classList.toggle('btn-ready-active', isReady);
    readyBtn.classList.toggle('btn-secondary', !isReady);
    readyBtn.textContent = isReady ? '✅ Prêt !' : 'Je suis prêt !';
  }

  if (host) {
    startBtn.classList.remove('hidden');
    startBtn.disabled = room.totalPhotos === 0 || room.players.length === 0;
    startBtn.textContent =
      room.totalPhotos === 0
        ? 'Ajoutez des photos pour jouer'
        : `🎰 Lancer (${room.totalPhotos} photo${room.totalPhotos > 1 ? 's' : ''})`;
  } else {
    startBtn.classList.add('hidden');
  }
}

async function kickPlayer(targetPlayerId, name) {
  if (!window.confirm(`Retirer ${name} de la partie ?`)) return;
  try {
    await apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/kick`, {
      method: 'POST',
      body: { targetPlayerId },
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// =========================================================
// SUSPENSE VIEW
// =========================================================
function stopSuspenseAnimation() {
  if (state.suspenseInterval) {
    clearInterval(state.suspenseInterval);
    state.suspenseInterval = null;
  }
}

function renderSuspense(isFresh) {
  const round = state.room?.round;
  if (!round) return;
  $('suspense-round-badge').textContent = `MANCHE ${round.index} / ${round.total}`;

  if (!isFresh && state.suspenseInterval) return;
  stopSuspenseAnimation();

  const pool =
    state.room.players.length > 0
      ? state.room.players
      : [{ avatar: '📸', name: 'Photo mystère' }];
  let step = 0;

  const tick = () => {
    const p = pool[step % pool.length];
    $('roulette-avatar').textContent = p.avatar;
    $('roulette-name').textContent = p.name;
    if (step < 14) sound.rouletteTick(step);
    step++;
  };
  tick();
  state.suspenseInterval = setInterval(tick, 105);
}

// =========================================================
// GUESSING VIEW
// =========================================================
function stopGuessTimer() {
  if (state.timerRaf) {
    cancelAnimationFrame(state.timerRaf);
    state.timerRaf = null;
  }
  state.lastTickSec = null;
}

function startGuessTimer() {
  stopGuessTimer();
  const ringCircumference = 2 * Math.PI * 15.5; // ~97.39
  const ringFg = $('timer-ring-fg');
  const timerPill = $('guess-timer-pill');
  const timerText = $('guess-timer-text');
  const timerBar = $('guess-timer-bar');

  const frame = () => {
    const round = state.room?.round;
    if (!round || state.room.phase !== 'guessing') return;

    const nowServer = Date.now() + state.clockOffsetMs;
    const totalMs = Math.max(1000, round.phaseEndsAt - round.startedAt);
    const remainingMs = Math.max(0, round.phaseEndsAt - nowServer);
    const ratio = Math.max(0, Math.min(1, remainingMs / totalMs));
    const sec = Math.ceil(remainingMs / 1000);

    timerText.textContent = String(sec);
    ringFg.style.strokeDashoffset = String(ringCircumference * (1 - ratio));
    timerBar.style.transform = `scaleX(${ratio})`;

    const urgent = sec <= 3 && remainingMs > 0;
    const warn = sec <= 5 && !urgent;
    timerPill.classList.toggle('urgent', urgent);
    timerPill.classList.toggle('warn', warn);
    timerBar.style.background = urgent
      ? 'linear-gradient(90deg, #ff4d6d, #ff8c42)'
      : warn
      ? 'linear-gradient(90deg, #ffd166, #ff8c42)'
      : 'linear-gradient(90deg, #06d6a0, #00bbf9)';

    if (sec !== state.lastTickSec && sec <= 3 && sec >= 1) {
      state.lastTickSec = sec;
      sound.countdownTick(sec <= 2);
    }

    if (remainingMs > 0) {
      state.timerRaf = requestAnimationFrame(frame);
    }
  };
  state.timerRaf = requestAnimationFrame(frame);
}

function renderGuessing(isFresh) {
  const room = state.room;
  const round = room?.round;
  if (!round) return;

  const isScreen = Boolean(state.session?.isScreen);
  $('guess-round-badge').textContent = `Manche ${round.index} / ${round.total}`;
  $('guess-votes-count').textContent = `${round.votedCount}/${round.activePlayerCount} voté`;

  // Load photo only when photoId changes to prevent flicker on every vote broadcast
  if (round.photoId && state.displayedGuessPhotoId !== round.photoId) {
    state.displayedGuessPhotoId = round.photoId;
    const src = photoUrl(round.photoId);
    const img = $('guess-photo-img');
    const bg = $('guess-photo-bg');
    const loader = $('guess-photo-loader');
    loader.classList.remove('hidden');
    img.onload = () => loader.classList.add('hidden');
    img.onerror = () => loader.classList.add('hidden');
    img.src = src;
    bg.src = src;
    sound.photoPop();
  }

  if (isFresh) {
    startGuessTimer();
  }

  const voteGrid = $('vote-grid');
  const tvStatus = $('tv-vote-status');
  const prompt = $('vote-prompt');

  if (isScreen) {
    voteGrid.classList.add('hidden');
    tvStatus.classList.remove('hidden');
    prompt.textContent = 'Votez sur vos téléphones !';
    prompt.classList.remove('locked');
    tvStatus.innerHTML = '';
    const votedSet = new Set(round.votedPlayerIds || []);
    for (const p of room.players) {
      const chip = document.createElement('div');
      const hasVoted = votedSet.has(p.id);
      chip.className = `tv-voter-chip ${hasVoted ? 'voted' : ''}`;
      chip.textContent = `${p.avatar} ${p.name} ${hasVoted ? '✓' : '...'}`;
      tvStatus.appendChild(chip);
    }
    return;
  }

  voteGrid.classList.remove('hidden');
  tvStatus.classList.add('hidden');

  const myTarget = round.myVoteTargetId;
  if (myTarget) {
    prompt.textContent = 'Vote enregistré ✓ En attente des autres...';
    prompt.classList.add('locked');
  } else {
    prompt.textContent = 'À qui appartient cette photo ?';
    prompt.classList.remove('locked');
  }

  voteGrid.classList.toggle('compact', room.players.length > 6);
  voteGrid.innerHTML = '';

  for (const p of room.players) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isChosen = myTarget === p.id;
    const isDimmed = Boolean(myTarget) && !isChosen;
    btn.className = `vote-btn ${isChosen ? 'chosen' : ''} ${isDimmed ? 'dimmed' : ''}`;
    btn.style.borderColor = isChosen ? '#ffd166' : `${p.color}66`;
    btn.disabled = Boolean(myTarget);
    btn.innerHTML = `
      <span class="vb-avatar">${escapeHtml(p.avatar)}</span>
      <span class="vb-name">${escapeHtml(p.name)}</span>
    `;
    btn.addEventListener('click', () => submitVote(p.id));
    voteGrid.appendChild(btn);
  }
}

async function submitVote(targetPlayerId) {
  if (!state.session || state.room?.round?.myVoteTargetId) return;
  sound.voteLock();
  // Optimistic local lock
  state.room.round.myVoteTargetId = targetPlayerId;
  renderGuessing(false);
  try {
    await apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/vote`, {
      method: 'POST',
      body: { targetPlayerId },
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// =========================================================
// REVEAL VIEW
// =========================================================
function renderReveal(isFresh) {
  const room = state.room;
  const round = room?.round;
  if (!round) return;
  const isScreen = Boolean(state.session?.isScreen);
  const host = isMeHost();

  $('reveal-round-badge').textContent = `Manche ${round.index} / ${round.total}`;

  // Verdict banner
  const verdict = $('reveal-verdict');
  const vTitle = $('reveal-verdict-title');
  const vSub = $('reveal-verdict-sub');

  if (isScreen) {
    verdict.className = 'verdict-banner neutral';
    vTitle.textContent = `C’était ${round.owner?.avatar || ''} ${round.owner?.name || 'Mystère'} !`;
    const correctCnt = (round.votes || []).filter((v) => v.correct).length;
    vSub.textContent = `${correctCnt} bonne${correctCnt > 1 ? 's' : ''} réponse${correctCnt > 1 ? 's' : ''} sur ${round.votes?.length || 0}`;
    if (isFresh) sound.revealNeutral();
  } else {
    const res = round.myResult;
    if (res?.correct) {
      verdict.className = 'verdict-banner win';
      vTitle.textContent = 'BIEN JOUÉ ! 🎉';
      const bonusTxt = res.streakBonus > 0 ? ` (dont +${res.streakBonus} 🔥 série)` : '';
      vSub.textContent = `+${res.pointsGained} points${bonusTxt}`;
      if (isFresh) {
        sound.correct();
        launchConfetti(60);
      }
    } else if (res?.voted) {
      verdict.className = 'verdict-banner lose';
      vTitle.textContent = 'RATÉ ! 😅';
      vSub.textContent = '0 point cette fois — la prochaine est la bonne !';
      if (isFresh) sound.wrong();
    } else {
      verdict.className = 'verdict-banner lose';
      vTitle.textContent = 'TEMPS ÉCOULÉ ! ⏱️';
      vSub.textContent = 'Trop lent pour voter cette manche.';
      if (isFresh) sound.wrong();
    }
  }

  // Photo & Owner
  if (round.photoId && state.displayedRevealPhotoId !== round.photoId) {
    state.displayedRevealPhotoId = round.photoId;
    const src = photoUrl(round.photoId);
    $('reveal-photo-img').src = src;
    $('reveal-photo-bg').src = src;
  }
  const owner = round.owner || { avatar: '👤', name: 'Inconnu', color: '#ffd166' };
  $('reveal-owner-avatar').textContent = owner.avatar;
  $('reveal-owner-name').textContent = owner.name;
  $('reveal-owner-badge').style.borderColor = owner.color || '#ffd166';

  // Votes breakdown
  const votesList = $('reveal-votes-list');
  votesList.innerHTML = '';
  const votes = round.votes || [];
  if (votes.length === 0) {
    votesList.innerHTML = '<div class="muted-text">Personne n’a voté à temps !</div>';
  } else {
    const sortedVotes = [...votes].sort((a, b) => b.pointsGained - a.pointsGained);
    for (const v of sortedVotes) {
      const row = document.createElement('div');
      row.className = `vote-result-row ${v.correct ? 'correct' : 'wrong'}`;
      const sec = (v.answerTimeMs / 1000).toFixed(1);
      row.innerHTML = `
        <div class="vote-result-left">
          <span>${v.correct ? '✅' : '❌'}</span>
          <span>${escapeHtml(v.voterAvatar)} <strong>${escapeHtml(v.voterName)}</strong> → ${escapeHtml(v.targetName)}</span>
        </div>
        <div class="vote-result-pts ${v.pointsGained > 0 ? '' : 'zero'}">
          ${v.pointsGained > 0 ? `+${v.pointsGained}` : `${sec}s`}
        </div>
      `;
      votesList.appendChild(row);
    }
  }

  // Mini leaderboard
  renderLeaderboardInto($('reveal-leaderboard'), room.leaderboard);

  // Footer Next button
  const nextBtn = $('btn-next-round');
  const waitBar = $('waiting-host-next');
  const isLastRound = round.index >= round.total;

  if (host) {
    nextBtn.classList.remove('hidden');
    waitBar.classList.add('hidden');
    nextBtn.textContent = isLastRound ? '🏆 Voir le podium final' : 'Manche suivante →';
  } else {
    nextBtn.classList.add('hidden');
    waitBar.classList.remove('hidden');
    waitBar.textContent = room.settings.autoAdvance
      ? 'Passage automatique imminent...'
      : isLastRound
      ? 'En attente de l’hôte pour le podium...'
      : 'En attente de l’hôte pour la manche suivante...';
  }
}

function renderLeaderboardInto(container, leaderboard) {
  container.innerHTML = '';
  for (const p of leaderboard) {
    const isMe = p.id === state.session?.playerId;
    const row = document.createElement('div');
    row.className = `lb-row ${isMe ? 'is-me' : ''}`;

    const medal = p.rank === 1 ? '🥇' : p.rank === 2 ? '🥈' : p.rank === 3 ? '🥉' : `#${p.rank}`;
    const topCls = p.rank <= 3 ? `top-${p.rank}` : '';
    let deltaHtml = '';
    if (p.prevRank && p.prevRank !== p.rank) {
      const diff = p.prevRank - p.rank;
      deltaHtml =
        diff > 0
          ? `<span class="rank-delta up">▲${diff}</span>`
          : `<span class="rank-delta down">▼${Math.abs(diff)}</span>`;
    }
    const streakHtml = p.streak >= 2 ? `<span class="lb-streak">🔥${p.streak}</span>` : '';

    row.innerHTML = `
      <div class="lb-left">
        <span class="lb-rank ${topCls}">${medal}</span>
        <span class="lb-avatar">${escapeHtml(p.avatar)}</span>
        <span class="lb-name">${escapeHtml(p.name)}${streakHtml}</span>
      </div>
      <div class="lb-right">
        ${deltaHtml}
        <span class="lb-score">${p.score} pts</span>
      </div>
    `;
    container.appendChild(row);
  }
}

// =========================================================
// PODIUM VIEW
// =========================================================
function renderPodium(isFresh) {
  const room = state.room;
  if (!room) return;
  const host = isMeHost();

  if (isFresh) {
    sound.podiumFanfare();
    launchConfetti(130);
    setTimeout(() => launchConfetti(70), 650);
  }

  // Top 3 podium (display order: 2nd, 1st, 3rd)
  const top3Wrap = $('podium-top3');
  top3Wrap.innerHTML = '';
  const lb = room.leaderboard || [];
  const podiumOrder = [lb[1], lb[0], lb[2]].filter(Boolean);
  for (const p of podiumOrder) {
    const col = document.createElement('div');
    col.className = `podium-col place-${p.rank}`;
    col.innerHTML = `
      ${p.rank === 1 ? '<div class="podium-crown">👑</div>' : ''}
      <div class="podium-avatar">${escapeHtml(p.avatar)}</div>
      <div class="podium-name">${escapeHtml(p.name)}</div>
      <div class="podium-pts">${p.score} pts</div>
      <div class="podium-bar">${p.rank}</div>
    `;
    top3Wrap.appendChild(col);
  }

  renderLeaderboardInto($('podium-leaderboard'), lb);

  // Awards
  const awardsSec = $('podium-awards-section');
  const awardsGrid = $('podium-awards-grid');
  if (room.awards && room.awards.length > 0) {
    awardsSec.classList.remove('hidden');
    awardsGrid.innerHTML = '';
    for (const a of room.awards) {
      const card = document.createElement('div');
      card.className = 'award-card';
      card.innerHTML = `
        <div class="award-top"><span>${escapeHtml(a.icon)}</span><span>${escapeHtml(a.title)}</span></div>
        <div class="award-player">${escapeHtml(a.player.avatar)} ${escapeHtml(a.player.name)}</div>
        <div class="award-sub">${escapeHtml(a.subtitle)}</div>
      `;
      awardsGrid.appendChild(card);
    }
  } else {
    awardsSec.classList.add('hidden');
  }

  // Highlight photos
  const hlSec = $('podium-highlights-section');
  const hlGrid = $('podium-highlights-grid');
  if (room.highlights && room.highlights.length > 0) {
    hlSec.classList.remove('hidden');
    hlGrid.innerHTML = '';
    for (const h of room.highlights) {
      const card = document.createElement('div');
      card.className = 'highlight-card';
      const src = photoUrl(h.photoId);
      card.innerHTML = `
        <img src="${escapeHtml(src)}" alt="Photo moment fort" loading="lazy">
        <div class="highlight-meta">
          <div class="highlight-label">${escapeHtml(h.label)}</div>
          <div class="highlight-owner">Par ${escapeHtml(h.owner?.avatar || '')} ${escapeHtml(h.owner?.name || '')}</div>
        </div>
      `;
      card.addEventListener('click', () => openLightbox(src));
      hlGrid.appendChild(card);
    }
  } else {
    hlSec.classList.add('hidden');
  }

  // Host actions
  $('btn-play-again').classList.toggle('hidden', !host);
  $('btn-back-lobby').classList.toggle('hidden', !host);
  $('waiting-host-podium').classList.toggle('hidden', host);
}

// =========================================================
// MODALS (QR CODE & LIGHTBOX)
// =========================================================
function openQrModal(code = null) {
  const url = joinRoomUrl(code);
  $('modal-qr-img').src = qrSvgUrl(url);
  $('modal-qr-url').textContent = url;
  const codeBox = $('modal-room-code-box');
  if (code) {
    $('modal-room-code').textContent = code;
    codeBox.classList.remove('hidden');
  } else {
    codeBox.classList.add('hidden');
  }
  $('qr-modal').classList.remove('hidden');
}

function closeModal(id) {
  $(id).classList.add('hidden');
}

function openLightbox(src) {
  if (!src) return;
  $('lightbox-img').src = src;
  $('lightbox-modal').classList.remove('hidden');
}

function closeLightbox() {
  $('lightbox-modal').classList.add('hidden');
}

// =========================================================
// EVENT LISTENERS & BOOTSTRAP
// =========================================================
function bindEvents() {
  // Home profile
  $('input-name').addEventListener('input', (e) => {
    state.profile.name = e.target.value.slice(0, 20);
    saveProfile();
  });

  $('btn-pick-avatar').addEventListener('click', () => {
    sound.click();
    $('home-avatar-drawer').classList.toggle('hidden');
  });

  $('btn-create-room').addEventListener('click', () => createRoom({ asScreen: false }));
  $('btn-create-tv').addEventListener('click', () => {
    const code = $('input-code').value.trim().toUpperCase();
    if (code.length === 4) {
      joinExistingRoom(code, { asScreen: true });
    } else {
      createRoom({ asScreen: true });
    }
  });

  $('form-join').addEventListener('submit', (e) => {
    e.preventDefault();
    joinExistingRoom($('input-code').value);
  });

  $('input-code').addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  });

  $('btn-home-qr').addEventListener('click', () => {
    sound.click();
    openQrModal(null);
  });

  // Sound toggles
  document.querySelectorAll('.sound-toggle').forEach((btn) => {
    btn.addEventListener('click', () => {
      sound.toggleMute();
      updateSoundIcons();
    });
  });

  // Lobby actions
  $('btn-leave-lobby').addEventListener('click', () => {
    sound.click();
    leaveRoomLocally({ notifyServer: true });
  });

  $('btn-show-qr').addEventListener('click', () => {
    sound.click();
    openQrModal(state.session?.code || null);
  });
  $('btn-invite-inline').addEventListener('click', () => {
    sound.click();
    openQrModal(state.session?.code || null);
  });

  $('photo-file-input').addEventListener('change', (e) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = ''; // Allow re-selecting or adding more batches
    if (files.length > 0) handlePhotoFilesSelected(files);
  });

  $('btn-clear-photos').addEventListener('click', clearAllMyPhotos);
  $('btn-toggle-gallery').addEventListener('click', () => {
    sound.click();
    state.galleryExpanded = !state.galleryExpanded;
    renderMyPhotosGrid();
  });

  $('btn-toggle-settings').addEventListener('click', () => {
    sound.click();
    $('settings-body').classList.toggle('hidden');
  });

  $('host-settings-section').querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', async () => {
      if (!state.session) return;
      sound.click();
      const key = chip.closest('.chip-row').dataset.setting;
      let val = chip.dataset.value;
      if (key === 'rounds' || key === 'roundDurationSec') val = Number(val);
      if (key === 'autoAdvance') val = val === 'true';
      try {
        await apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/settings`, {
          method: 'POST',
          body: { [key]: val },
        });
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  $('btn-ready-toggle').addEventListener('click', async () => {
    if (!state.session) return;
    sound.click();
    const me = getMePlayer();
    const nextReady = !me?.ready;
    if (nextReady && (me?.photoCount ?? 0) === 0) {
      showToast('Astuce : pense à choisir tes photos avant !', 'info');
    }
    try {
      await apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/ready`, {
        method: 'POST',
        body: { ready: nextReady },
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btn-start-game').addEventListener('click', async () => {
    if (!state.session) return;
    sound.unlock();
    sound.click();
    try {
      await apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/start`, {
        method: 'POST',
        body: {},
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Zoom / Lightbox
  $('guess-photo-stage').addEventListener('click', () => openLightbox($('guess-photo-img').src));
  $('btn-zoom-guess').addEventListener('click', (e) => {
    e.stopPropagation();
    openLightbox($('guess-photo-img').src);
  });
  $('reveal-photo-stage').addEventListener('click', () => openLightbox($('reveal-photo-img').src));
  $('btn-zoom-reveal').addEventListener('click', (e) => {
    e.stopPropagation();
    openLightbox($('reveal-photo-img').src);
  });
  $('btn-close-lightbox').addEventListener('click', closeLightbox);
  $('lightbox-modal').addEventListener('click', (e) => {
    if (e.target === $('lightbox-modal')) closeLightbox();
  });

  // Reactions
  $('reactions-bar').querySelectorAll('.react-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.session) return;
      sound.click();
      apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/react`, {
        method: 'POST',
        body: { emoji: btn.dataset.emoji },
      }).catch(() => {});
    });
  });

  // Next round
  $('btn-next-round').addEventListener('click', async () => {
    if (!state.session) return;
    sound.click();
    try {
      await apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/next`, { method: 'POST' });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Podium rematch actions
  $('btn-play-again').addEventListener('click', async () => {
    if (!state.session) return;
    sound.click();
    try {
      await apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/rematch`, {
        method: 'POST',
        body: { mode: 'play_again' },
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btn-back-lobby').addEventListener('click', async () => {
    if (!state.session) return;
    sound.click();
    try {
      await apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/rematch`, {
        method: 'POST',
        body: { mode: 'lobby' },
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Modal closing & copy link
  document.querySelectorAll('[data-close-modal]').forEach((el) => {
    el.addEventListener('click', () => closeModal(el.dataset.closeModal));
  });

  $('btn-copy-url').addEventListener('click', async () => {
    const url = $('modal-qr-url').textContent;
    try {
      await navigator.clipboard.writeText(url);
      showToast('Lien copié !', 'success', 1800);
    } catch {
      showToast('Copie le lien manuellement ci-dessus.', 'info');
    }
  });

  // Re-sync when mobile tab returns from background / iOS Photos picker
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.session) {
      apiJson(`/api/rooms/${encodeURIComponent(state.session.code)}/state`)
        .then((snap) => {
          applyRoomState(snap);
          if (!state.sse || state.sse.readyState === EventSource.CLOSED) {
            connectSse();
          }
        })
        .catch(() => {});
    }
  });
}

async function init() {
  renderHomeProfile();
  updateSoundIcons();
  bindEvents();

  await refreshServerInfo();

  const urlParams = new URLSearchParams(window.location.search);
  const urlRoom = (urlParams.get('room') || '').trim().toUpperCase();
  const saved = loadSavedSession();

  // Attempt seamless reconnect if session matches URL (or no URL room override)
  if (saved && (!urlRoom || saved.code === urlRoom)) {
    const ok = await joinExistingRoom(saved.code, {
      asScreen: Boolean(saved.isScreen),
      silent: true,
      reconnectCreds: saved,
    });
    if (ok) return;
    saveSession(null);
  }

  if (urlRoom && urlRoom.length === 4) {
    $('input-code').value = urlRoom;
    showToast(`Salon ${urlRoom} prêt — entre ton pseudo et clique sur Rejoindre !`, 'info', 4000);
    $('input-name').focus();
  }

  showView('view-home');
}

init();
