import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.resolve(__dirname, '..', '.env'));
loadEnv(path.resolve(__dirname, '..', '..', '.env'));

const PORT = Number(process.env.TILE_PROXY_PORT ?? 8090);
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://city_tiles:city_tiles@localhost:5432/city_tiles';
const GOOGLE_API_KEY =
  process.env.GOOGLE_MAPS_API_KEY ??
  process.env.GOOGLE_API_KEY ??
  process.env.VITE_GOOGLE_API_KEY ??
  '';
const TILE_PREFIX = '/api/google-tiles';
const LOCAL_GLB_PREFIX = `${TILE_PREFIX}/_local-glb`;
const UPSTREAM_ORIGIN = 'https://tile.googleapis.com';
const UPSTREAM_BASE_PATH = '/v1/3dtiles';
const LOCAL_GLB_DIR = path.resolve(__dirname, '..', '..', process.env.TILE_PROXY_GLB_DIR ?? 'tools/tile-proxy-glbs');
const WGS84_A = 6378137.0;
const WGS84_F = 1 / 298.257223563;
const WGS84_B = WGS84_A * (1 - WGS84_F);
const WGS84_E2 = 1 - (WGS84_B * WGS84_B) / (WGS84_A * WGS84_A);

const { Pool } = pg;
const pool = new Pool({ connectionString: DATABASE_URL });
const pendingTileMetadata = new Map<string, PendingTileMetadata>();

let currentSession: string | null = null;
let currentSessionFetchedAt: number | null = null;
let rootRefreshPromise: Promise<string | null> | null = null;
let lastRootJsonText: string | null = null;

await mkdir(path.join(LOCAL_GLB_DIR, 'auto'), { recursive: true });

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

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void pool.end().finally(() => process.exit(0));
  });
}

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
    const substitutionAssetCount = await getSubstitutionAssetCount();
    sendJson(res, 200, {
      hasSession: currentSession != null,
      sessionFetchedAt: currentSessionFetchedAt == null ? null : new Date(currentSessionFetchedAt).toISOString(),
      lastRootJsonBytes: lastRootJsonText == null ? 0 : Buffer.byteLength(lastRootJsonText),
      substitutionAssets: substitutionAssetCount,
    });
    return;
  }

  if (requestUrl.pathname.startsWith(`${LOCAL_GLB_PREFIX}/`)) {
    await serveLocalGlb(req, res, decodeURIComponent(requestUrl.pathname.slice(LOCAL_GLB_PREFIX.length + 1)));
    return;
  }

  const upstreamPath = normalizeUpstreamPath(requestUrl.pathname.slice(TILE_PREFIX.length));
  const cacheOnly = requestUrl.searchParams.get('cacheOnly') === '1';
  const cacheHold = requestUrl.searchParams.get('cacheHold') === '1';
  if (upstreamPath.endsWith('.glb')) {
    const sourceKey = getSourceKey(upstreamPath, requestUrl.searchParams);
    const cachedAsset = await findSubstitutionBySourceKey(sourceKey);
    if (cachedAsset) {
      console.info(new Date().toISOString(), '[tile-proxy] cache hit -> local glb', sourceKey);
      await serveSubstitutionAsset(req, res, cachedAsset);
      return;
    }

    if (cacheHold) {
      console.info(new Date().toISOString(), '[tile-proxy] cache miss -> hold', sourceKey);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');
      setCorsHeaders(res);
      return;
    }

    if (cacheOnly) {
      console.info(new Date().toISOString(), '[tile-proxy] cache miss -> 404', sourceKey);
      sendJson(res, 404, { error: 'Cached GLB asset not found', sourceKey });
      return;
    }
  }

  const upstreamUrl = new URL(`${UPSTREAM_BASE_PATH}${upstreamPath}`, UPSTREAM_ORIGIN);

  for (const [key, value] of requestUrl.searchParams.entries()) {
    if (key === 'key' || key === 'cacheOnly' || key === 'cacheHold') continue;
    upstreamUrl.searchParams.append(key, value);
  }
  upstreamUrl.searchParams.set('key', GOOGLE_API_KEY);
  if (upstreamPath !== '/root.json' && !upstreamUrl.searchParams.has('session') && currentSession) {
    upstreamUrl.searchParams.set('session', currentSession);
  }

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
  const body = Buffer.from(await upstreamResponse.arrayBuffer());
  if (contentType.includes('application/json')) {
    const bodyText = body.toString('utf8');
    if (upstreamPath === '/root.json') {
      setCurrentSession(extractSessionFromJsonText(bodyText));
      lastRootJsonText = bodyText;
    }
    res.end(await rewriteTileJson(bodyText, requestUrl));
    return;
  }

  if (upstreamResponse.ok && isGlbResponse(upstreamPath, contentType)) {
    await writeFetchedGlbToSubstitutionCache(upstreamPath, requestUrl.searchParams, body, contentType);
  }
  res.end(body);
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

