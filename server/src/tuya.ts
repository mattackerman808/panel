import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Socket } from 'node:net';
import type { MicroinverterChannel, MicroinverterInfo } from './types.js';

/** A Tuya-module plug-in microinverter (e.g. an SMI800W-120V-US paired in
 *  Smart Life), read over Tuya's local protocol v3.5 on TCP 6668.
 *
 *  Every frame is encrypted with AES-128-GCM. The device's *local key* comes
 *  from the Tuya cloud once (a Tuya IoT project linked to the Smart Life
 *  account, `tinytuya wizard`); reads after that are LAN-only. Re-pairing the
 *  inverter in the app issues a new key. The protocol follows tinytuya:
 *    frame   00006699 | 0000 | seqno | cmd | len | iv(12) | ciphertext | tag(16) | 00009966
 *            (header bytes 4..18 are the GCM additional data; len counts iv..tag)
 *    session the client sends a 16-byte nonce (cmd 3), the device answers with
 *            its own nonce + HMAC-SHA256(key, ours) (cmd 4), the client answers
 *            HMAC(key, theirs) (cmd 5). The session key is AES-GCM(key,
 *            iv = our nonce[0:12]) over (our nonce XOR theirs), ciphertext
 *            only; every later frame uses it.
 *    reads   DP_QUERY_NEW (cmd 0x10, payload "{}") for the full state; the
 *            device then pushes changed data points as STATUS (cmd 8) every
 *            30 s while a client holds the connection (heartbeat, cmd 9).
 *  Device frames carry a 4-byte return code before the payload, and pushed
 *  payloads a "3.5" + 12 zero-byte version header before the JSON.
 *
 *  Data points (cloud data model; most values ×100):
 *    6 switch · 7 fault bitmap · 101/102 PV V/A · 104/105 AC V/A
 *    107 °C · 108 energy · 111 serial · 116 Hz
 *  (114/115 "pv1" V/A sit at 0.50 V / 0.01 A forever on an SMI800W: its two
 *  connectors feed one input — it won't start on one panel — reported as
 *  101/102. So it is one channel, and the panel count comes from config.)
 *  The live AC figure is V × A, which is what the Smart Life app shows.
 *  DP 108 ("electric") is **the energy made in the last 30 s report, in
 *  Wh ×100**: it is in every push, changed or not, and the cloud's "today"
 *  and "total" are the sum of those reports. The lifetime counter the model
 *  declares (DP 10) is never reported. So daily energy is booked one push at
 *  a time (takeWh → EnergyLedger.addPlugInWh). Pushes missed while the
 *  connection is down are lost; that is the cost of having no counter.
 *
 *  The inverter runs off its panels and leaves the network every night, the
 *  same as an EZ1: not answering is a normal state, never an error. A drop
 *  within MISS_GRACE_MS of the last data holds the last reading; after that
 *  it reads 0 W / unreachable and is retried once a minute. Faults and
 *  "output off" are debounced like the EZ1's (WAKE_GRACE_MS awake and read
 *  twice). The kiosk is read-only: nothing here writes a data point. */

const PORT = 6668;
const PREFIX = 0x00006699;
const SUFFIX = Buffer.from([0x00, 0x00, 0x99, 0x66]);
const HEADER_LEN = 18;
const CMD = { NEG_START: 3, NEG_RESP: 4, NEG_FINISH: 5, STATUS: 8, HEART_BEAT: 9, DP_QUERY_NEW: 0x10 } as const;

const CONNECT_TIMEOUT_MS = 8_000;
const HEARTBEAT_MS = 10_000;
/** Nothing heard for this long (heartbeats answer every 10 s): drop it. */
const SILENT_MS = 45_000;
const MISS_GRACE_MS = 45_000;
const ASLEEP_RETRY_MS = 60_000;
/** After a drop while awake, reconnect this soon. */
const RECONNECT_MS = 5_000;
const WAKE_GRACE_MS = 5 * 60_000;
/** Two pushes closer than this are one report seen twice. */
const MIN_REPORT_GAP_MS = 20_000;
/** One report's ceiling, Wh: 1.5 kW for 35 s. A bigger value is a glitch. */
const MAX_REPORT_WH = (1_500 * 35) / 3600;

type Dps = Record<string, unknown>;

