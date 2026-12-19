import type { LocalStore, OutboxOp, Row, SyncCursor } from "./types.ts";
import { rowKey } from "./snapshot-merge.ts";

/** In-memory `LocalStore`: for tests and as the reference implementation for platform stores. */
export class MemoryStore implements LocalStore {
  private rows = new Map<string, Map<string, Row>>();
  private cursors = new Map<string, SyncCursor>();
  private outbox = new Map<string, OutboxOp>();
  private seq = 0;

  async getRows(entity: string): Promise<Row[]> {
    return [...(this.rows.get(entity)?.values() ?? [])];
  }
  async putRows(entity: string, rows: Row[]): Promise<void> {
    const m = new Map<string, Row>();
    for (const r of rows) {
      const k = rowKey(r);
      if (k) m.set(k, r);
    }
    this.rows.set(entity, m);
  }
  async getCursor(entity: string): Promise<SyncCursor> {
    return this.cursors.get(entity) ?? { entity, modified: null, fullPullAt: null };
  }
  async setCursor(cursor: SyncCursor): Promise<void> {
    this.cursors.set(cursor.entity, cursor);
  }
  async listOutbox(): Promise<OutboxOp[]> {
    return [...this.outbox.values()];
  }
  async putOutbox(op: OutboxOp): Promise<void> {
    this.outbox.set(op.id, op);
  }
  async nextSeq(): Promise<number> {
    return ++this.seq;
  }
}
