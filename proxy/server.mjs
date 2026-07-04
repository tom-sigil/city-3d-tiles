// Network Rail MOVEMENT feed proxy.
//
// Holds Network Rail credentials server-side, connects to Network Rail's STOMP
// broker over raw TCP (port 61618 — Network Rail no longer offers STOMP-over-
// WebSocket on port 443), subscribes to the TRAIN_MVT_ALL_TOC topic, builds a
// STANOX -> {lat, lon} reference map, and re-broadcasts filtered movement events
// to browser clients over a local WebSocket.
//
// Env (read from proxy/.env or the environment):
//   NR_USER       Network Rail Open Data username
//   NR_PASS       Network Rail Open Data password
//   PROXY_PORT    Local websocket port (default 8081)
//   REF_FILE      Optional path to a prebuilt STANOX -> {lat, lon} JSON map. If
//                 set, the proxy serves this directly and skips the live REF
//                 subscriptions. Useful because the live reference feeds do not
//                 always expose coordinates directly.

import { setTimeout as delay } from 'node:timers/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import net from 'node:net';
import { WebSocketServer } from 'ws';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load .env if present (no dependency on dotenv at runtime if absent).
try {
  const { config } = await import('dotenv');
  config({ path: join(__dirname, '.env') });
} catch {
  // dotenv optional; env may already be set.
}

const NR_USER = process.env.NR_USER ?? '';
const NR_PASS = process.env.NR_PASS ?? '';
const PROXY_PORT = Number(process.env.PROXY_PORT ?? 8081);
const REF_FILE = process.env.REF_FILE ?? '';
const REF_CACHE = join(__dirname, 'ref-cache.json');
const REF_BURST_MS = Number(process.env.REF_BURST_MS ?? 60000); // collect REF msgs for this long on cold start
// Live REF topics (REF_CORPUS_ALL / REF_TIPLOC_ALL) are not present on the
// current Artemis broker and an ERROR frame closes the session. Live REF feeds
// also don't carry coordinates directly, so coords must come from REF_FILE.
// Set NR_REF_SUBSCRIBE=1 to attempt live REF subscriptions anyway.
const NR_REF_SUBSCRIBE = process.env.NR_REF_SUBSCRIBE === '1';

const STOMP_HOST = process.env.STOMP_HOST ?? 'datafeeds.networkrail.co.uk';
const STOMP_PORT = Number(process.env.STOMP_PORT ?? 61618);
// Artemis uses bare destination names (no /topic/ prefix); the prefix is only
// sent on SUBSCRIBE for compatibility but the broker echoes the bare name back
// in MESSAGE headers. We subscribe with the bare name to match.
const TOPIC_MVT = 'TRAIN_MVT_ALL_TOC';
const TOPIC_CORPUS = 'REF_CORPUS_ALL';
const TOPIC_TIPLOC = 'REF_TIPLOC_ALL';

const log = (...a) => console.log(new Date().toISOString(), '[proxy]', ...a);
const warn = (...a) => console.warn(new Date().toISOString(), '[proxy]', ...a);

