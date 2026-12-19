/**
 * Contract of the local-first layer. Type-only: safe to import anywhere (renderer, main process, node tests).
 *
 * Authority: the server (ERPNext GL / stock ledger) is always authoritative. The local store is a mutable cache
 * plus an outbox of intended writes, never a second ledger.
 */

export type OutboxOpKind = "create" | "update" | "delete" | "action";

export type OutboxState = "pending" | "sending" | "retry_wait" | "synced" | "needs_attention";

export type OpIssue = { kind: string; detail: string };

/** One intended write. `clientId` is the idempotency key (zatgo_client_id) and is replayed unchanged. */
export type OutboxOp = {
  /** Same as `clientId` for creates; unique per op otherwise. */
  id: string;
  entity: string;
  op: OutboxOpKind;
  clientId: string;
  /** `modified` of the server row this edit was based on (optimistic check for master data). */
  baseModified: string | null;
  payload: Record<string, unknown>;
  /** Owner of the op: only this user on this site may sync it. */
  user: string;
  site: string;
  /** Monotonic order within the device; the queue is strict FIFO. */
  seq: number;
  createdAt: number;
  state: OutboxState;
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  /** Server document name once accepted. */
  result: string | null;
  review: boolean;
  issues: OpIssue[];
  syncedAt: number | null;
};

export type ErrorClass = "transient" | "auth" | "switched-off" | "permanent";

export type FailureInfo = { status?: number; network?: boolean };

export type Row = Record<string, unknown> & { id?: unknown; name?: unknown; modified?: unknown; disabled?: unknown };

/** Pull cursor per entity: newest `modified` seen. */
export type SyncCursor = { entity: string; modified: string | null; fullPullAt: number | null };

export type ConflictPolicy = "serverWins" | "parkForReview";

export type SyncState = "idle" | "syncing" | "offline" | "paused-auth" | "paused-off" | "wrong-user";

export type SyncStatus = {
  state: SyncState;
  message: string | null;
  pending: number;
  needsAttention: number;
  lastSyncedAt: number | null;
};

/** Minimal storage the engine and `LocalAdapter` need. Implemented per platform (Electron main, SQLite, memory). */
export interface LocalStore {
  getRows(entity: string): Promise<Row[]>;
  putRows(entity: string, rows: Row[]): Promise<void>;
  getCursor(entity: string): Promise<SyncCursor>;
  setCursor(cursor: SyncCursor): Promise<void>;
  listOutbox(): Promise<OutboxOp[]>;
  putOutbox(op: OutboxOp): Promise<void>;
  nextSeq(): Promise<number>;
}

/** What the server must offer. `RemoteAdapter` implementations wrap zatgo-core HTTP. */
export interface RemoteAdapter {
  /** Rows of `entity` changed after `since` (page 1-based). Tombstones come back with `disabled: 1`. */
  changes(entity: string, since: string | null, page: number, pageSize: number): Promise<Row[]>;
  /** Replay one op. MUST be idempotent on `op.clientId`. Throws an error carrying `status` / `network`. */
  push(op: OutboxOp): Promise<{ result: string; review?: boolean; issues?: OpIssue[] }>;
}

/** What repositories (and so the UI) talk to. */
export interface DataAdapter {
  list(entity: string): Promise<Row[]>;
  get(entity: string, id: string): Promise<Row | null>;
  create(entity: string, payload: Record<string, unknown>, clientId: string): Promise<OutboxOp>;
  update(entity: string, id: string, payload: Record<string, unknown>, baseModified: string | null): Promise<OutboxOp>;
  remove(entity: string, id: string, baseModified: string | null): Promise<OutboxOp>;
}
