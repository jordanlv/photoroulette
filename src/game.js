import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOM_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const AVATARS = [
  '🦊', '🐸', '🦁', '🐼', '🐨', '🐯', '🐙', '🦄',
  '🦖', '🐧', '🐝', '🦋', '🦩', '🐬', '🐵', '🐶',
  '🐱', '🐰', '🐻', '🦉', '🦝', '🦥', '🐲', '👽',
];
const COLORS = [
  '#ff4d6d', '#ff8c42', '#ffd166', '#06d6a0',
  '#00bbf9', '#7b61ff', '#f15bb5', '#38bdf8',
  '#a3e635', '#fb7185', '#c084fc', '#2dd4bf',
];
const REACTIONS = ['😂', '😱', '🔥', '💀', '❤️', '🫣'];

const SUSPENSE_MS = 2200;
const ALL_VOTED_DELAY_MS = 380;
const ROOM_IDLE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

function randomCode(len = 4) {
  let out = '';
  const bytes = crypto.randomBytes(len);
  for (let i = 0; i < len; i++) {
    out += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  }
  return out;
}

function randomId(bytes = 12) {
  return crypto.randomBytes(bytes).toString('hex');
}

function sanitizeName(raw) {
  const cleaned = String(raw ?? '').trim().replace(/\s+/g, ' ').slice(0, 20);
  return cleaned || 'Joueur';
}

export class GameManager {
  constructor({ storageDir, suspenseMs = SUSPENSE_MS, allVotedDelayMs = ALL_VOTED_DELAY_MS } = {}) {
    this.storageDir = storageDir || path.join(os.tmpdir(), `photoroulette-${process.pid}-${randomId(4)}`);
    fs.mkdirSync(this.storageDir, { recursive: true });
    this.suspenseMs = suspenseMs;
    this.allVotedDelayMs = allVotedDelayMs;
    this.rooms = new Map();
    this.cleanupInterval = setInterval(() => this.pruneInactiveRooms(), 10 * 60 * 1000);
    this.cleanupInterval.unref?.();
  }

  destroy() {
    clearInterval(this.cleanupInterval);
    for (const room of this.rooms.values()) {
      this._clearTimer(room);
      for (const client of room.sseClients) {
        try { client.res.end(); } catch {}
      }
    }
    this.rooms.clear();
    try {
      fs.rmSync(this.storageDir, { recursive: true, force: true });
    } catch {}
  }

  _clearTimer(room) {
    if (room._timer) {
      clearTimeout(room._timer);
      room._timer = null;
    }
  }

  _touch(room) {
    room.lastActivityAt = Date.now();
  }

