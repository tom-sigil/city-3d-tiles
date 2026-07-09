// Network Rail feed proxy.
//
// Holds Network Rail credentials server-side, connects to Network Rail's STOMP
// broker over raw TCP (port 61618), subscribes to the TRAIN_MVT_ALL_TOC and
// TD_ALL_SIG_AREA topics.
//
// Env (read from proxy/.env or the environment):
//   NR_USER       Network Rail Open Data username
//   NR_PASS       Network Rail Open Data password
//   PROXY_PORT    Local websocket port (default 8081)

import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join } from 'node:path';
import { WriteStream, createWriteStream } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import net from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { Storage } from '@google-cloud/storage';

const __dirname = dirname(fileURLToPath(import.meta.url));

type FrameHeaders = Record<string, string>;

interface StompClientOptions {
  host: string;
  port: number;
  login: string;
  passcode: string;
  clientId?: string;
  onConnect?: (headers: FrameHeaders) => void;
  onMessage?: (destination: string | undefined, body: string, headers: FrameHeaders) => void;
  onError?: (error: Error) => void;
  onClose?: () => void;
}

interface MovementMessage {
  train_id?: string;
  loc_stanox?: string;
  next_report_stanox?: string;
  event_type?: string;
  actual_timestamp: number;
  planned_timestamp: number;
  train_terminated?: unknown;
}

interface TopicLogState {
  topic: string;
  createdAt: Date;
  filePath: string;
  stream: WriteStream;
  bytesWritten: number;
  queue: Promise<void>;
}

type JsonRecord = Record<string, unknown>;

// Load .env if present (no dependency on dotenv at runtime if absent).
try {
  const { config } = await import('dotenv');
  config({ path: join(__dirname, '.env') });
  config({ path: join(__dirname, '..', '.env') });
} catch {
  // dotenv optional; env may already be set.
}

const NR_USER = process.env.NR_USER ?? '';
const NR_PASS = process.env.NR_PASS ?? '';
const PROXY_PORT = Number(process.env.PROXY_PORT ?? 8081);

const STOMP_HOST = process.env.STOMP_HOST ?? 'datafeeds.networkrail.co.uk';
const STOMP_PORT = Number(process.env.STOMP_PORT ?? 61618);
const STOMP_CLIENT_ID = process.env.STOMP_CLIENT_ID ?? 'city-3d-tiles-push';
// Artemis uses bare destination names (no /topic/ prefix); the prefix is only
// sent on SUBSCRIBE for compatibility but the broker echoes the bare name back
// in MESSAGE headers. We subscribe with the bare name to match.
const TOPIC_MVT = 'TRAIN_MVT_ALL_TOC';
const TOPIC_TD = 'TD_ALL_SIG_AREA';
const TOPIC_MVT_SUBSCRIPTION_NAME = process.env.TOPIC_MVT_SUBSCRIPTION_NAME ?? `${STOMP_CLIENT_ID}-${TOPIC_MVT}`;
const TOPIC_TD_SUBSCRIPTION_NAME = process.env.TOPIC_TD_SUBSCRIPTION_NAME ?? `${STOMP_CLIENT_ID}-${TOPIC_TD}`;
const LOG_ROTATE_BYTES = 20 * 1024 * 1024;
const LOG_DIR = process.env.LOG_DIR ?? join(__dirname, 'logs');
const LOG_BUCKET = 'sigil-rail';
const storage = new Storage();
const bucket = storage.bucket(LOG_BUCKET);
console.log(bucket.getFiles());

const log = (...args: unknown[]) => console.log(new Date().toISOString(), '[proxy]', ...args);
const warn = (...args: unknown[]) => console.warn(new Date().toISOString(), '[proxy]', ...args);
const topicLogs = new Map<string, TopicLogState>();

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function fileNameForTopic(createdAt: Date): string {
  return `${createdAt.toISOString()}.ndjson`;
}