async function rewriteTileJson(body: string, requestUrl: URL): Promise<string> {
  const proxyBase = `${requestUrl.origin}${TILE_PREFIX}`;
  const cacheOnly = requestUrl.searchParams.get('cacheOnly') === '1';
  try {
    const parsed = JSON.parse(body) as unknown;
    await rewriteTilesetJson(parsed, proxyBase, cacheOnly);
    return JSON.stringify(parsed);
  } catch {
    return body
      .replaceAll(`${UPSTREAM_ORIGIN}${UPSTREAM_BASE_PATH}`, proxyBase)
      .replaceAll(`${UPSTREAM_BASE_PATH}/`, `${TILE_PREFIX}/`)
      .replace(/(["'])https:\/\/tile\.googleapis\.com\/v1\/3dtiles\/([^"']+)\1/g, (_m, quote, rel) => {
        return `${quote}${appendCacheOnlyParam(`${proxyBase}/${rel}`, cacheOnly)}${quote}`;
      });
  }
}

async function rewriteTilesetJson(value: unknown, proxyBase: string, cacheOnly: boolean): Promise<void> {
  if (!isRecord(value)) {
    return;
  }

  const root = isRecord(value.root) ? value.root : null;
  if (root) {
    await rewriteTileNode(root, proxyBase, cacheOnly);
    return;
  }

  await rewriteJsonUris(value, proxyBase, cacheOnly);
}

async function rewriteTileNode(tile: Record<string, unknown>, proxyBase: string, cacheOnly: boolean): Promise<void> {
  const substitution = await findSubstitutionForTile(tile);
  if (substitution && isRecord(tile.content) && typeof tile.content.uri === 'string') {
    tile.content.uri = `${proxyBase}/_local-glb/${encodeURIComponent(substitution.id)}`;
    tile.content.boundingVolume = tile.content.boundingVolume ?? tile.boundingVolume;
    console.info(new Date().toISOString(), '[tile-proxy] substituted tile content', substitution.id);
  } else {
    registerTileMetadataForFutureGlbCaching(tile);
    await rewriteTileContentUris(tile, proxyBase, cacheOnly);
  }

  const children = tile.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      if (isRecord(child)) await rewriteTileNode(child, proxyBase, cacheOnly);
    }
  }
}

async function rewriteTileContentUris(tile: Record<string, unknown>, proxyBase: string, cacheOnly: boolean): Promise<void> {
  const content = tile.content;
  if (isRecord(content) && typeof content.uri === 'string') {
    content.uri = rewriteTileUri(content.uri, proxyBase, cacheOnly);
  }

  const contents = tile.contents;
  if (Array.isArray(contents)) {
    for (const entry of contents) {
      if (isRecord(entry) && typeof entry.uri === 'string') {
        entry.uri = rewriteTileUri(entry.uri, proxyBase, cacheOnly);
      }
    }
  }
}

async function rewriteJsonUris(value: unknown, proxyBase: string, cacheOnly: boolean): Promise<void> {
  if (Array.isArray(value)) {
    for (const entry of value) await rewriteJsonUris(entry, proxyBase, cacheOnly);
    return;
  }

  if (!isRecord(value)) return;

  for (const [key, entry] of Object.entries(value)) {
    if (key === 'uri' && typeof entry === 'string') {
      value[key] = rewriteTileUri(entry, proxyBase, cacheOnly);
      continue;
    }
    await rewriteJsonUris(entry, proxyBase, cacheOnly);
  }
}

