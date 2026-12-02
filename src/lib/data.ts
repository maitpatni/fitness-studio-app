import { get, set } from "idb-keyval";

/* Local, offline-first replacement for the hosted data client.
   Exposes the same `db.query(sql, params)` contract the app uses, backed by
   IndexedDB via idb-keyval. Supports the small SQL subset the app issues. */

export type Row = Record<string, unknown>;
export type QueryResult<T = Row> = { ok: boolean; rows: T[]; error?: string };

const KEY = "hos-db-v1";
const TABLES = ["hos_bookings", "hos_progress", "hos_records", "hos_checkins"];

type Db = Record<string, Row[]>;
let cache: Db | null = null;

const uid = (): string =>
  globalThis.crypto?.randomUUID?.() ??
  `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;

async function load(): Promise<Db> {
  if (cache) return cache;
  let stored: Db = {};
  try {
    stored = ((await get<Db>(KEY)) as Db) || {};
  } catch {
    stored = {};
  }
  const db: Db = {};
  for (const t of TABLES) db[t] = Array.isArray(stored[t]) ? [...stored[t]!] : [];
  cache = db;
  return db;
}

async function persist(db: Db): Promise<void> {
  cache = db;
  try {
    await set(KEY, db);
  } catch {
    /* storage unavailable (private mode) — keep the in-memory copy */
  }
}

function splitList(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let depth = 0;
  for (const ch of s) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function value(tok: string, params: unknown[]): unknown {
  const t = tok.trim();
  if (/^\$\d+$/.test(t)) return params[Number(t.slice(1)) - 1] ?? null;
  if (/^null$/i.test(t)) return null;
  if (/^true$/i.test(t)) return true;
  if (/^false$/i.test(t)) return false;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t.replace(/^['"]/, "").replace(/['"]$/, "");
}

async function query<T = Row>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
  try {
    const s = sql.replace(/\s+/g, " ").trim();
    const db = await load();
    let m: RegExpMatchArray | null;

    if ((m = s.match(/^SELECT (.+?) FROM (\w+)(?: ORDER BY (\w+)( ASC| DESC)?)?$/i))) {
      const cols = m[1]!.split(",").map((c) => c.trim());
      const table = m[2]!;
      const rows: Row[] = (db[table] ?? []).map((r) => {
        const o: Row = {};
        for (const c of cols) o[c] = r[c] ?? null;
        return o;
      });
      const by = m[3];
      if (by) {
        const dir = (m[4] ?? " ASC").trim().toUpperCase() === "DESC" ? -1 : 1;
        rows.sort((a, b) => {
          const x = a[by] as never;
          const y = b[by] as never;
          return (x > y ? 1 : x < y ? -1 : 0) * dir;
        });
      }
      return { ok: true, rows: rows as T[] };
    }

    if ((m = s.match(/^INSERT INTO (\w+) \(([^)]+)\) VALUES \(([^)]*)\)$/i))) {
      const table = m[1]!;
      const cols = splitList(m[2]!);
      const vals = splitList(m[3]!);
      const row: Row = { id: uid() };
      cols.forEach((c, i) => {
        row[c] = vals[i] === undefined ? null : value(vals[i]!, params);
      });
      if (!row.checked_in_at) row.checked_in_at = new Date().toISOString();
      db[table] = [...(db[table] ?? []), row];
      await persist(db);
      return { ok: true, rows: [] as T[] };
    }

    if ((m = s.match(/^UPDATE (\w+) SET (.+?) WHERE (\w+) = (\S+)$/i))) {
      const table = m[1]!;
      const field = m[3]!;
      const target = value(m[4]!, params);
      const patch: Row = {};
      for (const pair of splitList(m[2]!)) {
        const eq = pair.indexOf("=");
        patch[pair.slice(0, eq).trim()] = value(pair.slice(eq + 1), params);
      }
      db[table] = (db[table] ?? []).map((r) => (r[field] === target ? { ...r, ...patch } : r));
      await persist(db);
      return { ok: true, rows: [] as T[] };
    }

    if ((m = s.match(/^DELETE FROM (\w+) WHERE (\w+) = (\S+)$/i))) {
      const table = m[1]!;
      const field = m[2]!;
      const target = value(m[3]!, params);
      db[table] = (db[table] ?? []).filter((r) => r[field] !== target);
      await persist(db);
      return { ok: true, rows: [] as T[] };
    }

    return { ok: false, rows: [] as T[], error: `Unsupported statement: ${s.slice(0, 60)}` };
  } catch (err) {
    return { ok: false, rows: [] as T[], error: err instanceof Error ? err.message : String(err) };
  }
}

export const db = { query };
export default db;