async function writeChunk(stream: WriteStream, chunk: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.write(chunk, (error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

async function closeStream(stream: WriteStream): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.end((error?: Error | null) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

async function openTopicLog(topic: string): Promise<TopicLogState> {
  const existing = topicLogs.get(topic);
  if (existing) return existing;

  const createdAt = new Date();
  const topicDir = join(LOG_DIR, topic);
  await mkdir(topicDir, { recursive: true });
  const filePath = join(topicDir, fileNameForTopic(createdAt));
  const state: TopicLogState = {
    topic,
    createdAt,
    filePath,
    stream: createWriteStream(filePath, { flags: 'a' }),
    bytesWritten: 0,
    queue: Promise.resolve(),
  };
  topicLogs.set(topic, state);
  return state;
}

async function uploadTopicLog(filePath: string, topic: string): Promise<void> {
  const destination = `${topic}/${basename(filePath)}`;
  await bucket.upload(filePath, { destination });
  await unlink(filePath);
  log(`uploaded ${destination} to gs://${LOG_BUCKET}`);
}

async function rotateTopicLog(topic: string): Promise<void> {
  const state = topicLogs.get(topic);
  if (!state) return;

  topicLogs.delete(topic);
  await closeStream(state.stream);
  await uploadTopicLog(state.filePath, topic);
}

async function writeTopicLog(topic: string, body: string, _headers: FrameHeaders): Promise<void> {
  const state = await openTopicLog(topic);
  const line = `${body}\n`;

  state.queue = state.queue.then(async () => {
    await writeChunk(state.stream, line);
    state.bytesWritten += Buffer.byteLength(line);
    if (state.bytesWritten >= LOG_ROTATE_BYTES) {
      await rotateTopicLog(topic);
    }
  });

  await state.queue;
}

async function flushTopicLogs(): Promise<void> {
  const topics = Array.from(topicLogs.keys());
  await Promise.all(topics.map((topic) => rotateTopicLog(topic)));
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null;
}

function getRecord(value: unknown): JsonRecord | undefined {
  return isRecord(value) ? value : undefined;
}

function getString(record: JsonRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' ? value : undefined;
}

function getNumber(record: JsonRecord | undefined, key: string): number {
  const value = record?.[key];
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    return Number(value);
  }
  return Number.NaN;
}

// ---- Minimal STOMP 1.2 client over raw TCP ---------------------------------
// STOMP frames are text: a command line, headers, a blank line, the body, then
// a NULL byte (\0). We accumulate bytes in a buffer and split on \0.
class StompClient {
  private readonly host: string;
  private readonly port: number;
  private readonly login: string;
  private readonly passcode: string;
  private readonly clientId?: string;
  private onConnect: (headers: FrameHeaders) => void;
  private onMessage: (destination: string | undefined, body: string, headers: FrameHeaders) => void;
  private onError: (error: Error) => void;
  onClose: () => void;
  private sock: net.Socket | null = null;
  private readonly subs = new Map<string, string>();
  private subId = 0;
  private buf = Buffer.alloc(0);
  private resolveConnect?: (client: StompClient) => void;
  private rejectConnect?: (error: Error) => void;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor({ host, port, login, passcode, clientId, onConnect, onMessage, onError, onClose }: StompClientOptions) {
    this.host = host;
    this.port = port;
    this.login = login;
    this.passcode = passcode;
    this.clientId = clientId;
    this.onConnect = onConnect ?? (() => undefined);
    this.onMessage = onMessage ?? (() => undefined);
    this.onError = onError ?? (() => undefined);
    this.onClose = onClose ?? (() => undefined);
  }

  connect(): Promise<StompClient> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      this.sock = sock;
      sock.setTimeout(15000);
      sock.on('connect', () => {
        const frame = [
          'CONNECT',
          'accept-version:1.2',
          `host:${this.host}`,
          `login:${this.login}`,
          `passcode:${this.passcode}`,
          ...(this.clientId ? [`client-id:${this.clientId}`] : []),
          'heart-beat:10000,10000',
          '',
          '\0',
        ].join('\n');
        sock.write(frame);
      });
      sock.on('data', (chunk: Buffer) => this.onData(chunk));
      sock.on('error', (error) => {
        this.stopHeartbeat();
        const stompError = toError(error);
        this.onError(stompError);
        reject(stompError);
      });
      sock.on('close', () => {
        this.stopHeartbeat();
        this.onClose();
      });
      sock.on('timeout', () => {
        warn('stomp socket timeout');
        sock.destroy();
      });
      this.resolveConnect = resolve;
      this.rejectConnect = reject;
    });
  }

  subscribe(
    dest: string,
    callback: (body: string, headers: FrameHeaders) => void,
    headers: FrameHeaders = {},
  ): () => void {
    if (!this.sock) {
      throw new Error('STOMP socket not connected');
    }

    const id = `sub-${this.subId++}`;
    this.subs.set(dest, id);

    const previousOnMessage = this.onMessage;
    this.onMessage = (destination, body, headers) => {
      if (destination === dest) {
        callback(body, headers);
        return;
      }
      previousOnMessage(destination, body, headers);
    };

    const frame = [
      'SUBSCRIBE',
      `id:${id}`,
      `destination:${dest}`,
      'ack:auto',
      ...Object.entries(headers).map(([key, value]) => `${key}:${value}`),
      '',
      '\0',
    ].join('\n');
    this.sock.write(frame);

    return () => {
      const unsubscribeFrame = ['UNSUBSCRIBE', `id:${id}`, '', '\0'].join('\n');
      try {
        this.sock?.write(unsubscribeFrame);
      } catch {
        // Best-effort unsubscribe during shutdown.
      }
      this.subs.delete(dest);
    };
  }

  close(): void {
    this.stopHeartbeat();
    try {
      this.sock?.write(['DISCONNECT', '', '\0'].join('\n'));
    } catch {
      // Best-effort disconnect during shutdown.
    }
    this.sock?.destroy();
  }

  private startHeartbeat(headers: FrameHeaders): void {
    this.stopHeartbeat();

    const [, serverIncoming = '0'] = (headers['heart-beat'] ?? '0,0').split(',');
    const clientOutgoing = 10000;
    const serverRequestedIncoming = Number(serverIncoming);
    if (!Number.isFinite(serverRequestedIncoming) || serverRequestedIncoming <= 0) {
      return;
    }

    const intervalMs = Math.max(clientOutgoing, serverRequestedIncoming);
    this.heartbeatTimer = setInterval(() => {
      try {
        this.sock?.write('\n');
      } catch (error) {
        this.stopHeartbeat();
        this.onError(toError(error));
      }
    }, intervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);

    let frameEndIndex: number;
    while ((frameEndIndex = this.buf.indexOf(0)) >= 0) {
      const frameBuffer = this.buf.subarray(0, frameEndIndex);
      this.buf = this.buf.subarray(frameEndIndex + 1);
      if (frameBuffer.length === 0) {
        continue;
      }
      this.handleFrame(frameBuffer.toString('utf8'));
    }
  }

  private handleFrame(rawText: string): void {
    let text = rawText;
    while (text.startsWith('\n') || text.startsWith('\r')) {
      text = text.slice(1);
    }
    if (text === '') {
      return;
    }

    const lines = text.split('\n');
    const command = lines.shift();
    if (process.env.STOMP_DEBUG) {
      log('frame:', command, text.slice(0, 300).replace(/\n/g, '\\n'));
    }

    const headers: FrameHeaders = {};
    let bodyStartIndex = 0;
    for (; bodyStartIndex < lines.length; bodyStartIndex += 1) {
      const line = lines[bodyStartIndex];
      if (line === '') {
        break;
      }

      const separatorIndex = line.indexOf(':');
      if (separatorIndex > 0) {
        headers[line.slice(0, separatorIndex)] = line.slice(separatorIndex + 1);
      }
    }

    const body = lines.slice(bodyStartIndex + 1).join('\n');

    if (command === 'CONNECTED') {
      log(`STOMP CONNECTED (server: ${headers.server ?? '?'})`);
      this.startHeartbeat(headers);
      this.onConnect(headers);
      this.resolveConnect?.(this);
      return;
    }

    if (command === 'ERROR') {
      this.stopHeartbeat();
      warn('STOMP ERROR:', headers.message, body.slice(0, 200));
      const stompError = new Error(headers.message ?? 'stomp error');
      this.onError(stompError);
      this.rejectConnect?.(stompError);
      return;
    }

    if (command === 'MESSAGE') {
      this.onMessage(headers.destination, body, headers);
    }
  }
}