function rewriteTileUri(uri: string, proxyBase: string, cacheOnly: boolean): string {
  try {
    const parsed = new URL(uri, `${UPSTREAM_ORIGIN}${UPSTREAM_BASE_PATH}/`);
    if (parsed.origin !== UPSTREAM_ORIGIN || !parsed.pathname.startsWith(UPSTREAM_BASE_PATH)) {
      return uri;
    }
    return appendCacheOnlyParam(`${proxyBase}${parsed.pathname.slice(UPSTREAM_BASE_PATH.length)}${parsed.search}`, cacheOnly);
  } catch {
    return uri;
  }
}

function appendCacheOnlyParam(uri: string, cacheOnly: boolean): string {
  if (!cacheOnly) return uri;

  const separator = uri.includes('?') ? '&' : '?';
  return `${uri}${separator}cacheOnly=1`;
}

function registerTileMetadataForFutureGlbCaching(tile: Record<string, unknown>): void {
  const geometricError = typeof tile.geometricError === 'number' ? tile.geometricError : null;
  const bbox = boundingVolumeToEcefBbox(tile.boundingVolume);
  if (!bbox || geometricError == null || !Number.isFinite(geometricError)) return;

  const content = tile.content;
  if (isRecord(content) && typeof content.uri === 'string') {
    registerContentUri(content.uri, bbox, geometricError);
  }

  const contents = tile.contents;
  if (Array.isArray(contents)) {
    for (const entry of contents) {
      if (isRecord(entry) && typeof entry.uri === 'string') {
        registerContentUri(entry.uri, bbox, geometricError);
      }
    }
  }
}

function registerContentUri(uri: string, bbox: EcefBbox, geometricError: number): void {
  if (!isGlbUri(uri)) return;

  const sourceKey = getSourceKeyFromUri(uri);
  if (!sourceKey) return;
  pendingTileMetadata.set(sourceKey, { bbox, geometricError });
}

function isGlbUri(uri: string): boolean {
  try {
    const parsed = new URL(uri, `${UPSTREAM_ORIGIN}${UPSTREAM_BASE_PATH}/`);
    return parsed.pathname.toLowerCase().endsWith('.glb');
  } catch {
    return false;
  }
}

function getSourceKeyFromUri(uri: string): string | null {
  try {
    const parsed = new URL(uri, `${UPSTREAM_ORIGIN}${UPSTREAM_BASE_PATH}/`);
    if (parsed.origin !== UPSTREAM_ORIGIN || !parsed.pathname.startsWith(UPSTREAM_BASE_PATH)) return null;
    return getSourceKey(parsed.pathname.slice(UPSTREAM_BASE_PATH.length) || '/root.json', parsed.searchParams);
  } catch {
    return null;
  }
}

