// Simple pluggable codec abstraction. Default uses JSON -> UTF-8 bytes.
// Keeps binary framing ready (Uint8Array) without committing to a specific lib.

import { IncomingMessage, OpsMsg, OutgoingMessage } from "./ws-protocol";

export interface WsCodec {
  encode(msg: OutgoingMessage): Uint8Array;
  decode(data: ArrayBuffer | string): IncomingMessage | null;
}

// JSON over UTF-8 bytes; replace with CBOR/msgpack implementation later without touching consumers.
export class JsonUtf8Codec implements WsCodec {
  private readonly textEncoder = new TextEncoder();
  private readonly textDecoder = new TextDecoder();

  encode(msg: OutgoingMessage): Uint8Array {
    return this.textEncoder.encode(JSON.stringify(msg));
  }

  decode(data: ArrayBuffer | string): IncomingMessage | null {
    try {
      const text = typeof data === "string" ? data : this.textDecoder.decode(data);
      return JSON.parse(text) as IncomingMessage;
    } catch {
      return null;
    }
  }
}

// Hybrid codec: binary for ops (to preserve Uint8Array without JSON bloat), JSON UTF-8 for others.
export class BinaryPreferringCodec implements WsCodec {
  private readonly json = new JsonUtf8Codec();

  encode(msg: OutgoingMessage): Uint8Array {
    if (msg.type === "ops") {
      return this.encodeOps(msg);
    }
    return this.json.encode(msg);
  }

  decode(data: ArrayBuffer | string): IncomingMessage | null {
    if (typeof data !== "string" && data.byteLength > 0) {
      const view = new DataView(data);
      const typeId = view.getUint8(0);
      if (typeId === 1) {
        return this.decodeOps(data);
      }
    }
    return this.json.decode(data);
  }

  // Binary layout for OpsMsg:
  // [u8 typeId=1][u16 noteIdLen][noteId utf8][f64 rev][f64 ts][u32 opsLen][ops bytes]
  private encodeOps(msg: OpsMsg): Uint8Array {
    const enc = new TextEncoder();
    const noteBytes = enc.encode(msg.noteId);
    const opsBytes = msg.ops instanceof Uint8Array ? msg.ops : new Uint8Array(msg.ops);
    const total = 1 + 2 + noteBytes.length + 8 + 8 + 4 + opsBytes.length;
    const buf = new ArrayBuffer(total);
    const view = new DataView(buf);
    let offset = 0;
    view.setUint8(offset, 1); // typeId
    offset += 1;
    view.setUint16(offset, noteBytes.length);
    offset += 2;
    new Uint8Array(buf, offset, noteBytes.length).set(noteBytes);
    offset += noteBytes.length;
    view.setFloat64(offset, msg.rev);
    offset += 8;
    view.setFloat64(offset, msg.ts);
    offset += 8;
    view.setUint32(offset, opsBytes.length);
    offset += 4;
    new Uint8Array(buf, offset, opsBytes.length).set(opsBytes);
    return new Uint8Array(buf);
  }

  private decodeOps(buf: ArrayBuffer): IncomingMessage | null {
    const view = new DataView(buf);
    let offset = 1; // already read typeId
    const noteLen = view.getUint16(offset);
    offset += 2;
    const noteBytes = new Uint8Array(buf, offset, noteLen);
    const noteId = new TextDecoder().decode(noteBytes);
    offset += noteLen;
    const rev = view.getFloat64(offset);
    offset += 8;
    const ts = view.getFloat64(offset);
    offset += 8;
    const opsLen = view.getUint32(offset);
    offset += 4;
    const ops = new Uint8Array(buf, offset, opsLen);
    // Reconstruct as IncomingMessage shape (type narrowed at caller).
    return { type: "ops", noteId, rev, ts, ops } as any;
  }
}