function parseMvtBody(bodyString: string): MovementMessage[] {
  const parsed: unknown = JSON.parse(bodyString);
  const envelopes = Array.isArray(parsed)
    ? parsed.filter(isRecord)
    : getRecord(parsed)?.body && isRecord(parsed)
      ? [parsed]
      : [];
  const movements: MovementMessage[] = [];
  const counts: Record<string, number> = {};

  for (const envelope of envelopes) {
    const header = getRecord(envelope.header);
    const type = getString(header, 'msg_type');
    if (type) {
      counts[type] = (counts[type] ?? 0) + 1;
    }
    if (type !== '0003') {
      continue;
    }

    const body = getRecord(envelope.body);
    movements.push({
      train_id: getString(body, 'train_id'),
      loc_stanox: getString(body, 'loc_stanox'),
      next_report_stanox: getString(body, 'next_report_stanox'),
      event_type: getString(body, 'event_type'),
      actual_timestamp: getNumber(body, 'actual_timestamp'),
      planned_timestamp: getNumber(body, 'planned_timestamp'),
      train_terminated: body?.train_terminated,
    });
  }

  if (process.env.STOMP_DEBUG && Object.keys(counts).length > 0) {
    log('mvt msg_types:', JSON.stringify(counts), '-> 0003:', movements.length);
  }

  return movements;
}