  _roomDir(code) {
    const dir = path.join(this.storageDir, code);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  _deletePhotoFile(photo) {
    if (!photo?.filePath) return;
    fs.unlink(photo.filePath, () => {});
  }

  pruneInactiveRooms() {
    const now = Date.now();
    for (const [code, room] of this.rooms.entries()) {
      if (room.sseClients.size === 0 && now - room.lastActivityAt > ROOM_IDLE_TTL_MS) {
        this.deleteRoom(code);
      }
    }
  }

  deleteRoom(code) {
    const room = this.rooms.get(code);
    if (!room) return;
    this._clearTimer(room);
    for (const client of room.sseClients) {
      try { client.res.end(); } catch {}
    }
    room.sseClients.clear();
    this.rooms.delete(code);
    try {
      fs.rmSync(path.join(this.storageDir, code), { recursive: true, force: true });
    } catch {}
  }

  listPublicRooms() {
    const list = [];
    for (const room of this.rooms.values()) {
      const connectedPlayers = [...room.players.values()].filter((p) => p.connected).length;
      if (room.players.size === 0 && room.screenTokens.size === 0) continue;
      list.push({
        code: room.code,
        phase: room.phase,
        playerCount: room.players.size,
        connectedCount: connectedPlayers,
        photoCount: room.photos.size,
        hostName: room.players.get(room.hostId)?.name || 'Écran TV',
        createdAt: room.createdAt,
      });
    }
    list.sort((a, b) => b.createdAt - a.createdAt);
    return list;
  }

  getRoom(code) {
    if (!code) return null;
    return this.rooms.get(String(code).trim().toUpperCase()) || null;
  }

  createRoom({ hostName, avatar, color, asScreen = false } = {}) {
    let code = randomCode(4);
    while (this.rooms.has(code)) {
      code = randomCode(4);
    }
    const room = {
      code,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      phase: 'lobby',
      hostId: null,
      screenTokens: new Set(),
      settings: {
        rounds: 15,
        roundDurationSec: 10,
        selectionMode: 'fair', // 'fair' | 'random'
        autoAdvance: false,
        autoAdvanceSec: 6,
      },
      players: new Map(),
      photos: new Map(),
      usedPhotoIds: new Set(),
      round: null,
      lastOwnerId: null,
      history: [],
      sseClients: new Set(),
      _timer: null,
    };
    this.rooms.set(code, room);
    this._roomDir(code);

    if (asScreen) {
      const screenToken = randomId(16);
      room.screenTokens.add(screenToken);
      return { room, screenToken, player: null };
    }

    const player = this._createPlayer(room, { name: hostName, avatar, color, isHost: true });
    room.hostId = player.id;
    return { room, player, screenToken: null };
  }

  _pickDefaultAvatarAndColor(room) {
    const usedAvatars = new Set([...room.players.values()].map((p) => p.avatar));
    const usedColors = new Set([...room.players.values()].map((p) => p.color));
    const avatar = AVATARS.find((a) => !usedAvatars.has(a)) || AVATARS[room.players.size % AVATARS.length];
    const color = COLORS.find((c) => !usedColors.has(c)) || COLORS[room.players.size % COLORS.length];
    return { avatar, color };
  }

  _createPlayer(room, { name, avatar, color, isHost = false }) {
    const defaults = this._pickDefaultAvatarAndColor(room);
    const id = randomId(8);
    const token = randomId(16);
    const player = {
      id,
      token,
      name: sanitizeName(name),
      avatar: AVATARS.includes(avatar) ? avatar : defaults.avatar,
      color: COLORS.includes(color) ? color : defaults.color,
      isHost,
      connected: true,
      ready: false,
      joinedAt: Date.now(),
      score: 0,
      prevRank: null,
      streak: 0,
      bestStreak: 0,
      correctCount: 0,
      voteCount: 0,
      totalCorrectTimeMs: 0,
      fooledOthersCount: 0,
      timesFeatured: 0,
      photoIds: [],
    };
    room.players.set(id, player);
    return player;
  }

  joinRoom(code, { name, avatar, color, playerId, token, asScreen = false } = {}) {
    const room = this.getRoom(code);
    if (!room) {
      return { error: 'Partie introuvable. Vérifie le code !', status: 404 };
    }
    this._touch(room);

    if (asScreen) {
      if (token && room.screenTokens.has(token)) {
        return { room, screenToken: token, player: null };
      }
      const screenToken = randomId(16);
      room.screenTokens.add(screenToken);
      return { room, screenToken, player: null };
    }

    // Reconnect existing player if valid credentials provided
    if (playerId && token) {
      const existing = room.players.get(playerId);
      if (existing && existing.token === token) {
        existing.connected = true;
        if (name && name.trim()) existing.name = sanitizeName(name);
        if (avatar && AVATARS.includes(avatar)) existing.avatar = avatar;
        if (color && COLORS.includes(color)) existing.color = color;
        this._ensureHost(room);
        this.broadcastState(room);
        return { room, player: existing, reconnected: true };
      }
    }

    if (room.players.size >= 24) {
      return { error: 'Cette partie est complète (24 joueurs max).', status: 400 };
    }

    const isHost = !room.hostId || !room.players.has(room.hostId);
    const player = this._createPlayer(room, { name, avatar, color, isHost });
    if (isHost) room.hostId = player.id;
    this.broadcastState(room);
    return { room, player, reconnected: false };
  }

  authenticate(room, { playerId, token, screenToken }) {
    if (screenToken && room.screenTokens.has(screenToken)) {
      return { isScreen: true, isHost: true, player: null };
    }
    if (playerId && token) {
      const player = room.players.get(playerId);
      if (player && player.token === token) {
        return { isScreen: false, isHost: room.hostId === player.id, player };
      }
    }
    return null;
  }

  _ensureHost(room) {
    const current = room.players.get(room.hostId);
    if (current && current.connected) {
      current.isHost = true;
      return;
    }
    const nextHost =
      [...room.players.values()].find((p) => p.connected) ||
      [...room.players.values()][0] ||
      null;
    for (const p of room.players.values()) p.isHost = false;
    if (nextHost) {
      nextHost.isHost = true;
      room.hostId = nextHost.id;
    } else {
      room.hostId = null;
    }
  }

  updateProfile(room, player, { name, avatar, color }) {
    this._touch(room);
    if (typeof name === 'string' && name.trim()) player.name = sanitizeName(name);
    if (avatar && AVATARS.includes(avatar)) player.avatar = avatar;
    if (color && COLORS.includes(color)) player.color = color;
    this.broadcastState(room);
  }

  setReady(room, player, ready) {
    this._touch(room);
    player.ready = Boolean(ready);
    this.broadcastState(room);
  }

  updateSettings(room, patch) {
    this._touch(room);
    if (room.phase !== 'lobby' && room.phase !== 'podium') {
      return { error: 'Impossible de changer les réglages en pleine manche.' };
    }
    if (patch.rounds !== undefined) {
      const n = Number(patch.rounds);
      if ([5, 10, 15, 20, 30, 999].includes(n)) room.settings.rounds = n;
    }
    if (patch.roundDurationSec !== undefined) {
      const d = Number(patch.roundDurationSec);
      if ([5, 8, 10, 15, 20].includes(d)) room.settings.roundDurationSec = d;
    }
    if (patch.selectionMode === 'fair' || patch.selectionMode === 'random') {
      room.settings.selectionMode = patch.selectionMode;
    }
    if (typeof patch.autoAdvance === 'boolean') {
      room.settings.autoAdvance = patch.autoAdvance;
    }
    this.broadcastState(room);
    return { ok: true };
  }

  addPhoto(room, player, buffer, mimeType) {
    this._touch(room);
    const allowedMimes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
    const cleanMime = allowedMimes.has(mimeType) ? mimeType : 'image/jpeg';
    if (!buffer || buffer.length < 32) {
      return { error: 'Fichier image vide ou invalide.', status: 400 };
    }
    if (buffer.length > 12 * 1024 * 1024) {
      return { error: 'Image trop lourde (12 Mo max par photo).', status: 413 };
    }
    if (player.photoIds.length >= 500) {
      return { error: 'Limite atteinte (500 photos par joueur).', status: 400 };
    }

    const photoId = randomId(12);
    const ext = cleanMime === 'image/png' ? 'png' : cleanMime === 'image/webp' ? 'webp' : 'jpg';
    const filePath = path.join(this._roomDir(room.code), `${photoId}.${ext}`);
    fs.writeFileSync(filePath, buffer);

    const meta = {
      id: photoId,
      ownerId: player.id,
      mimeType: cleanMime,
      filePath,
      size: buffer.length,
      uploadedAt: Date.now(),
    };
    room.photos.set(photoId, meta);
    player.photoIds.push(photoId);
    this.broadcastState(room);
    return { photo: { id: photoId, size: meta.size, uploadedAt: meta.uploadedAt } };
  }

  deletePhoto(room, player, photoId) {
    this._touch(room);
    const photo = room.photos.get(photoId);
    if (!photo || photo.ownerId !== player.id) {
      return { error: 'Photo introuvable.', status: 404 };
    }
    if (room.round && room.round.photoId === photoId && room.phase !== 'lobby') {
      return { error: 'Cette photo est en cours de jeu.', status: 409 };
    }
    room.photos.delete(photoId);
    room.usedPhotoIds.delete(photoId);
    player.photoIds = player.photoIds.filter((id) => id !== photoId);
    this._deletePhotoFile(photo);
    if (player.photoIds.length === 0) player.ready = false;
    this.broadcastState(room);
    return { ok: true };
  }

  clearPlayerPhotos(room, player) {
    this._touch(room);
    if (room.phase !== 'lobby' && room.phase !== 'podium') {
      return { error: 'Impossible de supprimer tes photos pendant une partie.', status: 409 };
    }
    for (const id of player.photoIds) {
      const photo = room.photos.get(id);
      if (photo) this._deletePhotoFile(photo);
      room.photos.delete(id);
      room.usedPhotoIds.delete(id);
    }
    player.photoIds = [];
    player.ready = false;
    this.broadcastState(room);
    return { ok: true };
  }

  getPlayerPhotos(room, player) {
    return player.photoIds
      .map((id) => room.photos.get(id))
      .filter(Boolean)
      .map((p) => ({ id: p.id, size: p.size, uploadedAt: p.uploadedAt }));
  }

  canAccessPhoto(room, photoId, auth) {
    const photo = room.photos.get(photoId);
    if (!photo || !auth) return null;
    // Owner can always preview their own uploaded photos
    if (auth.player && photo.ownerId === auth.player.id) {
      return photo;
    }
    // Current round photo is visible to everyone in the room during guessing or reveal
    if ((room.phase === 'guessing' || room.phase === 'reveal') && room.round?.photoId === photoId) {
      return photo;
    }
    // Previously revealed photos can be displayed on the podium
    if (room.phase === 'podium' && room.history.some((h) => h.photoId === photoId)) {
      return photo;
    }
    return null;
  }

  removePlayer(room, targetPlayerId) {
    const player = room.players.get(targetPlayerId);
    if (!player) return { error: 'Joueur introuvable.' };
    this._touch(room);

    // If still in lobby, also remove their photos so nobody guesses a kicked player
    if (room.phase === 'lobby' || room.phase === 'podium') {
      for (const pid of player.photoIds) {
        const photo = room.photos.get(pid);
        if (photo) this._deletePhotoFile(photo);
        room.photos.delete(pid);
        room.usedPhotoIds.delete(pid);
      }
    }
    room.players.delete(targetPlayerId);
    this._ensureHost(room);

    // Close SSE clients of removed player
    for (const client of room.sseClients) {
      if (client.playerId === targetPlayerId) {
        this._sendEvent(client.res, 'kicked', { reason: 'removed' });
        try { client.res.end(); } catch {}
        room.sseClients.delete(client);
      }
    }

    if (room.phase === 'guessing') {
      this._checkAllVoted(room);
    }
    this.broadcastState(room);
    return { ok: true };
  }

  startGame(room, { resetUsedPhotos = false } = {}) {
    this._touch(room);
    if (room.players.size === 0) {
      return { error: 'Il faut au moins 1 joueur pour lancer !', status: 400 };
    }
    if (room.photos.size === 0) {
      return { error: 'Ajoutez au moins une photo avant de lancer la partie !', status: 400 };
    }

    this._clearTimer(room);
    if (resetUsedPhotos) {
      room.usedPhotoIds.clear();
    }

    // Count available photos (only photos belonging to current players)
    const activePhotos = [...room.photos.values()].filter((p) => room.players.has(p.ownerId));
    if (activePhotos.length === 0) {
      return { error: 'Aucune photo active disponible dans le salon.', status: 400 };
    }

    // If no unused photos remain from a previous rematch, reshuffle the pool
    const unusedCount = activePhotos.filter((p) => !room.usedPhotoIds.has(p.id)).length;
    if (unusedCount === 0) {
      room.usedPhotoIds.clear();
    }

    // Reset player scores & round stats
    for (const p of room.players.values()) {
      p.score = 0;
      p.prevRank = null;
      p.streak = 0;
      p.bestStreak = 0;
      p.correctCount = 0;
      p.voteCount = 0;
      p.totalCorrectTimeMs = 0;
      p.fooledOthersCount = 0;
      p.timesFeatured = 0;
      p.ready = false;
    }
    room.history = [];
    room.lastOwnerId = null;

    const remainingPool = activePhotos.filter((p) => !room.usedPhotoIds.has(p.id)).length;
    const totalRounds =
      room.settings.rounds >= 999
        ? remainingPool
        : Math.min(room.settings.rounds, remainingPool);

    room.totalRounds = Math.max(1, totalRounds);
    room.currentRoundIndex = 0;
    this._startNextRound(room);
    return { ok: true };
  }

  _pickNextPhoto(room) {
    const activePhotos = [...room.photos.values()].filter((p) => room.players.has(p.ownerId));
    if (activePhotos.length === 0) return null;

    let candidates = activePhotos.filter((p) => !room.usedPhotoIds.has(p.id));
    if (candidates.length === 0) {
      room.usedPhotoIds.clear();
      candidates = activePhotos;
    }

    if (room.settings.selectionMode === 'fair') {
      // Group unused photos by owner
      const byOwner = new Map();
      for (const photo of candidates) {
        if (!byOwner.has(photo.ownerId)) byOwner.set(photo.ownerId, []);
        byOwner.get(photo.ownerId).push(photo);
      }
      const ownerIds = [...byOwner.keys()];
      // Avoid repeating the same owner twice in a row when multiple owners remain
      const eligibleOwners =
        ownerIds.length > 1 && room.lastOwnerId
          ? ownerIds.filter((id) => id !== room.lastOwnerId)
          : ownerIds;

      let minFeatured = Infinity;
      for (const oid of eligibleOwners) {
        const count = room.players.get(oid)?.timesFeatured ?? 0;
        if (count < minFeatured) minFeatured = count;
      }
      const leastFeatured = eligibleOwners.filter(
        (oid) => (room.players.get(oid)?.timesFeatured ?? 0) === minFeatured
      );
      const chosenOwnerId = leastFeatured[crypto.randomInt(leastFeatured.length)];
      const ownerPhotos = byOwner.get(chosenOwnerId);
      return ownerPhotos[crypto.randomInt(ownerPhotos.length)];
    }

    // Pure random (still gently avoiding back-to-back identical owner if >1 owner exists)
    const nonRepeat =
      room.lastOwnerId && candidates.some((p) => p.ownerId !== room.lastOwnerId)
        ? candidates.filter((p) => p.ownerId !== room.lastOwnerId)
        : candidates;
    return nonRepeat[crypto.randomInt(nonRepeat.length)];
  }

  _startNextRound(room) {
    this._clearTimer(room);
    room.currentRoundIndex += 1;

    if (room.currentRoundIndex > room.totalRounds) {
      this._enterPodium(room);
      return;
    }

    const photo = this._pickNextPhoto(room);
    if (!photo) {
      this._enterPodium(room);
      return;
    }

    const owner = room.players.get(photo.ownerId);
    room.usedPhotoIds.add(photo.id);
    room.lastOwnerId = photo.ownerId;
    if (owner) owner.timesFeatured += 1;

    const now = Date.now();
    room.phase = 'suspense';
    room.round = {
      index: room.currentRoundIndex,
      total: room.totalRounds,
      photoId: photo.id,
      ownerId: photo.ownerId,
      ownerSnapshot: owner
        ? { id: owner.id, name: owner.name, avatar: owner.avatar, color: owner.color }
        : { id: photo.ownerId, name: 'Ancien joueur', avatar: '👻', color: '#888888' },
      startedAt: now,
      phaseEndsAt: now + this.suspenseMs,
      votes: new Map(),
      reactionCounts: {},
      totalReactions: 0,
    };

    this.broadcastState(room);
    room._timer = setTimeout(() => this._enterGuessing(room), this.suspenseMs);
  }

  _enterGuessing(room) {
    if (!room.round || room.phase !== 'suspense') return;
    this._clearTimer(room);
    const now = Date.now();
    const durationMs = room.settings.roundDurationSec * 1000;
    room.phase = 'guessing';
    room.round.startedAt = now;
    room.round.phaseEndsAt = now + durationMs;

    this.broadcastState(room);
    room._timer = setTimeout(() => this._enterReveal(room), durationMs);
  }

  submitVote(room, player, targetPlayerId) {
    this._touch(room);
    if (room.phase !== 'guessing' || !room.round) {
      return { error: 'Le vote n’est pas ouvert en ce moment.', status: 409 };
    }
    if (room.round.votes.has(player.id)) {
      return { error: 'Tu as déjà voté pour cette manche !', status: 409 };
    }
    if (!room.players.has(targetPlayerId)) {
      return { error: 'Joueur cible invalide.', status: 400 };
    }

    const now = Date.now();
    const durationMs = Math.max(1000, room.round.phaseEndsAt - room.round.startedAt);
    const elapsedMs = Math.max(0, Math.min(durationMs, now - room.round.startedAt));
    const remainingRatio = Math.max(0, 1 - elapsedMs / durationMs);
    const correct = targetPlayerId === room.round.ownerId;

    let basePoints = 0;
    let streakBonus = 0;
    if (correct) {
      basePoints = 500 + Math.round(500 * remainingRatio);
      const nextStreak = player.streak + 1;
      streakBonus = nextStreak >= 2 ? Math.min((nextStreak - 1) * 75, 300) : 0;
    }

    room.round.votes.set(player.id, {
      voterId: player.id,
      targetPlayerId,
      submittedAt: now,
      answerTimeMs: elapsedMs,
      correct,
      basePoints,
      streakBonus,
      pointsGained: basePoints + streakBonus,
    });

    this.broadcastState(room);
    this._checkAllVoted(room);
    return { ok: true, locked: true };
  }

  _checkAllVoted(room) {
    if (room.phase !== 'guessing' || !room.round) return;
    const activePlayers = [...room.players.values()].filter((p) => p.connected);
    if (activePlayers.length === 0) return;
    const allVoted = activePlayers.every((p) => room.round.votes.has(p.id));
    if (allVoted) {
      this._clearTimer(room);
      room._timer = setTimeout(() => this._enterReveal(room), this.allVotedDelayMs);
    }
  }

  _rankSnapshot(room) {
    const sorted = [...room.players.values()].sort((a, b) => b.score - a.score || a.joinedAt - b.joinedAt);
    const ranks = new Map();
    sorted.forEach((p, idx) => ranks.set(p.id, idx + 1));
    return ranks;
  }

  _enterReveal(room) {
    if (!room.round || room.phase !== 'guessing') return;
    this._clearTimer(room);

    // Record pre-round ranks for movement indicators
    const prevRanks = this._rankSnapshot(room);
    for (const p of room.players.values()) {
      p.prevRank = prevRanks.get(p.id) ?? null;
    }

    const owner = room.players.get(room.round.ownerId);
    let correctVotes = 0;
    let nonOwnerWrongVotes = 0;

    for (const p of room.players.values()) {
      const vote = room.round.votes.get(p.id);
      if (vote) {
        p.voteCount += 1;
        if (vote.correct) {
          p.score += vote.pointsGained;
          p.streak += 1;
          p.bestStreak = Math.max(p.bestStreak, p.streak);
          p.correctCount += 1;
          p.totalCorrectTimeMs += vote.answerTimeMs;
          correctVotes += 1;
        } else {
          p.streak = 0;
          if (p.id !== room.round.ownerId) nonOwnerWrongVotes += 1;
        }
      } else {
        // Did not vote in time
        p.streak = 0;
        if (p.connected && p.id !== room.round.ownerId) nonOwnerWrongVotes += 1;
      }
    }

    if (owner) {
      owner.fooledOthersCount += nonOwnerWrongVotes;
    }

    room.history.push({
      index: room.round.index,
      photoId: room.round.photoId,
      ownerId: room.round.ownerId,
      ownerSnapshot: room.round.ownerSnapshot,
      totalVotes: room.round.votes.size,
      correctVotes,
      wrongVotes: nonOwnerWrongVotes,
      reactionCount: 0,
    });

    const now = Date.now();
    room.phase = 'reveal';
    room.round.phaseEndsAt = room.settings.autoAdvance
      ? now + room.settings.autoAdvanceSec * 1000
      : null;

    this.broadcastState(room);

    if (room.settings.autoAdvance) {
      room._timer = setTimeout(
        () => this._startNextRound(room),
        room.settings.autoAdvanceSec * 1000
      );
    }
  }

  nextRound(room) {
    this._touch(room);
    if (room.phase !== 'reveal') {
      return { error: 'Pas en phase de révélation.', status: 409 };
    }
    this._startNextRound(room);
    return { ok: true };
  }

  sendReaction(room, senderName, emoji) {
    if (room.phase !== 'reveal' && room.phase !== 'podium') return { ok: false };
    if (!REACTIONS.includes(emoji)) return { error: 'Émoji non supporté.', status: 400 };
    this._touch(room);

    if (room.round && room.phase === 'reveal') {
      room.round.reactionCounts[emoji] = (room.round.reactionCounts[emoji] || 0) + 1;
      room.round.totalReactions += 1;
      const lastHistory = room.history[room.history.length - 1];
      if (lastHistory && lastHistory.photoId === room.round.photoId) {
        lastHistory.reactionCount = room.round.totalReactions;
      }
    }

    const payload = {
      id: randomId(4),
      emoji,
      senderName: senderName || '',
      ts: Date.now(),
    };
    for (const client of room.sseClients) {
      this._sendEvent(client.res, 'reaction', payload);
    }
    return { ok: true };
  }

  _enterPodium(room) {
    this._clearTimer(room);
    room.phase = 'podium';
    room.round = null;
    this.broadcastState(room);
  }

  returnToLobby(room) {
    this._touch(room);
    this._clearTimer(room);
    room.phase = 'lobby';
    room.round = null;
    for (const p of room.players.values()) {
      p.ready = false;
    }
    this.broadcastState(room);
    return { ok: true };
  }

  _computeAwards(room) {
    const players = [...room.players.values()];
    if (players.length === 0) return [];
    const awards = [];

    // Best accuracy (at least 1 vote)
    const voters = players.filter((p) => p.voteCount > 0);
    if (voters.length > 0) {
      const detective = [...voters].sort(
        (a, b) => b.correctCount / b.voteCount - a.correctCount / a.voteCount || b.correctCount - a.correctCount
      )[0];
      if (detective.correctCount > 0) {
        const pct = Math.round((detective.correctCount / detective.voteCount) * 100);
        awards.push({
          icon: '🎯',
          title: 'Le Détective',
          subtitle: `${pct}% de bonnes réponses`,
          player: { id: detective.id, name: detective.name, avatar: detective.avatar, color: detective.color },
        });
      }
    }

    // Fastest average correct guess
    const fastCandidates = players.filter((p) => p.correctCount > 0);
    if (fastCandidates.length > 0) {
      const lightning = [...fastCandidates].sort(
        (a, b) => a.totalCorrectTimeMs / a.correctCount - b.totalCorrectTimeMs / b.correctCount
      )[0];
      const avgSec = (lightning.totalCorrectTimeMs / lightning.correctCount / 1000).toFixed(1);
      awards.push({
        icon: '⚡',
        title: 'Réflexes Éclair',
        subtitle: `${avgSec}s en moyenne`,
        player: { id: lightning.id, name: lightning.name, avatar: lightning.avatar, color: lightning.color },
      });
    }

    // Longest streak
    const streakBest = [...players].sort((a, b) => b.bestStreak - a.bestStreak)[0];
    if (streakBest && streakBest.bestStreak >= 2) {
      awards.push({
        icon: '🔥',
        title: 'Inarrêtable',
        subtitle: `Série de ${streakBest.bestStreak} d’affilée`,
        player: { id: streakBest.id, name: streakBest.name, avatar: streakBest.avatar, color: streakBest.color },
      });
    }

    // Most elusive (fooled the most people)
    const elusive = [...players].sort((a, b) => b.fooledOthersCount - a.fooledOthersCount)[0];
    if (elusive && elusive.fooledOthersCount > 0) {
      awards.push({
        icon: '🕵️',
        title: 'L’Insaisissable',
        subtitle: `A piégé ${elusive.fooledOthersCount} vote${elusive.fooledOthersCount > 1 ? 's' : ''}`,
        player: { id: elusive.id, name: elusive.name, avatar: elusive.avatar, color: elusive.color },
      });
    }

    return awards;
  }

  _computeHighlightPhotos(room) {
    if (room.history.length === 0) return [];
    const highlights = [];

    const mostReacted = [...room.history].sort((a, b) => b.reactionCount - a.reactionCount)[0];
    if (mostReacted && mostReacted.reactionCount > 0) {
      highlights.push({
        label: `⭐ Photo la plus réagie (${mostReacted.reactionCount})`,
        photoId: mostReacted.photoId,
        owner: mostReacted.ownerSnapshot,
      });
    }

    const trickiest = [...room.history].sort((a, b) => b.wrongVotes - a.wrongVotes)[0];
    if (trickiest && trickiest.wrongVotes > 0 && trickiest.photoId !== mostReacted?.photoId) {
      highlights.push({
        label: `🤯 Photo la plus piège (${trickiest.wrongVotes} raté${trickiest.wrongVotes > 1 ? 's' : ''})`,
        photoId: trickiest.photoId,
        owner: trickiest.ownerSnapshot,
      });
    }

    return highlights;
  }

  serializeRoomState(room, viewerPlayerId = null) {
    const sortedPlayers = [...room.players.values()].sort(
      (a, b) => b.score - a.score || a.joinedAt - b.joinedAt
    );
    const rankMap = new Map();
    sortedPlayers.forEach((p, idx) => rankMap.set(p.id, idx + 1));

    const playersPublic = [...room.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      color: p.color,
      isHost: room.hostId === p.id,
      connected: p.connected,
      ready: p.ready,
      photoCount: p.photoIds.length,
      score: p.score,
      rank: rankMap.get(p.id),
      prevRank: p.prevRank,
      streak: p.streak,
      correctCount: p.correctCount,
      voteCount: p.voteCount,
    }));