function getSourceKey(upstreamPath: string, searchParams: URLSearchParams): string {
  const normalized = new URLSearchParams();
  for (const [key, value] of Array.from(searchParams.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    if (key === 'key' || key === 'session') continue;
    normalized.append(key, value);
  }
  const query = normalized.toString();
  return query ? `${upstreamPath}?${query}` : upstreamPath;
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

async function findSubstitutionForTile(tile: Record<string, unknown>): Promise<SubstitutionAsset | null> {
  if (!hasSingleGlbContent(tile)) return null;

  const geometricError = typeof tile.geometricError === 'number' ? tile.geometricError : Number.POSITIVE_INFINITY;
  const bbox = boundingVolumeToEcefBbox(tile.boundingVolume);
  if (!bbox || !Number.isFinite(geometricError)) return null;

  const result = await pool.query<SubstitutionAsset>(
    `
      select id, file_path as "filePath", content_type as "contentType", geometric_error as "geometricError"
      from tile_proxy_glb_assets
      where enabled = true
        and geometric_error <= $1
        and min_x <= $2 and max_x >= $3
        and min_y <= $4 and max_y >= $5
        and min_z <= $6 and max_z >= $7
      order by geometric_error desc, updated_at desc
      limit 1
    `,
    [geometricError, bbox.minX, bbox.maxX, bbox.minY, bbox.maxY, bbox.minZ, bbox.maxZ],
  );

  return result.rows[0] ?? null;
}

function hasSingleGlbContent(tile: Record<string, unknown>): boolean {
  const content = tile.content;
  return isRecord(content) && typeof content.uri === 'string' && isGlbUri(content.uri);
}

async function findSubstitutionBySourceKey(sourceKey: string): Promise<SubstitutionAsset | null> {
  const result = await pool.query<SubstitutionAsset>(
    `
      select id, file_path as "filePath", content_type as "contentType", geometric_error as "geometricError"
      from tile_proxy_glb_assets
      where enabled = true and source_key = $1
      order by updated_at desc
      limit 1
    `,
    [sourceKey],
  );

  return result.rows[0] ?? null;
}

function isGlbResponse(upstreamPath: string, contentType: string): boolean {
  return upstreamPath.endsWith('.glb') || contentType.includes('model/gltf-binary');
}

async function writeFetchedGlbToSubstitutionCache(
  upstreamPath: string,
  searchParams: URLSearchParams,
  body: Buffer,
  contentType: string,
): Promise<void> {
  const sourceKey = getSourceKey(upstreamPath, searchParams);
  const metadata = pendingTileMetadata.get(sourceKey);
  if (!metadata) return;

  const id = createHash('sha256').update(sourceKey).digest('hex');
  const filePath = path.join('auto', `${id}.glb`);
  await writeFile(path.join(LOCAL_GLB_DIR, filePath), body);
  pendingTileMetadata.delete(sourceKey);

  await pool.query(
    `
      insert into tile_proxy_glb_assets (
        id,
        source_key,
        file_path,
        geometric_error,
        min_x,
        min_y,
        min_z,
        max_x,
        max_y,
        max_z,
        content_type,
        enabled,
        metadata,
        created_at,
        updated_at
      ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true, $12::jsonb, now(), now())
      on conflict (id) do update set
        source_key = excluded.source_key,
        file_path = excluded.file_path,
        geometric_error = excluded.geometric_error,
        min_x = excluded.min_x,
        min_y = excluded.min_y,
        min_z = excluded.min_z,
        max_x = excluded.max_x,
        max_y = excluded.max_y,
        max_z = excluded.max_z,
        content_type = excluded.content_type,
        enabled = true,
        metadata = excluded.metadata,
        updated_at = now()
    `,
    [
      id,
      sourceKey,
      filePath,
      metadata.geometricError,
      metadata.bbox.minX,
      metadata.bbox.minY,
      metadata.bbox.minZ,
      metadata.bbox.maxX,
      metadata.bbox.maxY,
      metadata.bbox.maxZ,
      contentType || 'model/gltf-binary',
      JSON.stringify({ source: 'google-tile-proxy', sourceKey, bodyBytes: body.byteLength }),
    ],
  );

  // console.info(new Date().toISOString(), '[tile-proxy] cached glb asset', id, sourceKey);
}

function boundingVolumeToEcefBbox(value: unknown): EcefBbox | null {
  if (!isRecord(value)) return null;

  if (isNumberArray(value.box, 12)) return boxBoundingVolumeToBbox(value.box);
  if (isNumberArray(value.sphere, 4)) return sphereBoundingVolumeToBbox(value.sphere);
  if (isNumberArray(value.region, 6)) return regionBoundingVolumeToBbox(value.region);

  return null;
}

function boxBoundingVolumeToBbox(box: number[]): EcefBbox {
  const center = [box[0], box[1], box[2]] as Vector3Tuple;
  const xHalf = [box[3], box[4], box[5]] as Vector3Tuple;
  const yHalf = [box[6], box[7], box[8]] as Vector3Tuple;
  const zHalf = [box[9], box[10], box[11]] as Vector3Tuple;
  const bbox = emptyBbox();

  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        expandBbox(bbox, [
          center[0] + sx * xHalf[0] + sy * yHalf[0] + sz * zHalf[0],
          center[1] + sx * xHalf[1] + sy * yHalf[1] + sz * zHalf[1],
          center[2] + sx * xHalf[2] + sy * yHalf[2] + sz * zHalf[2],
        ]);
      }
    }
  }

  return bbox;
}

function sphereBoundingVolumeToBbox(sphere: number[]): EcefBbox {
  const [x, y, z, radius] = sphere;
  return {
    minX: x - radius,
    minY: y - radius,
    minZ: z - radius,
    maxX: x + radius,
    maxY: y + radius,
    maxZ: z + radius,
  };
}

