export class NotFoundError extends Error {}

export async function getJson(url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (res.status === 404) {
    await res.body?.cancel();
    throw new NotFoundError(url);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`HTTP ${res.status} from ${url}`);
  }
  return res.json();
}

export interface SseEvent {
  event: string;
  data: unknown;
}

// Keeps one GET /events stream open and reconnects after a pause when it drops.
// Nodes without the endpoint never deliver events.
export class EventStream {
  private controller: AbortController | null = null;
  private stopped = false;
  private retry: NodeJS.Timeout | null = null;
  private readonly url: string;
  private readonly onEvent: (e: SseEvent) => void;
  private readonly retryMs: number;
  connected = false;

  constructor(url: string, onEvent: (e: SseEvent) => void, retryMs = 5000) {
    this.url = url;
    this.onEvent = onEvent;
    this.retryMs = retryMs;
  }

  start(): void {
    this.stopped = false;
    void this.run();
  }

  stop(): void {
    this.stopped = true;
    this.connected = false;
    if (this.retry) clearTimeout(this.retry);
    this.controller?.abort();
  }

  private async run(): Promise<void> {
    this.controller = new AbortController();
    try {
      const res = await fetch(this.url, {
        signal: this.controller.signal,
        headers: { accept: 'text/event-stream' },
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        throw new Error(`HTTP ${res.status}`);
      }
      this.connected = true;
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk as Uint8Array, { stream: true });
        let idx: number;
        while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
          this.dispatch(raw);
        }
      }
    } catch {
      // Dropped or refused. The status poll reports reachability, so stay quiet here.
    }
    this.connected = false;
    if (!this.stopped) this.retry = setTimeout(() => void this.run(), this.retryMs);
  }

  private dispatch(raw: string): void {
    let event = 'message';
    const data: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    if (data.length === 0) return;
    const text = data.join('\n');
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Keep the raw text.
    }
    this.onEvent({ event, data: parsed });
  }
}
