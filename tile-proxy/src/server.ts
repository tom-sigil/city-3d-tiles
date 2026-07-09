import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.resolve(__dirname, '..', '.env'));
loadEnv(path.resolve(__dirname, '..', '..', '.env'));

const PORT = Number(process.env.TILE_PROXY_PORT ?? 8090);
const GOOGLE_API_KEY =
  process.env.GOOGLE_MAPS_API_KEY ??
  process.env.GOOGLE_API_KEY ??
  process.env.VITE_GOOGLE_API_KEY ??
  '';
const TILE_PREFIX = '/api/google-tiles';
const UPSTREAM_ORIGIN = 'https://tile.googleapis.com';
const UPSTREAM_BASE_PATH = '/v1/3dtiles';

let currentSession: string | null = null;
let currentSessionFetchedAt: number | null = null;
let rootRefreshPromise: Promise<string | null> | null = null;
let lastRootJsonText: string | null = null;

if (!GOOGLE_API_KEY) {
  throw new Error(
    'Missing Google Maps API key. Set GOOGLE_MAPS_API_KEY, GOOGLE_API_KEY, or VITE_GOOGLE_API_KEY.',
  );
}

const server = createServer((req, res) => {
  void handleRequest(req, res).catch((error) => {
    console.error('[tile-proxy] request failed', error);
    if (!res.headersSent) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      return;
    }
    res.destroy(error instanceof Error ? error : undefined);
  });
});

server.on('error', (error) => {
  if ('code' in error && error.code === 'EADDRINUSE') {
    console.error(
      `[tile-proxy] port ${PORT} is already in use. Stop the existing proxy before starting a new one.`,
    );
    process.exit(1);
  }

  console.error('[tile-proxy] fatal server error', error);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(new Date().toISOString(), `[tile-proxy] listening on http://127.0.0.1:${PORT}`);
});

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!req.url) {
    sendJson(res, 400, { error: 'Missing URL' });
    return;
  }

  if (req.method === 'OPTIONS') {
    setCorsHeaders(res);
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  const requestUrl = new URL(req.url, `http://${req.headers.host ?? '127.0.0.1'}`);
  if (!requestUrl.pathname.startsWith(TILE_PREFIX)) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  if (requestUrl.pathname === `${TILE_PREFIX}/_status`) {
    sendJson(res, 200, {
      hasSession: currentSession != null,
      sessionFetchedAt: currentSessionFetchedAt == null ? null : new Date(currentSessionFetchedAt).toISOString(),
      lastRootJsonBytes: lastRootJsonText == null ? 0 : Buffer.byteLength(lastRootJsonText),
    });
    return;
  }

  const upstreamPath = normalizeUpstreamPath(requestUrl.pathname.slice(TILE_PREFIX.length));
  const upstreamUrl = new URL(`${UPSTREAM_BASE_PATH}${upstreamPath}`, UPSTREAM_ORIGIN);
  const hadIncomingSession = requestUrl.searchParams.has('session');
  let injectedSession = false;

  for (const [key, value] of requestUrl.searchParams.entries()) {
    if (key === 'key') continue;
    upstreamUrl.searchParams.append(key, value);
  }
  upstreamUrl.searchParams.set('key', GOOGLE_API_KEY);
  if (upstreamPath !== '/root.json' && !upstreamUrl.searchParams.has('session') && currentSession) {
    upstreamUrl.searchParams.set('session', currentSession);
    injectedSession = true;
  }

  console.info(
    new Date().toISOString(),
    '[tile-proxy] cache miss -> google',
    upstreamUrl.pathname,
    `incomingSession=${hadIncomingSession}`,
    `injectedSession=${injectedSession}`,
  );

  let upstreamResponse = await fetchUpstream(req, upstreamUrl);
  if (upstreamResponse.status >= 400 && upstreamResponse.status <= 499 && upstreamPath !== '/root.json') {
    const refreshedSession = await refreshGoogleTilesSession(req);
    if (refreshedSession) {
      upstreamUrl.searchParams.set('session', refreshedSession);
      upstreamResponse = await fetchUpstream(req, upstreamUrl);
      console.info(
        new Date().toISOString(),
        '[tile-proxy] retried after session refresh',
        upstreamUrl.pathname,
        `status=${upstreamResponse.status}`,
      );
    }
  }

  setCorsHeaders(res);
  res.statusCode = upstreamResponse.status;
  copyResponseHeaders(upstreamResponse, res);

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const contentType = upstreamResponse.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const body = await upstreamResponse.text();
    if (upstreamPath === '/root.json') {
      setCurrentSession(extractSessionFromJsonText(body));
      lastRootJsonText = body;
    }
    res.end(rewriteTileJson(body, requestUrl));
    return;
  }

  if (!upstreamResponse.body) {
    res.end();
    return;
  }

  const reader = upstreamResponse.body.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) res.write(Buffer.from(value));
  }
  res.end();
}

function normalizeUpstreamPath(pathname: string): string {
  if (!pathname || pathname === '/') return '/root.json';
  if (pathname.startsWith(UPSTREAM_BASE_PATH)) return pathname.slice(UPSTREAM_BASE_PATH.length) || '/root.json';
  return pathname.startsWith('/') ? pathname : `/${pathname}`;
}

