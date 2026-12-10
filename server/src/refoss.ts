import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fetch as undiciFetch } from 'undici';
import type { SubmeterCircuit, SubmeterInfo } from './types.js';

/** Refoss EM16P CT energy monitor, read over its local JSON-RPC API.
 *
 *  `GET /rpc/Refoss.Status.Get` answers with one `em:<n>` object per clamp
 *  (n = 1–18): live voltage, current, power and power factor, plus energy
 *  for the day, week, month and year, each drawn (`*_energy`) and fed back
 *  (`*_ret_energy`), in kWh to three decimals. `Refoss.DeviceInfo.Get`
 *  gives model and firmware. No auth unless it is switched on in the Refoss
 *  app; only those two read methods are used.
 *
 *  Clamps 1–6, 7–12 and 13–18 measure power against voltage inputs A, B and
 *  C, printed on the unit as A1–A6, B1–B6, C1–C6. A clamp on an L2
 *  conductor plugged into an A port therefore reads nonsense power: which
 *  port a clamp is in matters, not just which wire it is around.
 *
 *  The device's day/week buckets follow its own clock and time zone, so
 *  today's energy is booked here instead, from deltas of the year counters
 *  (data/submeter.json): drawn minus fed back, per clamp. They reset on
 *  New Year (and possibly on a reset); a backwards counter rebases. */

const TIMEOUT_MS = 4_000;
/** A failed read within this long of the last good one is a Wi-Fi blip:
 *  hold the last reading. Past it, the meter is unreachable. */
const MISS_GRACE_MS = 20_000;

type RawEm = {
  id?: number;
  current?: number;
  voltage?: number;
  power?: number;
  year_energy?: number;
  year_ret_energy?: number;
};

/** A configured circuit: a name, its clamps (channel numbers) and breaker. */
export type CircuitSpec = { name: string; key: string; channels: number[]; ratingA: number | null };

/** "A3" → 3, "B1" → 7, "C6" → 18, "7" → 7; null when it isn't a clamp. */
export function clampChannel(label: string): number | null {
  const m = /^([abc])?(\d{1,2})$/i.exec(label.trim());
  if (!m) return null;
  const k = Number(m[2]);
  if (m[1]) {
    if (k < 1 || k > 6) return null;
    return 'abc'.indexOf(m[1].toLowerCase()) * 6 + k;
  }
  return k >= 1 && k <= 18 ? k : null;
}

const clampLabel = (ch: number) => `${'ABC'[Math.floor((ch - 1) / 6)]}${((ch - 1) % 6) + 1}`;

/** Parse `A3+B3@40` (clamps, optional breaker amps). Null when malformed. */
export function parseClamps(name: string, spec: string): CircuitSpec | null {
  const [clamps = '', amps] = spec.split('@', 2);
  const channels = clamps.split('+').map(clampChannel);
  if (!channels.length || channels.some((c) => c == null)) return null;
  const chs = channels as number[];
  const ratingA = amps != null && Number(amps) > 0 ? Number(amps) : null;
  return { name: name.trim(), key: chs.map(clampLabel).join('+'), channels: chs, ratingA };
}

/** Parse REFOSS_CIRCUITS entries (`Name=A3+B3@40`). Bad entries are logged
 *  and skipped. */