/** A key from config: `hex:` + 32 hex digits, or the 16-character key as is. */
export function parseLocalKey(raw: string): Buffer | null {
  const key = raw.startsWith('hex:') ? Buffer.from(raw.slice(4), 'hex') : Buffer.from(raw, 'utf8');
  return key.length === 16 ? key : null;
}

function gcmEncrypt(key: Buffer, iv: Buffer, plain: Buffer, aad?: Buffer): { ct: Buffer; tag: Buffer } {
  const c = createCipheriv('aes-128-gcm', key, iv);
  if (aad) c.setAAD(aad);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { ct, tag: c.getAuthTag() };
}

export function packFrame(key: Buffer, seqno: number, cmd: number, payload: Buffer): Buffer {
  const iv = randomBytes(12);
  const header = Buffer.alloc(HEADER_LEN);
  header.writeUInt32BE(PREFIX, 0);
  header.writeUInt16BE(0, 4);
  header.writeUInt32BE(seqno >>> 0, 6);
  header.writeUInt32BE(cmd, 10);
  header.writeUInt32BE(12 + payload.length + 16, 14);
  const { ct, tag } = gcmEncrypt(key, iv, payload, header.subarray(4));
  return Buffer.concat([header, iv, ct, tag, SUFFIX]);
}

export type Frame = { cmd: number; payload: Buffer };

/** Pull whole frames off the front of `buf`. Returns them and the unread
 *  rest. A frame that fails authentication is skipped (wrong key, or a
 *  stream that lost sync). */
export function unpackFrames(buf: Buffer, key: Buffer): { frames: Frame[]; rest: Buffer; bad: number } {
  const frames: Frame[] = [];
  let bad = 0;
  for (;;) {
    const at = buf.indexOf(Buffer.from([0x00, 0x00, 0x66, 0x99]));
    if (at < 0) return { frames, rest: Buffer.alloc(0), bad };
    if (at > 0) buf = buf.subarray(at);
    if (buf.length < HEADER_LEN) return { frames, rest: buf, bad };
    const len = buf.readUInt32BE(14);
    if (len < 28 || len > 64 * 1024) {
      buf = buf.subarray(4); // not a real header; resync
      bad++;
      continue;
    }
    const total = HEADER_LEN + len + 4;
    if (buf.length < total) return { frames, rest: buf, bad };
    const cmd = buf.readUInt32BE(10);
    const iv = buf.subarray(HEADER_LEN, HEADER_LEN + 12);
    const ct = buf.subarray(HEADER_LEN + 12, HEADER_LEN + len - 16);
    const tag = buf.subarray(HEADER_LEN + len - 16, HEADER_LEN + len);
    try {
      const d = createDecipheriv('aes-128-gcm', key, iv);
      d.setAAD(buf.subarray(4, HEADER_LEN));
      d.setAuthTag(tag);
      frames.push({ cmd, payload: Buffer.concat([d.update(ct), d.final()]) });
    } catch {
      bad++;
    }
    buf = buf.subarray(total);
  }
}

/** Strip the device's return code and version header; parse the JSON.
 *  Returns the data points, or null for a frame without any. */
