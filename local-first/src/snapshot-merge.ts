import type { Row } from "./types.ts";

export const isDisabled = (row: Row): boolean => row.disabled === true || row.disabled === 1 || row.disabled === "1";
export const rowKey = (row: Row): string => String(row.id ?? row.name ?? "");

/** Newest `modified` among rows (string order works for Frappe timestamps), or the previous cursor. */
export function maxModified(rows: Row[], previous: string | null = null): string | null {
  let max = previous;
  for (const r of rows) {
    const m = r.modified == null ? "" : String(r.modified);
    if (m && (max === null || m > max)) max = m;
  }
  return max;
}

/** Apply a delta: upsert changed rows, drop tombstones. Never mutates `existing`. */
export function mergeDelta(existing: Row[], delta: Row[]): Row[] {
  const map = new Map<string, Row>();
  for (const r of existing) {
    const k = rowKey(r);
    if (k) map.set(k, r);
  }
  for (const r of delta) {
    const k = rowKey(r);
    if (!k) continue;
    if (isDisabled(r)) map.delete(k);
    else map.set(k, r);
  }
  return [...map.values()];
}

/** Pull pages until a short page. `maxPages` is only a runaway guard. */
export async function pullAllPages(fetchPage: (page: number) => Promise<Row[]>, pageSize = 100, maxPages = 2000): Promise<Row[]> {
  const out: Row[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const rows = await fetchPage(page);
    out.push(...rows);
    if (rows.length < pageSize) return out;
  }
  throw new Error("Pull did not finish (too many pages)");
}