// ---- STOMP connection loop --------------------------------------------------
let stompReady = false;

async function runStompLoop(onMvt: (message: MovementMessage) => void): Promise<void> {
  let first = true;

  while (true) {
    try {
      if (!NR_USER || !NR_PASS) {
        throw new Error('NR_USER / NR_PASS not set');
      }
      log(`connecting to STOMP ${STOMP_HOST}:${STOMP_PORT}`);

      const client = new StompClient({
        host: STOMP_HOST,
        port: STOMP_PORT,
        login: NR_USER,
        passcode: NR_PASS,
        clientId: STOMP_CLIENT_ID,
        onConnect: () => {
          stompReady = true;
        },
        onMessage: () => undefined,
        onError: (error) => warn('stomp error:', error.message),
        onClose: () => {
          stompReady = false;
          warn('stomp socket closed');
        },
      });

      await client.connect();
      client.subscribe(
        TOPIC_MVT,
        (body, headers) => {
          try {
            void writeTopicLog(TOPIC_MVT, body, headers).catch((error) => {
              warn('topic log write error:', TOPIC_MVT, toError(error).message);
            });

            for (const message of parseMvtBody(body)) {
              onMvt(message);
            }
          } catch (error) {
            warn('mvt parse error:', toError(error).message);
          }
        },
        { 'activemq.subscriptionName': TOPIC_MVT_SUBSCRIPTION_NAME },
      );
      client.subscribe(
        TOPIC_TD,
        (body, headers) => {
          void writeTopicLog(TOPIC_TD, body, headers).catch((error) => {
            warn('topic log write error:', TOPIC_TD, toError(error).message);
          });
        },
        { 'activemq.subscriptionName': TOPIC_TD_SUBSCRIPTION_NAME },
      );

      await new Promise<void>((resolve) => {
        const originalOnClose = client.onClose;
        client.onClose = () => {
          originalOnClose();
          resolve();
        };
      });

      stompReady = false;
      warn('STOMP disconnected; reconnecting in 5s');
    } catch (error) {
      stompReady = false;
      warn('STOMP error:', toError(error).message);
    }

    await delay(first ? 2000 : 5000);
    first = false;
  }
}

// ---- Local WebSocket server -----------------------------------------------
const wss = new WebSocketServer({ port: PROXY_PORT });
const browserClients = new Set<WebSocket>();

function send(ws: WebSocket, payload: object): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastMvt(message: MovementMessage): void {
  for (const ws of browserClients) {
    send(ws, { type: 'mvt', ...message });
  }
}

wss.on('connection', (ws) => {
  browserClients.add(ws);
  ws.on('close', () => {
    browserClients.delete(ws);
  });
  ws.on('message', () => {
    // browser -> proxy not used
  });
  send(ws, { type: 'status', stomp: stompReady ? 'online' : 'connecting' });
});

wss.on('listening', () => log(`ws proxy listening on :${PROXY_PORT}`));

setInterval(() => {
  for (const ws of browserClients) {
    send(ws, { type: 'status', stomp: stompReady ? 'online' : 'connecting' });
  }
}, 5000);

// ---- Boot ------------------------------------------------------------------
function boot(): void {
  if (!NR_USER || !NR_PASS) {
    warn('NR_USER / NR_PASS not set — STOMP will not connect. Set them in push/.env');
  }

  runStompLoop(broadcastMvt).catch((error) => {
    warn('stomp loop fatal:', toError(error).message);
  });
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void flushTopicLogs().finally(() => process.exit(0));
  });
}

boot();
