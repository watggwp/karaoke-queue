'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const YT_KEY = process.env.YOUTUBE_API_KEY || '';
const YT_BASE = process.env.YT_API_BASE || 'https://www.googleapis.com/youtube/v3';

const app = express();
app.set('trust proxy', true);
app.use(express.static(path.join(__dirname, 'public')));
app.get('/healthz', (_req, res) => res.type('text').send('ok'));

/* ------------------------------------------------------------------ */
/* ค้นหา YouTube (ทำฝั่งเซิร์ฟเวอร์ เพื่อไม่ให้ API key รั่วไปที่เบราว์เซอร์) */
/* ------------------------------------------------------------------ */

const decodeEntities = (s = '') =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)));

const searchCache = new Map(); // key -> { at, items }
const CACHE_MS = 60 * 60 * 1000; // เก็บผลค้นหา 1 ชั่วโมง ประหยัดโควตา
const hits = new Map(); // ip -> [timestamps]

function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60 * 1000);
  list.push(now);
  hits.set(ip, list);
  return list.length > 20; // 20 ครั้ง/นาที/IP
}

app.get('/api/search', async (req, res) => {
  const raw = String(req.query.q || '').trim().slice(0, 100);
  if (!raw) return res.json({ items: [] });
  if (!YT_KEY) {
    return res.status(500).json({ error: 'ยังไม่ได้ตั้งค่า YOUTUBE_API_KEY บนเซิร์ฟเวอร์' });
  }
  if (rateLimited(req.ip)) {
    return res.status(429).json({ error: 'ค้นหาถี่เกินไป รอสักครู่แล้วลองใหม่' });
  }

  // ถ้าผู้ใช้ไม่ได้พิมพ์คำว่า karaoke ให้เติมให้เอง
  const q = /karaoke|คาราโอเกะ/i.test(raw) ? raw : `${raw} karaoke`;
  const key = q.toLowerCase();

  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) {
    return res.json({ items: cached.items });
  }

  try {
    const url = new URL(`${YT_BASE}/search`);
    url.search = new URLSearchParams({
      part: 'snippet',
      type: 'video',
      videoEmbeddable: 'true', // กรองวิดีโอที่ห้ามฝังออกตั้งแต่ตอนค้นหา
      maxResults: '12',
      q,
      key: YT_KEY,
    }).toString();

    const r = await fetch(url);
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      const reason = body && body.error && body.error.errors && body.error.errors[0] && body.error.errors[0].reason;
      console.error('YouTube API error', r.status, reason || '');
      if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') {
        return res.status(429).json({ error: 'โควตาค้นหา YouTube วันนี้หมดแล้ว ลองใหม่พรุ่งนี้' });
      }
      return res.status(502).json({ error: 'ค้นหาไม่สำเร็จ ลองใหม่อีกครั้ง' });
    }

    const data = await r.json();
    const items = (data.items || [])
      .filter((i) => i.id && i.id.videoId && i.snippet)
      .map((i) => {
        const th = i.snippet.thumbnails || {};
        return {
          videoId: i.id.videoId,
          title: decodeEntities(i.snippet.title),
          channel: decodeEntities(i.snippet.channelTitle),
          thumb: (th.medium || th.default || {}).url || `https://i.ytimg.com/vi/${i.id.videoId}/mqdefault.jpg`,
        };
      });

    if (searchCache.size > 500) searchCache.clear();
    searchCache.set(key, { at: Date.now(), items });
    res.json({ items });
  } catch (err) {
    console.error('search failed:', err.message);
    res.status(502).json({ error: 'ติดต่อ YouTube ไม่ได้ ลองใหม่อีกครั้ง' });
  }
});

/* ------------------------------ QR code ------------------------------ */

app.get('/api/qr', async (req, res) => {
  const text = String(req.query.text || '');
  if (!/^https?:\/\//.test(text) || text.length > 300) return res.status(400).end();
  try {
    const png = await QRCode.toBuffer(text, { margin: 1, width: 360 });
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('png').send(png);
  } catch {
    res.status(500).end();
  }
});

/* ------------------------------------------------------------------ */
/* ห้องคาราโอเกะ + คิวเพลง (เก็บในหน่วยความจำ)                          */
/* ------------------------------------------------------------------ */

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024 });

const rooms = new Map(); // code -> room
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // ตัดตัวที่อ่านสับสนออก (0/O, 1/I)

function newCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function makeRoom(code) {
  const room = {
    code,
    current: null,
    queue: [],
    paused: false,
    volume: 80,
    muted: false,
    clients: new Set(),
    touched: Date.now(),
  };
  rooms.set(code, room);
  return room;
}

function snapshot(room) {
  return {
    t: 'state',
    room: room.code,
    current: room.current,
    queue: room.queue,
    paused: room.paused,
    volume: room.volume,
    muted: room.muted,
  };
}

function broadcast(room) {
  const msg = JSON.stringify(snapshot(room));
  for (const c of room.clients) if (c.readyState === 1) c.send(msg);
}

function broadcastCmd(room, cmd, extra = {}) {
  const msg = JSON.stringify({ t: 'cmd', cmd, ...extra });
  for (const c of room.clients) if (c.readyState === 1) c.send(msg);
}

