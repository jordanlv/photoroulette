import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { GameManager } from '../src/game.js';
import { generateQrMatrix, generateQrSvg, generateQrTerminal } from '../src/qr.js';

// Independent ISO/IEC 18004 QR decoder (extracts format bits, unmasks, checks RS syndromes, decodes UTF-8)
function decodeQrMatrixForTest(qr) {
  const { version, size, modules } = qr;

  // Read BOTH format info copies
  const tlCols = [0, 1, 2, 3, 4, 5, 7, 8];
  const tlRows = [7, 5, 4, 3, 2, 1, 0];
  let fmt1 = 0;
  for (const c of tlCols) fmt1 = (fmt1 << 1) | modules[8][c];
  for (const r of tlRows) fmt1 = (fmt1 << 1) | modules[r][8];

  let fmt2 = 0;
  for (let i = 0; i < 7; i++) fmt2 = (fmt2 << 1) | modules[size - 1 - i][8];
  for (let i = 0; i < 8; i++) fmt2 = (fmt2 << 1) | modules[8][size - 8 + i];

  assert.equal(fmt1, fmt2, 'Both QR format info copies must match identically');
  const unmaskedFmt = fmt1 ^ 0x5412;
  const ecBits = (unmaskedFmt >>> 13) & 0b11;
  const mask = (unmaskedFmt >>> 10) & 0b111;
  assert.equal(ecBits, 0b00, 'EC level should be M (00)');

  // Verify BCH(15, 5) remainder == 0
  let bchCheck = unmaskedFmt;
  for (let bit = 14; bit >= 10; bit--) {
    if ((bchCheck >>> bit) & 1) {
      bchCheck ^= 0x537 << (bit - 10);
    }
  }
  assert.equal(bchCheck, 0, 'Format BCH syndrome must be 0');

  // Verify dark module
  assert.equal(modules[size - 8][8], 1, 'Fixed dark module must be set');

  // Rebuild function mask independently
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
  const mark = (r, c) => {
    if (r >= 0 && r < size && c >= 0 && c < size) isFunc[r][c] = 1;
  };
  for (const [tr, tc] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) mark(tr + dr, tc + dc);
    }
  }
  for (let i = 0; i < size; i++) {
    mark(6, i);
    mark(i, 6);
    if (i <= 8 || i >= size - 8) {
      mark(8, i);
      mark(i, 8);
    }
  }
  const alignTable = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };
  for (const cr of alignTable[version]) {
    for (const cc of alignTable[version]) {
      if ((cr === 6 && cc === 6) || (cr === 6 && cc === size - 7) || (cr === size - 7 && cc === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) mark(cr + dr, cc + dc);
      }
    }
  }
  if (version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        mark(i, size - 11 + j);
        mark(size - 11 + j, i);
      }
    }
  }

  const maskFn = (r, c) => {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  };

  // Extract raw bits in zigzag order
  const bits = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          bits.push(modules[r][c] ^ (maskFn(r, c) ? 1 : 0));
        }
      }
    }
    upward = !upward;
  }

  const codewords = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    codewords.push(b);
  }

  // De-interleave & check Reed-Solomon syndromes in GF(256)
  const specs = {
    1: [10, [[1, 16]]],
    2: [16, [[1, 28]]],
    3: [26, [[1, 44]]],
    4: [18, [[2, 32]]],
    5: [24, [[2, 43]]],
    6: [16, [[4, 27]]],
    7: [18, [[4, 31]]],
    8: [22, [[2, 38], [2, 39]]],
    9: [22, [[3, 36], [2, 37]]],
    10: [26, [[4, 43], [1, 44]]],
  };
  const [ecPerBlock, groups] = specs[version];
  const blockLengths = [];
  for (const [cnt, dcw] of groups) {
    for (let i = 0; i < cnt; i++) blockLengths.push(dcw);
  }
  const dataBlocks = blockLengths.map(() => []);
  const ecBlocks = blockLengths.map(() => []);
  let cursor = 0;
  const maxD = Math.max(...blockLengths);
  for (let i = 0; i < maxD; i++) {
    for (let b = 0; b < blockLengths.length; b++) {
      if (i < blockLengths[b]) dataBlocks[b].push(codewords[cursor++]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (let b = 0; b < blockLengths.length; b++) {
      ecBlocks[b].push(codewords[cursor++]);
    }
  }

  // Verify RS syndromes at alpha^0 .. alpha^(ecPerBlock-1)
  const exp = new Uint8Array(512);
  const log = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    exp[i] = x;
    log[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) exp[i] = exp[i - 255];
  const mul = (a, b) => (a && b ? exp[log[a] + log[b]] : 0);

  for (let b = 0; b < dataBlocks.length; b++) {
    const full = [...dataBlocks[b], ...ecBlocks[b]];
    for (let root = 0; root < ecPerBlock; root++) {
      let evalVal = 0;
      const alpha = exp[root];
      for (const coeff of full) {
        evalVal = mul(evalVal, alpha) ^ coeff;
      }
      assert.equal(evalVal, 0, `RS syndrome failed on block ${b} root ${root}`);
    }
  }

  // Decode Byte-mode payload
  const dataBits = [];
  for (const block of dataBlocks) {
    for (const cw of block) {
      for (let i = 7; i >= 0; i--) dataBits.push((cw >>> i) & 1);
    }
  }
  let pos = 0;
  const readBits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | dataBits[pos++];
    return v;
  };
  assert.equal(readBits(4), 0b0100, 'Mode indicator should be Byte (0100)');
  const len = readBits(version <= 9 ? 8 : 16);
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i++) out[i] = readBits(8);
  return out.toString('utf8');
}