export function parseCircuits(entries: string[]): CircuitSpec[] {
  const out: CircuitSpec[] = [];
  for (const e of entries) {
    const eq = e.lastIndexOf('=');
    const spec = eq > 0 ? parseClamps(e.slice(0, eq), e.slice(eq + 1)) : null;
    if (spec && spec.name) out.push(spec);
    else console.error(`[refoss] ignoring circuit "${e}" (want Name=A3+B3@40)`);
  }
  return out;
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export class RefossClient {
  readonly host: string;
  private readonly base: string;
  private readonly main: CircuitSpec | null;
  private readonly specs: CircuitSpec[];
  private readonly ledger = new ClampLedger();
  private info: SubmeterInfo;
  private busy = false;
  private infoAt = 0;
  private warned = false;

  constructor(opts: {
    host: string;
    name: string;
    spanCircuit: string | null;
    main: CircuitSpec | null;
    circuits: CircuitSpec[];
    upsCircuit: string | null;
    plugInCircuit: string | null;
  }) {
    this.host = opts.host;
    this.base = `http://${opts.host}`;
    this.main = opts.main;
    this.specs = opts.circuits;
    this.info = {
      name: opts.name,
      spanCircuit: opts.spanCircuit,
      reachable: false,
      model: null,
      firmware: null,
      main: null,
      voltageV: [],
      circuits: [],
      upsCircuit: opts.upsCircuit,
      plugInCircuit: opts.plugInCircuit,
      updatedAt: null,
    };
  }

  current(): SubmeterInfo {
    return this.info;
  }

  private async rpc<T>(method: string): Promise<T> {
    const res = await undiciFetch(`${this.base}/rpc/${method}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  /** Poll once. Never throws; skipped while a poll is in flight. */
  async poll(now = Date.now()): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      if (now - this.infoAt >= 3_600_000 || this.info.model == null) {
        const d = await this.rpc<{ model?: string; fw_ver?: string }>('Refoss.DeviceInfo.Get').catch(() => null);
        if (d) {
          this.infoAt = now;
          this.info.model = d.model ? d.model.toUpperCase() : null;
          this.info.firmware = d.fw_ver ?? null;
        }
      }
      const raw = await this.rpc<Record<string, RawEm>>('Refoss.Status.Get');
      const em = new Map<number, RawEm>();
      for (const [k, v] of Object.entries(raw)) {
        const m = /^em:(\d+)$/.exec(k);
        if (m && v && typeof v === 'object') em.set(Number(m[1]), v);
      }
      if (!em.size) throw new Error('no em:* channels in the status');
      // Book each clamp's net energy; circuits sum their clamps.
      const today = new Map<number, number | null>();
      for (const [ch, v] of em) {
        today.set(ch, this.ledger.add(clampLabel(ch), n(v.year_energy) * 1000, n(v.year_ret_energy) * 1000, now));
      }
      this.ledger.saveIfDue(now);
      const circuit = (s: CircuitSpec): SubmeterCircuit => {
        const parts = s.channels.map((ch) => em.get(ch));
        const wh = s.channels.map((ch) => today.get(ch) ?? null);
        return {
          key: s.key,
          name: s.name,
          powerW: Math.round(parts.reduce((a, v) => a + n(v?.power), 0)),
          currentA: parts.map((v) => Math.round(n(v?.current) * 100) / 100),
          ratingA: s.ratingA,
          todayWh: wh.some((w) => w == null) ? null : Math.round(wh.reduce<number>((a, w) => a + (w ?? 0), 0)),
        };
      };
      // One voltage per input group in use (A, B, C); an unwired input reads ~0.
      const voltageV = [1, 7, 13].map((ch) => n(em.get(ch)?.voltage)).filter((v) => v > 50).map((v) => Math.round(v * 10) / 10);
      if (!this.info.reachable) console.log(`[refoss] ${this.info.name} meter answering at ${this.host}`);
      this.warned = false;
      this.info = {
        ...this.info,
        reachable: true,
        main: this.main ? circuit(this.main) : null,
        voltageV,
        circuits: this.specs.map(circuit),
        updatedAt: now,
      };
    } catch (e) {
      const stale = this.info.updatedAt == null || now - this.info.updatedAt >= MISS_GRACE_MS;
      if (stale && (this.info.reachable || !this.warned)) {
        console.error(`[refoss] ${this.info.name} meter at ${this.host} not answering: ${e instanceof Error ? e.message : e}`);
        this.warned = true;
        this.info = { ...this.info, reachable: false };
      }
    } finally {
      this.busy = false;
    }
  }
}

// --- per-clamp daily energy ---------------------------------------------------

const LEDGER_PATH = join(process.cwd(), 'data', 'submeter.json');
/** Per-clamp daily buckets kept in the file: years, so the standalone energy
 *  app can import the history. Only today's bucket is ever read here. */
const DAYS_KEPT = 3660;
/** More than this between two polls is a counter reset or a swapped
 *  meter, not energy: rebase. (A 50 A two-pole is 12 kW.) */
const MAX_DELTA_WH = 5_000;

type LedgerFile = { last: Record<string, { in: number; out: number }>; days: Record<string, Record<string, number>> };

function dayLabel(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Books each clamp's drawn and fed-back counters into local-day net
 *  totals, persisted to data/submeter.json so a restart keeps today. */
class ClampLedger {
  private state: LedgerFile;
  private dirty = false;
  private savedAt = 0;

  constructor() {
    try {
      const parsed = JSON.parse(readFileSync(LEDGER_PATH, 'utf8')) as Partial<LedgerFile>;
      this.state = { last: parsed.last ?? {}, days: parsed.days ?? {} };
    } catch {
      this.state = { last: {}, days: {} };
    }
  }

  /** Book clamp `id`'s counters; returns today's net Wh so far (null until
   *  it has a baseline). */
  add(id: string, inWh: number, outWh: number, now: number): number | null {
    const day = (this.state.days[dayLabel(now)] ??= {});
    const last = this.state.last[id];
    if (last) {
      const dIn = inWh - last.in;
      const dOut = outWh - last.out;
      // Book only forward steps; a backwards or huge one rebases silently.
      if (dIn >= 0 && dOut >= 0 && dIn <= MAX_DELTA_WH && dOut <= MAX_DELTA_WH && dIn + dOut > 0) {
        day[id] = (day[id] ?? 0) + dIn - dOut;
        this.dirty = true;
      }
    }
    if (!last || last.in !== inWh || last.out !== outWh) {
      this.state.last[id] = { in: inWh, out: outWh };
      this.dirty = true;
    }
    return last ? (day[id] ?? 0) : null;
  }

  saveIfDue(now: number, everyMs = 60_000): void {
    if (!this.dirty || now - this.savedAt < everyMs) return;
    const dates = Object.keys(this.state.days).sort();
    for (const stale of dates.slice(0, Math.max(0, dates.length - DAYS_KEPT))) delete this.state.days[stale];
    try {
      mkdirSync(dirname(LEDGER_PATH), { recursive: true });
      writeFileSync(LEDGER_PATH, JSON.stringify(this.state));
      this.savedAt = now;
      this.dirty = false;
    } catch (err) {
      console.error('[refoss] failed to persist the clamp ledger:', err);
    }
  }
}