function advance(room) {
  room.current = room.queue.shift() || null;
  room.paused = false;
  broadcast(room);
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function allow(ws) {
  const now = Date.now();
  if (now - ws.bucket.at > 10000) ws.bucket = { n: 0, at: now };
  return ++ws.bucket.n <= 80;
}

function join(ws, m) {
  let code = String(m.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  let room = code ? rooms.get(code) : null;

  if (!room) {
    if (m.role === 'tv') {
      // จอ TV สร้างห้องใหม่ได้ (รวมถึงสร้างรหัสเดิมคืนหลังเซิร์ฟเวอร์รีสตาร์ต)
      if (code.length !== 4) code = newCode();
      room = makeRoom(code);
    } else {
      return send(ws, { t: 'error', fatal: true, msg: 'ไม่พบห้องนี้ ตรวจรหัสบนจอ TV หรือสแกน QR ใหม่อีกครั้ง' });
    }
  }

  if (ws.room && ws.room !== room.code) {
    const old = rooms.get(ws.room);
    if (old) old.clients.delete(ws);
  }
  ws.room = room.code;
  room.clients.add(ws);
  room.touched = Date.now();
  send(ws, snapshot(room));
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.room = null;
  ws.bucket = { n: 0, at: Date.now() };
  ws.on('pong', () => (ws.isAlive = true));

  ws.on('message', (data) => {
    let m;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (!m || typeof m.t !== 'string' || m.t === 'ping') return;
    if (!allow(ws)) return;
    if (m.t === 'join') return join(ws, m);

    const room = ws.room && rooms.get(ws.room);
    if (!room) return;
    room.touched = Date.now();

    switch (m.t) {
      case 'add': {
        const v = m.video || {};
        if (typeof v.videoId !== 'string' || !/^[\w-]{11}$/.test(v.videoId)) return;
        if (room.queue.length >= 100) return send(ws, { t: 'toast', msg: 'คิวเต็มแล้ว (สูงสุด 100 เพลง)' });
        const dup =
          (room.current && room.current.videoId === v.videoId) || room.queue.some((s) => s.videoId === v.videoId);
        if (dup) return send(ws, { t: 'toast', msg: 'เพลงนี้อยู่ในคิวแล้ว' });

        const item = {
          id: crypto.randomUUID().slice(0, 8),
          videoId: v.videoId,
          title: String(v.title || 'ไม่ทราบชื่อเพลง').slice(0, 150),
          thumb: `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`,
          by: String(m.name || '').trim().slice(0, 20),
        };
        if (!room.current) {
          room.current = item;
          room.paused = false;
        } else room.queue.push(item);
        broadcast(room);
        break;
      }
      case 'remove': {
        const before = room.queue.length;
        room.queue = room.queue.filter((s) => s.id !== m.id);
        if (room.queue.length !== before) broadcast(room);
        break;
      }
      case 'clear':
        if (room.queue.length) {
          room.queue = [];
          broadcast(room);
        }
        break;
      case 'playnext': {
        const i = room.queue.findIndex((s) => s.id === m.id);
        if (i > 0) {
          const [item] = room.queue.splice(i, 1);
          room.queue.unshift(item);
          broadcast(room);
        }
        break;
      }
      case 'skip':
        if (room.current) advance(room);
        break;
      case 'pause':
        if (room.current && !room.paused) {
          room.paused = true;
          broadcast(room);
        }
        break;
      case 'play':
        if (room.current && room.paused) {
          room.paused = false;
          broadcast(room);
        }
        break;
      case 'togglePause':
        if (room.current) {
          room.paused = !room.paused;
          broadcast(room);
        }
        break;
      case 'volume': {
        const v = Number(m.value);
        if (!Number.isFinite(v)) break;
        const clamped = Math.max(0, Math.min(100, Math.round(v)));
        if (clamped !== room.volume || (clamped > 0 && room.muted)) {
          room.volume = clamped;
          if (clamped > 0 && room.muted) room.muted = false;
          broadcast(room);
        }
        break;
      }
      case 'mute':
        room.muted = typeof m.value === 'boolean' ? m.value : !room.muted;
        broadcast(room);
        break;
      case 'restart':
        if (room.current) {
          room.paused = false;
          broadcast(room);
          broadcastCmd(room, 'restart');
        }
        break;
      case 'seekBy': {
        if (!room.current) break;
        const delta = Number(m.delta);
        if (!Number.isFinite(delta) || Math.abs(delta) > 300) break;
        broadcastCmd(room, 'seekBy', { delta: Math.round(delta) });
        break;
      }
      case 'ended':
        // เล่นจบ/เล่นไม่ได้ — เลื่อนคิวเฉพาะถ้าเป็นเพลงที่กำลังเล่นอยู่จริง กันข้ามซ้ำซ้อน
        if (room.current && room.current.id === m.id) advance(room);
        break;
      default:
        break;
    }
  });

  ws.on('close', () => {
    const room = ws.room && rooms.get(ws.room);
    if (room) room.clients.delete(ws);
  });
});

// ส่ง ping ทุก 30 วินาที กันการเชื่อมต่อค้างและกันพร็อกซีตัดการเชื่อมต่อที่เงียบ
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30 * 1000);

// ลบห้องที่ไม่มีใครอยู่และไม่มีกิจกรรมเกิน 6 ชั่วโมง
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.clients.size === 0 && now - room.touched > 6 * 60 * 60 * 1000) rooms.delete(code);
  }
}, 10 * 60 * 1000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Karaoke server listening on :${PORT}`);
  if (!YT_KEY) console.warn('คำเตือน: ยังไม่ได้ตั้งค่า YOUTUBE_API_KEY — ค้นหาเพลงจะใช้ไม่ได้');
});