test('QR generator produces valid ISO 18004 matrices, SVG, and terminal art across versions', () => {
  const samples = [
    'http://10.0.0.1:3000', // V2
    'http://192.168.1.87:3000/?room=K7M4', // V3
    'http://192.168.1.87:3000/?room=ABCD&welcome=photoroulette-lan-party', // V5
    'http://macbook-pro.local:3000/?room=ZX9Q&long=' + 'a'.repeat(100), // V8 (with version info)
  ];
  for (const url of samples) {
    const qr = generateQrMatrix(url);
    const decoded = decodeQrMatrixForTest(qr);
    assert.equal(decoded, url);
  }
  const svg = generateQrSvg(samples[1]);
  assert.ok(svg.startsWith('<svg') && svg.includes('<path'));
  const term = generateQrTerminal(samples[0]);
  assert.ok(term.split('\n').length > 10);
});

test('Full Photo Roulette lifecycle: lobby, multi-photo selection, anti-cheat, fair sampling, scoring, podium, cleanup', async () => {
  const game = new GameManager({ suspenseMs: 30, allVotedDelayMs: 25 });
  const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(128, 0x42)]);

  try {
    // 1. Create room + join players
    const created = game.createRoom({ hostName: 'Lucas', avatar: '🦊', color: '#ff4d6d' });
    const room = created.room;
    const lucas = created.player;
    assert.equal(room.code.length, 4);

    const marieJoin = game.joinRoom(room.code, { name: 'Marie', avatar: '🐼', color: '#06d6a0' });
    const marie = marieJoin.player;
    assert.equal(room.players.size, 2);

    // Reconnect test
    const recon = game.joinRoom(room.code, { playerId: marie.id, token: marie.token });
    assert.equal(recon.reconnected, true);
    assert.equal(recon.player.id, marie.id);

    // 2. Upload many photos for Lucas (12) and fewer for Marie (2)
    const lucasPhotos = [];
    for (let i = 0; i < 12; i++) {
      const res = game.addPhoto(room, lucas, fakeJpeg, 'image/jpeg');
      assert.ok(res.photo.id);
      lucasPhotos.push(res.photo.id);
    }
    const mariePhotos = [];
    for (let i = 0; i < 2; i++) {
      const res = game.addPhoto(room, marie, fakeJpeg, 'image/jpeg');
      assert.ok(res.photo.id);
      mariePhotos.push(res.photo.id);
    }

    // Delete 1 photo of Lucas
    const delRes = game.deletePhoto(room, lucas, lucasPhotos.pop());
    assert.equal(delRes.ok, true);
    assert.equal(game.getPlayerPhotos(room, lucas).length, 11);

    // 3. Anti-cheat: Marie cannot view Lucas's photo in lobby, Lucas can view his own
    const authLucas = game.authenticate(room, { playerId: lucas.id, token: lucas.token });
    const authMarie = game.authenticate(room, { playerId: marie.id, token: marie.token });
    assert.ok(game.canAccessPhoto(room, lucasPhotos[0], authLucas));
    assert.equal(game.canAccessPhoto(room, lucasPhotos[0], authMarie), null);

    // 4. Configure 4 rounds in fair mode and start
    game.updateSettings(room, { rounds: 5, roundDurationSec: 10, selectionMode: 'fair', autoAdvance: false });
    const startRes = game.startGame(room);
    assert.equal(startRes.ok, true);
    assert.equal(room.phase, 'suspense');

    // During suspense, photoId and owner must NOT be leaked in serialized state
    const suspenseState = game.serializeRoomState(room, marie.id);
    assert.equal(suspenseState.round.photoId, null);
    assert.equal(suspenseState.round.owner, undefined);

    // Play 4 rounds and verify fair alternating distribution (Marie's 2 photos MUST appear within first 4 rounds!)
    const featuredOwners = [];
    for (let r = 0; r < 5; r++) {
      // Wait for suspense -> guessing
      await new Promise((resolve) => setTimeout(resolve, 55));
      assert.equal(room.phase, 'guessing');

      const guessState = game.serializeRoomState(room, marie.id);
      assert.ok(guessState.round.photoId);
      assert.equal(guessState.round.owner, undefined, 'owner must NEVER be leaked during guessing');

      // Both players can now access the active round photo
      assert.ok(game.canAccessPhoto(room, guessState.round.photoId, authMarie));
      assert.ok(game.canAccessPhoto(room, guessState.round.photoId, authLucas));

      // Lucas votes right every time; Marie votes for Lucas every time
      const trueOwnerId = room.round.ownerId;
      featuredOwners.push(trueOwnerId);
      assert.equal(game.submitVote(room, lucas, trueOwnerId).ok, true);
      assert.equal(game.submitVote(room, marie, lucas.id).ok, true);

      // Wait for all-voted short beat -> reveal
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(room.phase, 'reveal');

      const revealState = game.serializeRoomState(room, lucas.id);
      assert.equal(revealState.round.owner.id, trueOwnerId);
      assert.equal(revealState.round.myResult.correct, true);
      assert.ok(revealState.round.myResult.pointsGained >= 500);

      // Reaction during reveal
      assert.equal(game.sendReaction(room, 'Lucas', '😂').ok, true);

      // Advance
      assert.equal(game.nextRound(room).ok, true);
    }

    // Should now be on podium
    assert.equal(room.phase, 'podium');
    const podiumState = game.serializeRoomState(room, lucas.id);
    assert.equal(podiumState.leaderboard[0].id, lucas.id);
    assert.ok(podiumState.leaderboard[0].score > podiumState.leaderboard[1].score);
    assert.ok(podiumState.awards.length > 0);
    assert.ok(podiumState.highlights.length > 0);

    // Fairness check: Marie had 2 photos vs Lucas's 11 — both of Marie's photos MUST have been featured in 5 rounds!
    const marieAppearances = featuredOwners.filter((id) => id === marie.id).length;
    assert.equal(marieAppearances, 2, 'Fair mode must feature both of Marie’s photos');

    // Return to lobby preserves players & photos
    game.returnToLobby(room);
    assert.equal(room.phase, 'lobby');
    assert.equal(room.photos.size, 13);

    // Cleanup check
    const dir = game.storageDir;
    assert.ok(fs.existsSync(dir));
    game.destroy();
    assert.equal(fs.existsSync(dir), false, 'Temp photo storage must be cleaned up on destroy');
  } finally {
    game.destroy();
  }
});
