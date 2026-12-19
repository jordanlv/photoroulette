import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { GameManager, AVATARS, COLORS, REACTIONS } from './game.js';
import { generateQrSvg, generateQrTerminal } from './qr.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

export function getLanAddresses() {
  const ifaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('169.254.')) continue; // link-local
      // Prefer Wi-Fi / Ethernet private LAN interfaces (en0, en1, wlan0, eth0)
      let priority = 10;
      if (/^(en0|en1|wlan0|wlp|eth0)$/i.test(name)) priority = 1;
      else if (/^en\d+$/i.test(name)) priority = 2;
      else if (/^(utun|tun|tap|bridge|docker|veth)/i.test(name)) priority = 50;

      const isPrivate =
        info.address.startsWith('192.168.') ||
        info.address.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(info.address);
      if (!isPrivate) priority += 20;

      candidates.push({ name, address: info.address, priority });
    }
  }

  candidates.sort((a, b) => a.priority - b.priority);
  return candidates.map((c) => c.address);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  const raw = await readRawBody(req, maxBytes);
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw Object.assign(new Error('JSON invalide'), { status: 400 });
  }
}

function extractAuth(req, url) {
  const playerId = req.headers['x-player-id'] || url.searchParams.get('playerId') || '';
  const token = req.headers['x-player-token'] || url.searchParams.get('token') || '';
  const screenToken = req.headers['x-screen-token'] || url.searchParams.get('screenToken') || '';
  return {
    playerId: String(playerId),
    token: String(token),
    screenToken: String(screenToken),
  };
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  try {
    rel = decodeURIComponent(rel);
  } catch {
    sendJson(res, 400, { error: 'URL invalide' });
    return;
  }

  const normalized = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.join(PUBLIC_DIR, normalized);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { error: 'Accès refusé' });
    return;
  }

  fs.stat(fullPath, (err, stat) => {
    if (err || !stat.isFile()) {
      // SPA fallback for unknown non-api paths
      const fallback = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(fallback, (fbErr, data) => {
        if (fbErr) {
          sendJson(res, 404, { error: 'Not found' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(data);
      });
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
    });
    fs.createReadStream(fullPath).pipe(res);
  });
}

export function createAppServer({ game = new GameManager(), port = 3000 } = {}) {
  let boundPort = port;

  const getServerUrls = (reqHost) => {
    const ips = getLanAddresses();
    const lanUrls = ips.map((ip) => `http://${ip}:${boundPort}`);
    const rawHost = os.hostname();
    const shortHost = rawHost ? rawHost.replace(/\.local$/i, '').split('.')[0] : '';
    const mdnsUrl = shortHost ? `http://${shortHost}.local:${boundPort}` : null;

    // Prefer LAN IPv4 URL so QR codes work directly on phones even if opened via localhost on PC
    let primaryUrl = lanUrls[0] || `http://localhost:${boundPort}`;
    if (reqHost && !/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqHost)) {
      primaryUrl = `http://${reqHost}`;
    }
    return { primaryUrl, lanUrls, mdnsUrl };
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    try {
      // Static assets
      if (!pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { error: 'Méthode non autorisée' });
          return;
        }
        serveStatic(req, res, pathname);
        return;
      }

      // GET /api/info
      if (method === 'GET' && pathname === '/api/info') {
        const urls = getServerUrls(req.headers.host);
        sendJson(res, 200, {
          ...urls,
          port: boundPort,
          rooms: game.listPublicRooms(),
          avatars: AVATARS,
          colors: COLORS,
          reactions: REACTIONS,
        });
        return;
      }

      // GET /api/qr?text=...
      if (method === 'GET' && pathname === '/api/qr') {
        const text = (url.searchParams.get('text') || '').trim();
        if (!text || text.length > 200) {
          sendJson(res, 400, { error: 'Texte QR invalide' });
          return;
        }
        const svg = generateQrSvg(text, { quietZone: 3, dark: '#11111b', light: '#ffffff' });
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
        });
        res.end(svg);
        return;
      }

      // POST /api/rooms
      if (method === 'POST' && pathname === '/api/rooms') {
        const body = await readJsonBody(req);
        const { room, player, screenToken } = game.createRoom({
          hostName: body.name,
          avatar: body.avatar,
          color: body.color,
          asScreen: Boolean(body.asScreen),
        });
        sendJson(res, 201, {
          code: room.code,
          playerId: player?.id || null,
          token: player?.token || null,
          screenToken: screenToken || null,
          state: game.serializeRoomState(room, player?.id || null),
        });
        return;
      }

      // Room-scoped routes: /api/rooms/:code/...
      const roomMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4})(?:\/(.*))?$/);
      if (!roomMatch) {
        sendJson(res, 404, { error: 'Route introuvable' });
        return;
      }
      const code = roomMatch[1].toUpperCase();
      const subPath = roomMatch[2] || '';

      // POST /api/rooms/:code/join (doesn't require prior auth)
      if (method === 'POST' && subPath === 'join') {
        const body = await readJsonBody(req);
        const result = game.joinRoom(code, {
          name: body.name,
          avatar: body.avatar,
          color: body.color,
          playerId: body.playerId,
          token: body.token,
          asScreen: Boolean(body.asScreen),
        });
        if (result.error) {
          sendJson(res, result.status || 400, { error: result.error });
          return;
        }
        sendJson(res, 200, {
          code: result.room.code,
          playerId: result.player?.id || null,
          token: result.player?.token || null,
          screenToken: result.screenToken || null,
          reconnected: Boolean(result.reconnected),
          state: game.serializeRoomState(result.room, result.player?.id || null),
        });
        return;
      }

      const room = game.getRoom(code);
      if (!room) {
        sendJson(res, 404, { error: 'Partie introuvable ou expirée.' });
        return;
      }

      const authCreds = extractAuth(req, url);
      const auth = game.authenticate(room, authCreds);
      if (!auth) {
        sendJson(res, 401, { error: 'Session expirée, rejoins la partie.' });
        return;
      }

      // GET /api/rooms/:code/events (SSE)
      if (method === 'GET' && subPath === 'events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write('retry: 1500\n\n');
        game.attachSseClient(room, res, {
          playerId: auth.player?.id || null,
          isScreen: auth.isScreen,
        });
        return;
      }

      // GET /api/rooms/:code/state
      if (method === 'GET' && subPath === 'state') {
        sendJson(res, 200, game.serializeRoomState(room, auth.player?.id || null));
        return;
      }

      // GET /api/rooms/:code/my-photos
      if (method === 'GET' && subPath === 'my-photos') {
        if (!auth.player) {
          sendJson(res, 403, { error: 'Réservé aux joueurs.' });
          return;
        }
        sendJson(res, 200, { photos: game.getPlayerPhotos(room, auth.player) });
        return;
      }

      // POST /api/rooms/:code/photos (binary upload)
      if (method === 'POST' && subPath === 'photos') {
        if (!auth.player) {
          sendJson(res, 403, { error: 'Réservé aux joueurs.' });
          return;
        }
        const mime = (req.headers['content-type'] || 'image/jpeg').split(';')[0].trim().toLowerCase();
        const buf = await readRawBody(req, 12 * 1024 * 1024);
        const result = game.addPhoto(room, auth.player, buf, mime);
        if (result.error) {
          sendJson(res, result.status || 400, { error: result.error });
          return;
        }
        sendJson(res, 201, result);
        return;
      }

      // DELETE /api/rooms/:code/photos (clear all player photos)
      if (method === 'DELETE' && subPath === 'photos') {
        if (!auth.player) {
          sendJson(res, 403, { error: 'Réservé aux joueurs.' });
          return;
        }
        const result = game.clearPlayerPhotos(room, auth.player);
        if (result.error) {
          sendJson(res, result.status || 400, { error: result.error });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      // DELETE /api/rooms/:code/photos/:photoId
      const delPhotoMatch = subPath.match(/^photos\/([a-f0-9]+)$/);
      if (method === 'DELETE' && delPhotoMatch) {
        if (!auth.player) {
          sendJson(res, 403, { error: 'Réservé aux joueurs.' });
          return;
        }
        const result = game.deletePhoto(room, auth.player, delPhotoMatch[1]);
        if (result.error) {
          sendJson(res, result.status || 400, { error: result.error });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      // GET /api/rooms/:code/photo/:photoId (strict anti-cheat access control)
      const getPhotoMatch = subPath.match(/^photo\/([a-f0-9]+)$/);
      if (method === 'GET' && getPhotoMatch) {
        const photo = game.canAccessPhoto(room, getPhotoMatch[1], auth);
        if (!photo) {
          sendJson(res, 403, { error: 'Photo non accessible.' });
          return;
        }
        fs.stat(photo.filePath, (err, stat) => {
          if (err) {
            sendJson(res, 404, { error: 'Fichier photo introuvable.' });
            return;
          }
          res.writeHead(200, {
            'Content-Type': photo.mimeType,
            'Content-Length': stat.size,
            'Cache-Control': 'private, max-age=3600',
          });
          fs.createReadStream(photo.filePath).pipe(res);
        });
        return;
      }

      // POST /api/rooms/:code/profile
      if (method === 'POST' && subPath === 'profile') {
        if (!auth.player) {
          sendJson(res, 403, { error: 'Réservé aux joueurs.' });
          return;
        }
        const body = await readJsonBody(req);
        game.updateProfile(room, auth.player, body);
        sendJson(res, 200, { ok: true });
        return;
      }

      // POST /api/rooms/:code/ready
      if (method === 'POST' && subPath === 'ready') {
        if (!auth.player) {
          sendJson(res, 403, { error: 'Réservé aux joueurs.' });
          return;
        }
        const body = await readJsonBody(req);
        game.setReady(room, auth.player, body.ready);
        sendJson(res, 200, { ok: true });
        return;
      }

      // POST /api/rooms/:code/settings
      if (method === 'POST' && subPath === 'settings') {
        if (!auth.isHost) {
          sendJson(res, 403, { error: 'Seul l’hôte peut modifier les réglages.' });
          return;
        }
        const body = await readJsonBody(req);
        const result = game.updateSettings(room, body);
        if (result.error) {
          sendJson(res, 400, result);
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      // POST /api/rooms/:code/kick
      if (method === 'POST' && subPath === 'kick') {
        if (!auth.isHost) {
          sendJson(res, 403, { error: 'Seul l’hôte peut retirer un joueur.' });
          return;
        }
        const body = await readJsonBody(req);
        if (auth.player && body.targetPlayerId === auth.player.id) {
          sendJson(res, 400, { error: 'Tu ne peux pas te retirer toi-même.' });
          return;
        }
        const result = game.removePlayer(room, body.targetPlayerId);
        if (result.error) {
          sendJson(res, 404, result);
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      // POST /api/rooms/:code/start
      if (method === 'POST' && subPath === 'start') {
        if (!auth.isHost) {
          sendJson(res, 403, { error: 'Seul l’hôte peut lancer la partie.' });
          return;
        }
        const body = await readJsonBody(req);
        const result = game.startGame(room, { resetUsedPhotos: Boolean(body.resetUsedPhotos) });
        if (result.error) {
          sendJson(res, result.status || 400, result);
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      // POST /api/rooms/:code/vote
      if (method === 'POST' && subPath === 'vote') {
        if (!auth.player) {
          sendJson(res, 403, { error: 'Seuls les joueurs peuvent voter.' });
          return;
        }
        const body = await readJsonBody(req);
        const result = game.submitVote(room, auth.player, body.targetPlayerId);
        if (result.error) {
          sendJson(res, result.status || 400, result);
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      // POST /api/rooms/:code/next
      if (method === 'POST' && subPath === 'next') {
        if (!auth.isHost) {
          sendJson(res, 403, { error: 'Seul l’hôte peut passer à la manche suivante.' });
          return;
        }
        const result = game.nextRound(room);
        if (result.error) {
          sendJson(res, result.status || 400, result);
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      // POST /api/rooms/:code/react
      if (method === 'POST' && subPath === 'react') {
        const body = await readJsonBody(req);
        const sender = auth.player ? auth.player.name : 'Écran';
        const result = game.sendReaction(room, sender, body.emoji);
        if (result.error) {
          sendJson(res, result.status || 400, result);
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      // POST /api/rooms/:code/rematch
      if (method === 'POST' && subPath === 'rematch') {
        if (!auth.isHost) {
          sendJson(res, 403, { error: 'Seul l’hôte peut relancer.' });
          return;
        }
        const body = await readJsonBody(req);
        if (body.mode === 'play_again') {
          const result = game.startGame(room, { resetUsedPhotos: Boolean(body.resetUsedPhotos) });
          if (result.error) {
            sendJson(res, result.status || 400, result);
            return;
          }
          sendJson(res, 200, result);
          return;
        }
        sendJson(res, 200, game.returnToLobby(room));
        return;
      }

      // POST /api/rooms/:code/leave
      if (method === 'POST' && subPath === 'leave') {
        if (auth.player) {
          game.removePlayer(room, auth.player.id);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { error: 'Action inconnue' });
    } catch (err) {
      const status = err?.status || 500;
      if (status >= 500) {
        console.error('[PhotoRoulette Server Error]', err);
      }
      if (!res.headersSent) {
        sendJson(res, status, { error: err?.message || 'Erreur serveur' });
      }
    }
  });

  server.on('listening', () => {
    const addr = server.address();
    if (addr && typeof addr === 'object') {
      boundPort = addr.port;
    }
  });

  return { server, game, getServerUrls: () => getServerUrls() };
}

// Run standalone when executed directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const requestedPort = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const { server, game, getServerUrls } = createAppServer({ port: requestedPort });

  const shutdown = () => {
    console.log('\n🧹 Nettoyage des photos temporaires et arrêt du serveur...');
    game.destroy();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const startListening = (tryPort) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && !process.env.PORT && tryPort < 3010) {
        console.log(`⚠️  Port ${tryPort} occupé, essai sur le port ${tryPort + 1}...`);
        startListening(tryPort + 1);
      } else {
        console.error('Impossible de démarrer le serveur:', err.message);
        process.exit(1);
      }
    });

    server.listen(tryPort, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : tryPort;
      const { primaryUrl, lanUrls, mdnsUrl } = getServerUrls();

      console.log('');
      console.log('╔══════════════════════════════════════════════════════════╗');
      console.log('║               📸  PHOTO ROULETTE — LAN                  ║');
      console.log('╚══════════════════════════════════════════════════════════╝');
      console.log(`  🌐 Sur téléphone (même Wi-Fi) : ${primaryUrl}`);
      if (lanUrls.length > 1) {
        lanUrls.slice(1).forEach((u) => console.log(`  🌐 Autre IP locale            : ${u}`));
      }
      if (mdnsUrl) {
        console.log(`  🍏 Nom réseau local           : ${mdnsUrl}`);
      }
      console.log(`  💻 Sur cet ordinateur         : http://localhost:${actualPort}`);
      console.log('');
      console.log('  Scanne ce QR code avec un téléphone pour jouer :');
      console.log('');
      console.log(
        generateQrTerminal(primaryUrl)
          .split('\n')
          .map((line) => `    ${line}`)
          .join('\n')
      );
      console.log('');
      console.log('  Ctrl+C pour arrêter (les photos sont supprimées automatiquement).');
      console.log('');
    });
  };

  startListening(requestedPort);
}