// ---- Minimal STOMP 1.2 client over raw TCP ---------------------------------
// STOMP frames are text: a command line, headers, a blank line, the body, then
// a NULL byte (\0). We accumulate bytes in a buffer and split on \0.
class StompClient {
  constructor({ host, port, login, passcode, onConnect, onMessage, onError, onClose }) {
    this.host = host;
    this.port = port;
    this.login = login;
    this.passcode = passcode;
    this.onConnect = onConnect ?? (() => {});
    this.onMessage = onMessage ?? (() => {}); // (dest, bodyString, headers)
    this.onError = onError ?? (() => {});
    this.onClose = onClose ?? (() => {});
    this.sock = null;
    this.subs = new Map(); // dest -> subscription id
    this.subId = 0;
    this._buf = Buffer.alloc(0);
    this._connected = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      this.sock = sock;
      sock.setTimeout(15000);
      sock.on('connect', () => {
        const frame = [
          'CONNECT',
          'accept-version:1.2',
          'host:' + this.host,
          'login:' + this.login,
          'passcode:' + this.passcode,
          'heart-beat:10000,10000',
          '',
          '\0',
        ].join('\n');
        sock.write(frame);
      });
      sock.on('data', (d) => this._onData(d));
      sock.on('error', (e) => { this.onError(e); reject(e); });
      sock.on('close', () => { this._connected = false; this.onClose(); });
      sock.on('timeout', () => { warn('stomp socket timeout'); sock.destroy(); });
      this._resolveConnect = resolve;
      this._rejectConnect = reject;
    });
  }

  _onData(d) {
    this._buf = Buffer.concat([this._buf, d]);
    // Split frames on NULL byte (\0).
    let idx;
    while ((idx = this._buf.indexOf(0)) >= 0) {
      const frameBuf = this._buf.subarray(0, idx);
      this._buf = this._buf.subarray(idx + 1);
      if (frameBuf.length === 0) continue; // heartbeat (empty frame)
      this._handleFrame(frameBuf.toString('utf8'));
    }
  }

  _handleFrame(text) {
    // Artemis emits \0\n between frames, so a leading newline may be present.
    while (text.startsWith('\n') || text.startsWith('\r')) text = text.slice(1);
    if (text === '') return; // heartbeat
    const lines = text.split('\n');
    const command = lines.shift();
    if (process.env.STOMP_DEBUG) log('frame:', command, text.slice(0, 300).replace(/\n/g, '\\n'));
    const headers = {};
    let i = 0;
    for (; i < lines.length; i++) {
      const line = lines[i];
      if (line === '') break;
      const sep = line.indexOf(':');
      if (sep > 0) headers[line.slice(0, sep)] = line.slice(sep + 1);
    }
    // Body = everything after the blank header line, joined with \n.
    const body = lines.slice(i + 1).join('\n');

    if (command === 'CONNECTED') {
      this._connected = true;
      log(`STOMP CONNECTED (server: ${headers.server ?? '?'})`);
      this.onConnect(headers);
      this._resolveConnect?.(this);
      return;
    }
    if (command === 'ERROR') {
      warn('STOMP ERROR:', headers.message, body.slice(0, 200));
      this.onError(new Error(headers.message || 'stomp error'));
      return;
    }
    if (command === 'MESSAGE') {
      const dest = headers.destination;
      this.onMessage(dest, body, headers);
      return;
    }
    if (command === 'RECEIPT') {
      return;
    }
  }

  subscribe(dest, cb) {
    const id = 'sub-' + this.subId++;
    this.subs.set(dest, id);
    // Wrap onMessage so this subscription's callback fires for matching dest.
    const prev = this.onMessage;
    this.onMessage = (d, body, headers) => {
      if (d === dest) cb(body, headers);
      else prev(d, body, headers);
    };
    const frame = [
      'SUBSCRIBE',
      'id:' + id,
      'destination:' + dest,
      'ack:auto',
      '',
      '\0',
    ].join('\n');
    this.sock.write(frame);
    return () => {
      const unframe = [
        'UNSUBSCRIBE',
        'id:' + id,
        '',
        '\0',
      ].join('\n');
      try { this.sock.write(unframe); } catch {}
      this.subs.delete(dest);
    };
  }

  close() {
    this._connected = false;
    try {
      this.sock?.write(['DISCONNECT', '', '\0'].join('\n'));
    } catch {}
    this.sock?.destroy();
  }
}

// ---- Reference data ---------------------------------------------------------
const ref = new Map();

function loadRefFromFile(path) {
  if (!path || !existsSync(path)) return false;
  try {
    const json = JSON.parse(readFileSync(path, 'utf8'));
    for (const [k, v] of Object.entries(json)) {
      if (v && typeof v.lat === 'number' && typeof v.lon === 'number') {
        ref.set(k, { lat: v.lat, lon: v.lon });
      }
    }
    log(`loaded ${ref.size} ref entries from ${path}`);
    return true;
  } catch (e) {
    warn(`failed to parse ref file ${path}:`, e.message);
    return false;
  }
}

function saveRefCache() {
  try {
    const obj = {};
    for (const [k, v] of ref) obj[k] = v;
    writeFileSync(REF_CACHE, JSON.stringify(obj));
    log(`wrote ref-cache.json (${ref.size} entries)`);
  } catch (e) {
    warn('failed to write ref cache:', e.message);
  }
}

// CORPUS messages carry STANOX -> TIPLOC (no coords). TIPLOC messages carry
// TIPLOC + geographic coords. We join them to build STANOX -> {lat, lon}.
const stanoxToTiploc = new Map();

function ingestCorpus(payload) {
  const arr = Array.isArray(payload) ? payload : payload.CORPUS_DATA ?? payload.CORPUS ?? [];
  for (const e of arr) {
    const stanox = e.STANOX;
    const tiploc = e.TIPLOC;
    if (stanox && tiploc) stanoxToTiploc.set(stanox, tiploc);
  }
}

