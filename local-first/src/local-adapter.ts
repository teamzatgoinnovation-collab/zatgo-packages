import { newOp } from "./outbox-state.ts";
import { rowKey } from "./snapshot-merge.ts";
import type { DataAdapter, LocalStore, OutboxOp, Row } from "./types.ts";

export type Identity = () => { user: string; site: string };

/**
 * Reads come from the local store with unsynced ops overlaid, so the UI sees its own writes at once.
 * Writes only enqueue an op (idempotency key minted by the caller and kept until the server accepts it).
 */
export class LocalAdapter implements DataAdapter {
  private store: LocalStore;
  private identity: Identity;
  private now: () => number;

  constructor(store: LocalStore, identity: Identity, now: () => number = Date.now) {
    this.store = store;
    this.identity = identity;
    this.now = now;
  }

  async list(entity: string): Promise<Row[]> {
    const base = await this.store.getRows(entity);
    const ops = (await this.store.listOutbox())
      .filter((o) => o.entity === entity && o.state !== "synced")
      .sort((a, b) => a.seq - b.seq);
    const map = new Map<string, Row>();
    for (const r of base) map.set(rowKey(r), r);
    for (const o of ops) {
      if (o.op === "create") map.set(o.clientId, { ...o.payload, id: o.clientId, _local: true });
      else if (o.op === "update") {
        const id = String(o.payload.id ?? "");
        const cur = map.get(id);
        if (cur) map.set(id, { ...cur, ...o.payload, _local: true });
      } else if (o.op === "delete") map.delete(String(o.payload.id ?? ""));
    }
    return [...map.values()];
  }

  async get(entity: string, id: string): Promise<Row | null> {
    return (await this.list(entity)).find((r) => rowKey(r) === id) ?? null;
  }

  private async enqueue(entity: string, op: OutboxOp["op"], clientId: string, payload: Record<string, unknown>, baseModified: string | null, id = clientId): Promise<OutboxOp> {
    const who = this.identity();
    const rec = newOp({
      id,
      entity,
      op,
      clientId,
      baseModified,
      payload,
      user: who.user,
      site: who.site,
      seq: await this.store.nextSeq(),
      createdAt: this.now(),
    });
    await this.store.putOutbox(rec);
    return rec;
  }

  create(entity: string, payload: Record<string, unknown>, clientId: string): Promise<OutboxOp> {
    return this.enqueue(entity, "create", clientId, payload, null);
  }

  update(entity: string, id: string, payload: Record<string, unknown>, baseModified: string | null): Promise<OutboxOp> {
    return this.enqueue(entity, "update", `${entity}:${id}:${this.now()}`, { ...payload, id }, baseModified);
  }

  remove(entity: string, id: string, baseModified: string | null): Promise<OutboxOp> {
    return this.enqueue(entity, "delete", `${entity}:${id}:del`, { id }, baseModified);
  }
}
