export type JoinMsg = { type: "join"; noteId: string; token?: string; clientId: string };
export type TextUpdateMsg = { type: "text-update"; noteId: string; rev: number; text?: string; ops?: unknown; ts: number };
export type OpsMsg = { type: "ops"; noteId: string; rev: number; ops: Uint8Array; ts: number }; // legacy path if needed
export type AckMsg = { type: "ack"; noteId?: string; rev: number };
export type ErrorMsg = { type: "error"; code: string; msg: string; expectRev?: number };
export type PresenceMsg = { type: "presence"; noteId: string; cursor?: unknown; selection?: unknown; ts: number };
export type CompileUpdateMsg = { type: "compile-update"; noteId?: string; rev: number; svg: string };
export type PingMsg = { type: "ping"; ts: number };
export type PongMsg = { type: "pong"; ts: number };

export type OutgoingMessage = JoinMsg | OpsMsg | TextUpdateMsg | PresenceMsg | PingMsg;
export type IncomingMessage = AckMsg | ErrorMsg | CompileUpdateMsg | PresenceMsg | PongMsg;

export const PROTOCOL_VERSION = "v1";