function fetchUpstream(req: IncomingMessage, upstreamUrl: URL): Promise<Response> {
  return fetch(upstreamUrl, {
    method: req.method,
    headers: buildUpstreamHeaders(req),
  });
}

function buildUpstreamHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  const forwardable = ['accept', 'accept-encoding', 'accept-language', 'user-agent', 'range'];
  for (const header of forwardable) {
    const value = req.headers[header];
    if (typeof value === 'string') headers.set(header, value);
  }
  return headers;
}

function copyResponseHeaders(response: Response, res: ServerResponse): void {
  for (const [key, value] of response.headers.entries()) {
    if (key === 'content-length' || key === 'content-encoding') continue;
    if (key === 'access-control-allow-origin') continue;
    res.setHeader(key, value);
  }
}

function rewriteTileJson(body: string, requestUrl: URL): string {
  const proxyBase = `${requestUrl.origin}${TILE_PREFIX}`;
  try {
    const parsed = JSON.parse(body) as unknown;
    rewriteJsonUris(parsed, proxyBase);
    return JSON.stringify(parsed);
  } catch {
    return body
      .replaceAll(`${UPSTREAM_ORIGIN}${UPSTREAM_BASE_PATH}`, proxyBase)
      .replaceAll(`${UPSTREAM_BASE_PATH}/`, `${TILE_PREFIX}/`)
      .replace(/(["'])https:\/\/tile\.googleapis\.com\/v1\/3dtiles\/([^"']+)\1/g, (_m, quote, rel) => {
        return `${quote}${proxyBase}/${rel}${quote}`;
      });
  }
}

function rewriteJsonUris(value: unknown, proxyBase: string): void {
  if (Array.isArray(value)) {
    for (const entry of value) rewriteJsonUris(entry, proxyBase);
    return;
  }

  if (!isRecord(value)) return;

  for (const [key, entry] of Object.entries(value)) {
    if (key === 'uri' && typeof entry === 'string') {
      value[key] = rewriteTileUri(entry, proxyBase);
      continue;
    }
    rewriteJsonUris(entry, proxyBase);
  }
}

function rewriteTileUri(uri: string, proxyBase: string): string {
  try {
    const parsed = new URL(uri, UPSTREAM_ORIGIN);
    if (parsed.origin !== UPSTREAM_ORIGIN || !parsed.pathname.startsWith(UPSTREAM_BASE_PATH)) {
      return uri;
    }
    return `${proxyBase}${parsed.pathname.slice(UPSTREAM_BASE_PATH.length)}${parsed.search}`;
  } catch {
    return uri;
  }
}

function extractSessionFromJsonText(body: string): string | null {
  try {
    return extractSessionFromJson(JSON.parse(body) as unknown);
  } catch {
    return null;
  }
}

function extractSessionFromJson(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const session = extractSessionFromJson(entry);
      if (session) return session;
    }
    return null;
  }

  if (!isRecord(value)) return null;

  for (const [key, entry] of Object.entries(value)) {
    if (key === 'uri' && typeof entry === 'string') {
      const session = extractSessionFromUri(entry);
      if (session) return session;
    }
    const session = extractSessionFromJson(entry);
    if (session) return session;
  }

  return null;
}

function extractSessionFromUri(uri: string): string | null {
  try {
    return new URL(uri, UPSTREAM_ORIGIN).searchParams.get('session');
  } catch {
    return null;
  }
}

function setCurrentSession(session: string | null): void {
  if (!session || session === currentSession) return;
  currentSession = session;
  currentSessionFetchedAt = Date.now();
  console.info(new Date().toISOString(), '[tile-proxy] refreshed google tile session');
}

function refreshGoogleTilesSession(req: IncomingMessage): Promise<string | null> {
  if (!rootRefreshPromise) {
    rootRefreshPromise = doRefreshGoogleTilesSession(req).finally(() => {
      rootRefreshPromise = null;
    });
  }
  return rootRefreshPromise;
}

async function doRefreshGoogleTilesSession(req: IncomingMessage): Promise<string | null> {
  const upstreamUrl = new URL(`${UPSTREAM_BASE_PATH}/root.json`, UPSTREAM_ORIGIN);
  upstreamUrl.searchParams.set('key', GOOGLE_API_KEY);
  const response = await fetch(upstreamUrl, {
    method: 'GET',
    headers: buildUpstreamHeaders(req),
  });

  if (!response.ok) {
    console.warn(new Date().toISOString(), '[tile-proxy] session refresh failed', `status=${response.status}`);
    return currentSession;
  }

  const body = await response.text();
  lastRootJsonText = body;
  const session = extractSessionFromJsonText(body);
  setCurrentSession(session);
  return currentSession;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Range');
}

function sendJson(res: ServerResponse, statusCode: number, value: unknown): void {
  setCorsHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(value));
}

function loadEnv(filePath: string): void {
  if (!existsSync(filePath)) return;
  const source = readFileSync(filePath, 'utf8');
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (process.env[key] != null) continue;
    let value = line.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}