export function frameDps(payload: Buffer): Dps | null {
  let p = payload;
  // A 4-byte return code precedes device payloads (tinytuya strips it
  // unconditionally); tolerate its absence.
  if (p.length >= 4 && p[0] !== 0x7b && !p.subarray(0, 3).equals(Buffer.from('3.5'))) p = p.subarray(4);
  if (p.subarray(0, 3).equals(Buffer.from('3.5'))) p = p.subarray(15);
  if (p[0] !== 0x7b) return null;
  try {
    const j = JSON.parse(p.toString('utf8')) as { dps?: Dps; data?: { dps?: Dps } };
    return j.dps ?? j.data?.dps ?? null;
  } catch {
    return null;
  }
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export class TuyaInverterClient {
  readonly host: string;
  private readonly id: string;
  private readonly key: Buffer;
  private info: MicroinverterInfo;
  private dps: Dps = {};
  private sock: Socket | null = null;
  private sessionKey: Buffer | null = null;
  private seqno = 1;
  private rx: Buffer = Buffer.alloc(0);
  private localNonce: Buffer = Buffer.alloc(0);
  private heartbeat: NodeJS.Timeout | null = null;
  private retryAt = 0;
  private heardAt = 0;
  /** Energy reported since the last takeWh(), Wh. */
  private pendingWh = 0;
  private reportAt = 0;
  private awakeSince: number | null = null;
  private lastFaults = new Set<string>();
  private lastOn: boolean | null = null;
  private keyWarned = false;
  private tcpUp = false;

  constructor(opts: { host: string; deviceId: string; key: Buffer; name: string; panels?: number }) {
    this.host = opts.host;
    this.id = opts.deviceId;
    this.key = opts.key;
    this.info = {
      id: opts.host,
      name: opts.name,
      host: opts.host,
      reachable: false,
      model: null,
      firmware: null,
      maxPowerW: null,
      powerW: 0,
      channels: [],
      ...(opts.panels ? { panels: opts.panels } : {}),
      todayWh: null,
      outputOn: null,
      alarms: [],
      updatedAt: null,
    };
  }

  current(): MicroinverterInfo {
    return this.info;
  }

  /** Energy the inverter reported since the last call, Wh. */
  takeWh(): number {
    const wh = this.pendingWh;
    this.pendingWh = 0;
    return wh;
  }

  /** Called every tick: keeps the connection up and ages out a dead one.
   *  Never throws. */
  tick(now = Date.now()): void {
    if (this.sock && this.heardAt && now - this.heardAt > SILENT_MS) this.drop('silent');
    if (!this.sock && this.info.reachable && this.info.updatedAt != null && now - this.info.updatedAt >= MISS_GRACE_MS) this.asleep(now, 'not answering');
    if (!this.sock && now >= this.retryAt) this.connect(now);
  }

  close(): void {
    this.drop('closing');
  }

  private connect(now: number): void {
    this.retryAt = now + (this.info.reachable ? RECONNECT_MS : ASLEEP_RETRY_MS);
    this.rx = Buffer.alloc(0);
    this.sessionKey = null;
    this.seqno = 1;
    this.heardAt = now;
    const sock = new Socket();
    this.sock = sock;
    sock.setNoDelay(true);
    sock.setTimeout(CONNECT_TIMEOUT_MS, () => this.drop('timeout'));
    sock.on('error', (e) => this.drop(e.message));
    sock.on('close', () => this.drop('closed'));
    sock.on('data', (d) => this.onData(d));
    sock.connect(PORT, this.host, () => {
      // Connected: now the handshake has the same deadline. A device given
      // the wrong key never answers it — it just goes quiet.
      this.tcpUp = true;
      sock.setTimeout(CONNECT_TIMEOUT_MS, () => this.drop('no handshake'));
      this.localNonce = randomBytes(16);
      this.send(CMD.NEG_START, this.localNonce, this.key);
    });
  }

  private drop(why: string): void {
    const sock = this.sock;
    if (!sock) return;
    if (this.tcpUp && !this.sessionKey && why !== 'closing' && !this.keyWarned) {
      // Once until a handshake succeeds: otherwise a wrong key would read
      // exactly like an inverter asleep for the night.
      console.error(`[tuya] ${this.info.name}: accepted the connection but not the handshake (${why}; wrong local key?)`);
      this.keyWarned = true;
    }
    this.sock = null;
    this.tcpUp = false;
    this.sessionKey = null;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    sock.removeAllListeners();
    sock.on('error', () => {});
    sock.destroy();
    // Silence after a drop is handled by tick(): held for MISS_GRACE_MS,
    // then asleep. Log nothing here; dusk drops happen every evening.
  }

  private asleep(now: number, why: string): void {
    if (this.info.reachable) console.log(`[tuya] ${this.info.name} asleep (${why})`);
    this.awakeSince = null;
    this.lastFaults = new Set();
    this.lastOn = null;
    this.reportAt = 0;
    this.info = {
      ...this.info,
      reachable: false,
      powerW: 0,
      channels: this.info.channels.map((c) => ({ ...c, powerW: 0 })),
      alarms: [],
      outputOn: null,
    };
    this.retryAt = Math.max(this.retryAt, now + ASLEEP_RETRY_MS);
  }

  private send(cmd: number, payload: Buffer, key = this.sessionKey): void {
    if (!this.sock || !key) return;
    this.sock.write(packFrame(key, this.seqno++, cmd, payload));
  }

  private onData(d: Buffer): void {
    this.rx = Buffer.concat([this.rx, d]);
    // Until the session is up the device speaks with the local key.
    const key = this.sessionKey ?? this.key;
    const { frames, rest, bad } = unpackFrames(this.rx, key);
    this.rx = rest;
    if (bad && !this.sessionKey) {
      console.error(`[tuya] ${this.info.name}: handshake frame failed to decrypt (wrong local key?)`);
      this.drop('bad key');
      this.retryAt = Date.now() + ASLEEP_RETRY_MS;
      return;
    }
    for (const f of frames) this.onFrame(f);
  }

  private onFrame(f: Frame): void {
    const now = Date.now();
    this.heardAt = now;
    if (f.cmd === CMD.NEG_RESP) {
      // Return code, then their nonce and HMAC(key, our nonce).
      const p = f.payload.length >= 52 ? f.payload.subarray(f.payload.length - 48) : f.payload;
      if (p.length < 48) return this.drop('short handshake');
      const remote = p.subarray(0, 16);
      const want = createHmac('sha256', this.key).update(this.localNonce).digest();
      if (!timingSafeEqual(want, p.subarray(16, 48))) {
        console.error(`[tuya] ${this.info.name}: handshake HMAC mismatch (wrong local key?)`);
        this.drop('bad hmac');
        this.retryAt = now + ASLEEP_RETRY_MS;
        return;
      }
      this.send(CMD.NEG_FINISH, createHmac('sha256', this.key).update(remote).digest(), this.key);
      const xor = Buffer.from(this.localNonce.map((b, i) => b ^ remote[i]!));
      this.sessionKey = gcmEncrypt(this.key, this.localNonce.subarray(0, 12), xor).ct;
      this.sock?.setTimeout(0);
      this.keyWarned = false;
      this.send(CMD.DP_QUERY_NEW, Buffer.from('{}'));
      this.heartbeat = setInterval(() => this.send(CMD.HEART_BEAT, Buffer.from(JSON.stringify({ gwId: this.id, devId: this.id }))), HEARTBEAT_MS);
      return;
    }
    const dps = frameDps(f.payload);
    if (!dps) return;
    // Energy: one report per STATUS push. A query reply repeats the last
    // report's value, so it never books.
    const e = num(dps['108']);
    if (f.cmd === CMD.STATUS && e != null && now - this.reportAt >= MIN_REPORT_GAP_MS) {
      const wh = e / 100;
      if (wh >= 0 && wh <= MAX_REPORT_WH) this.pendingWh += wh;
      this.reportAt = now;
    }
    this.dps = { ...this.dps, ...dps };
    this.update(now);
  }

  private update(now: number): void {
    const v = (k: string, scale = 100) => (num(this.dps[k]) ?? 0) / scale;
    const acW = v('104') * v('105');
    // One input (both connectors), carrying the whole AC output.
    const channels: MicroinverterChannel[] = [{ powerW: Math.max(0, Math.round(acW)), lifetimeWh: null }];
    if (!this.info.reachable) {
      console.log(`[tuya] ${this.info.name} awake`);
      this.awakeSince = now;
    }
    const settled = this.awakeSince != null && now - this.awakeSince >= WAKE_GRACE_MS;
    const fault = num(this.dps['7']) ?? 0;
    const raw = Array.from({ length: 11 }, (_, b) => b).filter((b) => fault & (1 << b)).map((b) => `fault code ${b}`);
    const alarms = settled ? raw.filter((a) => this.lastFaults.has(a)) : [];
    this.lastFaults = new Set(raw);
    let outputOn = this.info.outputOn;
    const sw = this.dps['6'];
    if (typeof sw === 'boolean') {
      if (sw) outputOn = true;
      else if (settled && this.lastOn === false) outputOn = false;
      this.lastOn = sw;
    }
    const serial = typeof this.dps['111'] === 'string' && this.dps['111'] ? (this.dps['111'] as string) : this.info.id;
    this.info = {
      ...this.info,
      id: serial,
      reachable: true,
      powerW: Math.max(0, Math.round(acW)),
      channels,
      alarms,
      outputOn,
      updatedAt: now,
    };
  }
}