    const leaderboard = sortedPlayers.map((p, idx) => ({
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      color: p.color,
      score: p.score,
      rank: idx + 1,
      prevRank: p.prevRank,
      streak: p.streak,
      correctCount: p.correctCount,
      voteCount: p.voteCount,
    }));

    let roundPublic = null;
    if (room.round) {
      const votedIds = [...room.round.votes.keys()];
      const viewerVote = viewerPlayerId ? room.round.votes.get(viewerPlayerId) || null : null;

      roundPublic = {
        index: room.round.index,
        total: room.round.total,
        startedAt: room.round.startedAt,
        phaseEndsAt: room.round.phaseEndsAt,
        // Never leak photoId before guessing, and NEVER leak ownerId before reveal!
        photoId: room.phase === 'guessing' || room.phase === 'reveal' ? room.round.photoId : null,
        votedCount: votedIds.length,
        activePlayerCount: [...room.players.values()].filter((p) => p.connected).length,
        votedPlayerIds: votedIds,
        myVoteTargetId: viewerVote ? viewerVote.targetPlayerId : null,
      };

      if (room.phase === 'reveal') {
        roundPublic.owner = room.round.ownerSnapshot;
        roundPublic.votes = [...room.round.votes.values()].map((v) => {
          const voter = room.players.get(v.voterId);
          const target = room.players.get(v.targetPlayerId);
          return {
            voterId: v.voterId,
            voterName: voter?.name || 'Joueur',
            voterAvatar: voter?.avatar || '👤',
            voterColor: voter?.color || '#888',
            targetPlayerId: v.targetPlayerId,
            targetName: target?.name || 'Joueur',
            correct: v.correct,
            pointsGained: v.pointsGained,
            streakBonus: v.streakBonus,
            answerTimeMs: v.answerTimeMs,
          };
        });
        roundPublic.myResult = viewerVote
          ? {
              voted: true,
              correct: viewerVote.correct,
              pointsGained: viewerVote.pointsGained,
              streakBonus: viewerVote.streakBonus,
              answerTimeMs: viewerVote.answerTimeMs,
            }
          : { voted: false, correct: false, pointsGained: 0, streakBonus: 0 };
      }
    }

