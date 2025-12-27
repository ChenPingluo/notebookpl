import { IncomingMessage, OutgoingMessage, PROTOCOL_VERSION } from "./ws-protocol";
import { BinaryPreferringCodec, JsonUtf8Codec, WsCodec } from "./ws-codec";

type Handlers = {
  onAck?: (msg: { noteId?: string; rev: number }) => void;
  onCompileUpdate?: (msg: { noteId?: string; rev: number; svg: string }) => void;
  onPresence?: (msg: { noteId: string; cursor?: unknown; selection?: unknown; ts: number }) => void;
  onError?: (msg: { code: string; msg: string; expectRev?: number }) => void;
  onOpen?: () => void;
  onClose?: (ev: CloseEvent) => void;
};

// Minimal WS client with send queue + backpressure and ping/pong.
export class NoteSocket {
  private ws: WebSocket | null = null;
  private readonly url: string;
  private readonly handlers: Handlers;
  private readonly sendQueue: OutgoingMessage[] = [];
  private readonly maxQueue: number;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly codec: WsCodec;
  private readonly pingIntervalMs: number;
  private reconnectBackoffMs: number;
  private readonly reconnectMaxMs: number;
  private readonly overflowStrategy: "error" | "drop_oldest";

  constructor(
    url: string,
    handlers: Handlers,
    opts?: {
      maxQueue?: number;
      pingIntervalMs?: number;
      reconnectMaxMs?: number;
      overflowStrategy?: "error" | "drop_oldest";
      codec?: WsCodec;
    },
  ) {
    this.url = url;
    this.handlers = handlers;
    this.maxQueue = opts?.maxQueue ?? 64;
    this.pingIntervalMs = opts?.pingIntervalMs ?? 15000;
    this.reconnectBackoffMs = 1000;
    this.reconnectMaxMs = opts?.reconnectMaxMs ?? 30000;
    this.overflowStrategy = opts?.overflowStrategy ?? "error";
    this.codec = opts?.codec ?? new BinaryPreferringCodec();
    this.connect();
  }

  private connect(): void {
    // Avoid subprotocol negotiation unless needed; backend doesn't set one.
    const ws = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      console.debug("ws open", this.url);
      this.flushQueue();
      this.handlers.onOpen?.();
      this.startPing();
    };

    ws.onmessage = (ev) => {
      console.debug("ws message raw", ev.data);
      const msg = this.codec.decode(ev.data as any);
      if (!msg) return;
      switch (msg.type) {
        case "ack":
          this.handlers.onAck?.({ noteId: msg.noteId, rev: msg.rev });
          break;
        case "compile-update":
          console.debug("compile-update recv", msg);
          this.handlers.onCompileUpdate?.({ noteId: msg.noteId, rev: msg.rev, svg: (msg as any).svg });
          break;
        case "presence":
          this.handlers.onPresence?.({ noteId: msg.noteId, cursor: msg.cursor, selection: msg.selection, ts: msg.ts });
          break;
        case "error":
          console.error("ws error msg", msg);
          this.handlers.onError?.({ code: msg.code, msg: msg.msg, expectRev: msg.expectRev });
          break;
        case "pong":
          // no-op; could track RTT here
          break;
        default:
          break;
      }
    };

    ws.onclose = (ev) => {
      this.stopPing();
      this.handlers.onClose?.(ev);
      console.warn("ws closed", ev.code, ev.reason);
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      console.error("ws error");
      // Errors are surfaced via onclose/onerror; keep handler lean to avoid re-entrant issues.
    };
  }

  send(msg: OutgoingMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendRaw(msg);
      return;
    }
    if (this.sendQueue.length >= this.maxQueue) {
      if (this.overflowStrategy === "drop_oldest") {
        this.sendQueue.shift();
      } else {
        throw new Error("send queue overflow: slow or disconnected socket");
      }
    }
    this.sendQueue.push(msg);
  }

  private flushQueue(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    while (this.sendQueue.length) {
      const msg = this.sendQueue.shift()!;
      this.sendRaw(msg);
    }
  }

  private sendRaw(msg: OutgoingMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    // Send JSON text for text-update to keep backend compatibility; other messages use codec.
    if ((msg as any).type === "text-update") {
      this.ws.send(JSON.stringify(msg));
    } else {
      this.ws.send(this.codec.encode(msg));
    }
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      // Use presence as lightweight ping; replace with dedicated ping if protocol adds it.
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(this.codec.encode({ type: "ping", ts: Date.now() } as any));
        } catch {
          // ignore; will reconnect on close
        }
      }
    }, this.pingIntervalMs);
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
      this.reconnectBackoffMs = Math.min(this.reconnectBackoffMs * 2, this.reconnectMaxMs);
    }, this.jitter(this.reconnectBackoffMs));
  }

  private jitter(base: number): number {
    const spread = base * 0.2;
    return base + Math.floor((Math.random() - 0.5) * 2 * spread);
  }
}