function ingestTiploc(payload) {
  const arr = Array.isArray(payload) ? payload : payload.TIPLOC_DATA ?? payload.TIPLOC ?? [];
  let added = 0;
  for (const e of arr) {
    const tiploc = e.TIPLOC;
    const lat = Number(e.LATITUDE ?? e.lat);
    const lon = Number(e.LONGITUDE ?? e.lon);
    if (!tiploc || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    for (const [stanox, tpl] of stanoxToTiploc) {
      if (tpl === tiploc) {
        ref.set(stanox, { lat, lon });
        added++;
      }
    }
  }
  if (added) log(`tiploc ingest: +${added} (ref total ${ref.size})`);
}

function parseMvtBody(bodyStr) {
  const body = JSON.parse(bodyStr);
  // Feed envelopes are either an array of {header, body} objects or a single
  // {header, body} wrapper. The movement fields live under `body`; `msg_type`
  // lives under `header`.
  const arr = Array.isArray(body) ? body : body.body ? [body] : [];
  const out = [];
  let counts = {};
  for (const e of arr) {
    const type = e?.header?.msg_type;
    counts[type] = (counts[type] ?? 0) + 1;
    if (type !== '0003') continue; // only movements
    const b = e.body ?? {};
    out.push({
      train_id: b.train_id,
      loc_stanox: b.loc_stanox,
      next_report_stanox: b.next_report_stanox,
      event_type: b.event_type,
      actual_timestamp: Number(b.actual_timestamp),
      planned_timestamp: Number(b.planned_timestamp),
      train_terminated: b.train_terminated,
    });
  }
  if (process.env.STOMP_DEBUG && Object.keys(counts).length) log('mvt msg_types:', JSON.stringify(counts), '-> 0003:', out.length);
  return out;
}

// ---- STOMP connection loop --------------------------------------------------
let stompClient = null;
let stompReady = false;

async function runStompLoop(onMvt) {
  let first = true;
  while (true) {
    try {
      if (!NR_USER || !NR_PASS) throw new Error('NR_USER / NR_PASS not set');
      const needRef = ref.size === 0;
      log(`connecting to STOMP ${STOMP_HOST}:${STOMP_PORT} (needRef=${needRef})...`);

      const client = new StompClient({
        host: STOMP_HOST,
        port: STOMP_PORT,
        login: NR_USER,
        passcode: NR_PASS,
        onConnect: () => { stompReady = true; },
        onMessage: () => {},
        onError: (e) => warn('stomp error:', e.message),
        onClose: () => { stompReady = false; warn('stomp socket closed'); },
      });
      await client.connect();
      stompClient = client;

      // MVT subscription
      client.subscribe(TOPIC_MVT, (body) => {
        try {
          for (const m of parseMvtBody(body)) onMvt(m);
        } catch (err) {
          warn('mvt parse error:', err.message);
        }
      });

      // REF subscriptions on cold start (for coords).
      let unsubCorpus = null, unsubTiploc = null;
      if (needRef && !REF_FILE && NR_REF_SUBSCRIBE) {
        unsubCorpus = client.subscribe(TOPIC_CORPUS, (body) => {
          try { ingestCorpus(JSON.parse(body)); } catch {}
        });
        unsubTiploc = client.subscribe(TOPIC_TIPLOC, (body) => {
          try { ingestTiploc(JSON.parse(body)); } catch {}
        });
        setTimeout(() => {
          saveRefCache();
          unsubCorpus?.();
          unsubTiploc?.();
          log('ref burst complete');
          broadcastRefToClients();
        }, REF_BURST_MS);
      }

      // Wait for close.
      await new Promise((resolve) => {
        const orig = client.onClose;
        client.onClose = () => { orig(); resolve(); };
      });
      stompReady = false;
      warn('STOMP disconnected; reconnecting in 5s');
    } catch (e) {
      stompReady = false;
      warn('STOMP error:', e.message);
    }
    await delay(first ? 2000 : 5000);
    first = false;
  }
}

// ---- Local WebSocket server -----------------------------------------------
const wss = new WebSocketServer({ port: PROXY_PORT });
const browserClients = new Set();

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function broadcastMvt(msg) {
  for (const ws of browserClients) send(ws, { type: 'mvt', ...msg });
}

function broadcastRefToClients() {
  if (ref.size === 0) return;
  const obj = {};
  for (const [k, v] of ref) obj[k] = v;
  for (const ws of browserClients) send(ws, { type: 'ref', data: obj });
}

wss.on('connection', (ws) => {
  browserClients.add(ws);
  ws.on('close', () => browserClients.delete(ws));
  ws.on('message', () => {
    /* browser -> proxy not used */
  });
  send(ws, { type: 'status', stomp: stompReady ? 'online' : 'connecting', refSize: ref.size });
  if (ref.size) broadcastRefToClients();
});

wss.on('listening', () => log(`ws proxy listening on :${PROXY_PORT}`));

setInterval(() => {
  for (const ws of browserClients) {
    send(ws, { type: 'status', stomp: stompReady ? 'online' : 'connecting', refSize: ref.size });
  }
}, 5000);

// ---- Boot ------------------------------------------------------------------
function boot() {
  if (REF_FILE && loadRefFromFile(REF_FILE)) {
    // ref loaded from file; no need for REF subs
  } else if (existsSync(REF_CACHE)) {
    loadRefFromFile(REF_CACHE);
  }
  if (!NR_USER || !NR_PASS) {
    warn('NR_USER / NR_PASS not set — STOMP will not connect. Set them in proxy/.env');
  }
  runStompLoop(broadcastMvt).catch((e) => warn('stomp loop fatal:', e.message));
}

boot();