function regionBoundingVolumeToBbox(region: number[]): EcefBbox {
  const [west, south, east, north, minHeight, maxHeight] = region;
  const bbox = emptyBbox();

  for (const lon of [west, east]) {
    for (const lat of [south, north]) {
      for (const height of [minHeight, maxHeight]) {
        expandBbox(bbox, latLonRadiansToEcef(lat, lon, height));
      }
    }
  }

  return bbox;
}

function latLonRadiansToEcef(lat: number, lon: number, height: number): Vector3Tuple {
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);
  const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  return [
    (n + height) * cosLat * cosLon,
    (n + height) * cosLat * sinLon,
    (WGS84_B * WGS84_B / WGS84_A / WGS84_A) * n * sinLat + height * sinLat,
  ];
}

async function serveLocalGlb(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const result = await pool.query<SubstitutionAsset>(
    `
      select id, file_path as "filePath", content_type as "contentType", geometric_error as "geometricError"
      from tile_proxy_glb_assets
      where enabled = true and id = $1
    `,
    [id],
  );

  const asset = result.rows[0];
  if (!asset) {
    sendJson(res, 404, { error: 'Local GLB asset not found' });
    return;
  }

  await serveSubstitutionAsset(req, res, asset);
}

async function serveSubstitutionAsset(
  req: IncomingMessage,
  res: ServerResponse,
  asset: SubstitutionAsset,
): Promise<void> {
  const filePath = path.resolve(LOCAL_GLB_DIR, asset.filePath);
  if (!filePath.startsWith(`${LOCAL_GLB_DIR}${path.sep}`)) {
    sendJson(res, 400, { error: 'Invalid local GLB path' });
    return;
  }

  const body = await readFile(filePath);
  setCorsHeaders(res);
  res.statusCode = 200;
  res.setHeader('Content-Type', asset.contentType);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('Accept-Ranges', 'bytes');

  const range = parseRangeHeader(req.headers.range, body.byteLength);
  if (range === 'invalid') {
    res.statusCode = 416;
    res.setHeader('Content-Range', `bytes */${body.byteLength}`);
    res.end();
    return;
  }

  if (range) {
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${body.byteLength}`);
    res.setHeader('Content-Length', range.end - range.start + 1);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(body.subarray(range.start, range.end + 1));
    return;
  }

  res.setHeader('Content-Length', body.byteLength);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

function parseRangeHeader(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'invalid' | null {
  if (!header) return null;

  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (!match) return 'invalid';

  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return 'invalid';

  let start: number;
  let end: number;

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return 'invalid';
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return 'invalid';
  }

  if (start < 0 || end < start || start >= size) return 'invalid';
  return { start, end: Math.min(end, size - 1) };
}

async function getSubstitutionAssetCount(): Promise<number> {
  const result = await pool.query<{ count: string }>(
    `select count(*)::text as count from tile_proxy_glb_assets where enabled = true`,
  );
  return Number(result.rows[0]?.count ?? 0);
}

function emptyBbox(): EcefBbox {
  return {
    minX: Number.POSITIVE_INFINITY,
    minY: Number.POSITIVE_INFINITY,
    minZ: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY,
    maxY: Number.NEGATIVE_INFINITY,
    maxZ: Number.NEGATIVE_INFINITY,
  };
}

function expandBbox(bbox: EcefBbox, point: Vector3Tuple): void {
  bbox.minX = Math.min(bbox.minX, point[0]);
  bbox.minY = Math.min(bbox.minY, point[1]);
  bbox.minZ = Math.min(bbox.minZ, point[2]);
  bbox.maxX = Math.max(bbox.maxX, point[0]);
  bbox.maxY = Math.max(bbox.maxY, point[1]);
  bbox.maxZ = Math.max(bbox.maxZ, point[2]);
}

function isNumberArray(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every((entry) => Number.isFinite(entry));
}

interface EcefBbox {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

type Vector3Tuple = [number, number, number];

interface SubstitutionAsset {
  id: string;
  filePath: string;
  contentType: string;
  geometricError: number;
}

interface PendingTileMetadata {
  bbox: EcefBbox;
  geometricError: number;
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
