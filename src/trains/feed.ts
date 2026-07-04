import { ReferenceMap } from './reference';

export interface MovementMsg {
  train_id: string;
  loc_stanox: string;
  next_report_stanox?: string;
  event_type: string;
  actual_timestamp: number; // ms since epoch
  planned_timestamp?: number;
  train_terminated?: string;
}

export type FeedStatus = 'connecting' | 'online' | 'error' | 'closed';

export interface FeedClientOptions {
  url?: string;
  reference: ReferenceMap;
  onMovement: (msg: MovementMsg) => void;
  onStatus?: (status: FeedStatus, extra?: { refSize?: number }) => void;
}

/**
 * Connects to the local proxy WebSocket, resolves the reference map from the
 * `ref` frame, and forwards `mvt` frames to `onMovement`. Reconnects with
 * exponential backoff.
 */
export class FeedClient {
  private opts: FeedClientOptions;
  private ws: WebSocket | null = null;
  private backoff = 1000;
  private stopped = false;

  constructor(opts: FeedClientOptions) {
    this.opts = opts;
  }

  start(): void {
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.ws?.close();
  }

  private connect() {
    const url =
      this.opts.url ?? import.meta.env.VITE_PROXY_WS_URL ?? 'ws://localhost:8081';
    this.opts.onStatus?.('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      this.opts.onStatus?.('error');
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.backoff = 1000;
    };

    ws.onmessage = (ev) => {
      let payload: { type: string; data?: unknown; [k: string]: unknown };
      try {
        payload = JSON.parse(ev.data as string);
      } catch {
        return;
      }
      switch (payload.type) {
        case 'ref':
          this.opts.reference.load(payload.data as Record<string, unknown> as Record<
            string,
            { lat: number; lon: number }
          >);
          this.opts.onStatus?.('online', { refSize: this.opts.reference.size });
          break;
        case 'mvt':
          this.opts.onMovement({
            train_id: payload.train_id as string,
            loc_stanox: payload.loc_stanox as string,
            next_report_stanox: payload.next_report_stanox as string | undefined,
            event_type: payload.event_type as string,
            actual_timestamp: payload.actual_timestamp as number,
            planned_timestamp: payload.planned_timestamp as number | undefined,
            train_terminated: payload.train_terminated as string | undefined,
          });
          break;
        case 'status':
          this.opts.onStatus?.(
            payload.stomp === 'online' ? 'online' : 'connecting',
            { refSize: payload.refSize as number | undefined },
          );
          break;
      }
    };

    ws.onerror = () => {
      this.opts.onStatus?.('error');
    };

    ws.onclose = () => {
      this.opts.onStatus?.('closed');
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect() {
    if (this.stopped) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 15000);
    setTimeout(() => this.connect(), wait);
  }
}