    const activePhotoCount = [...room.photos.values()].filter((p) => room.players.has(p.ownerId)).length;
    const unusedPhotoCount = [...room.photos.values()].filter(
      (p) => room.players.has(p.ownerId) && !room.usedPhotoIds.has(p.id)
    ).length;

    return {
      code: room.code,
      phase: room.phase,
      hostId: room.hostId,
      serverNow: Date.now(),
      settings: { ...room.settings },
      totalPhotos: activePhotoCount,
      unusedPhotos: unusedPhotoCount,
      players: playersPublic,
      leaderboard,
      round: roundPublic,
      awards: room.phase === 'podium' ? this._computeAwards(room) : [],
      highlights: room.phase === 'podium' ? this._computeHighlightPhotos(room) : [],
      meta: { avatars: AVATARS, colors: COLORS, reactions: REACTIONS },
    };
  }

  attachSseClient(room, res, { playerId = null, isScreen = false }) {
    const client = { res, playerId, isScreen };
    room.sseClients.add(client);
    this._touch(room);

    if (playerId) {
      const p = room.players.get(playerId);
      if (p && !p.connected) {
        p.connected = true;
        this._ensureHost(room);
        this.broadcastState(room);
      }
    }

    // Send immediate initial snapshot to this client
    this._sendEvent(res, 'state', this.serializeRoomState(room, playerId));

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
      }
    }, 15000);
    heartbeat.unref?.();

    res.on('close', () => {
      clearInterval(heartbeat);
      room.sseClients.delete(client);
      if (playerId) {
        const stillConnected = [...room.sseClients].some((c) => c.playerId === playerId);
        if (!stillConnected) {
          const p = room.players.get(playerId);
          if (p) {
            p.connected = false;
            if (room.phase === 'guessing') {
              this._checkAllVoted(room);
            }
            // Give a grace period before transferring host (e.g., iOS Photos picker pauses SSE)
            if (room.hostId === playerId) {
              const graceMs = room.phase === 'lobby' ? 60000 : 8000;
              setTimeout(() => {
                const currentPlayer = room.players.get(playerId);
                if (currentPlayer && !currentPlayer.connected && room.hostId === playerId) {
                  this._ensureHost(room);
                  this.broadcastState(room);
                }
              }, graceMs).unref?.();
            }
            this.broadcastState(room);
          }
        }
      }
    });
  }

  _sendEvent(res, eventName, data) {
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {}
  }

  broadcastState(room) {
    for (const client of room.sseClients) {
      this._sendEvent(client.res, 'state', this.serializeRoomState(room, client.playerId));
    }
  }
}

export { AVATARS, COLORS, REACTIONS };
