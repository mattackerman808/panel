import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function loadDotEnv(): void {
  try {
    const path = join(process.cwd(), '.env');
    const text = readFileSync(path, 'utf8');
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = val;
    }
  } catch {
    // .env is optional
  }
}

loadDotEnv();

function bool(v: string | undefined, def = false): boolean {
  if (v === undefined) return def;
  return v === '1' || v.toLowerCase() === 'true' || v.toLowerCase() === 'yes';
}

function num(v: string | undefined, def: number): number {
  if (v === undefined) return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function list(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const mockEnv = bool(process.env.PANEL_MOCK, false);
const hasApiKey = !!process.env.UDM_API_KEY;
const hasUserPass = !!process.env.UDM_USERNAME && !!process.env.UDM_PASSWORD;
const hasHost = !!process.env.UDM_HOST;

const uiPages = list(process.env.PANEL_UI_PAGES);

export const config = {
  port: num(process.env.PORT, 4000),
  host: process.env.HOST ?? '0.0.0.0',
  mock: mockEnv || !hasHost || (!hasApiKey && !hasUserPass),
  ui: {
    // Shown in the top bar. Defaults to a neutral label so a fresh install
    // never shows someone else's site name.
    siteName: process.env.PANEL_SITE_NAME ?? 'Network',
    // Page rotation is a kiosk concern, but configuring it in panel.env keeps
    // the Pi's autostart URL plain. Null = the client's default order.
    pages: uiPages.length > 0 ? uiPages : null,
    dwellMs: num(process.env.PANEL_UI_DWELL_MS, 24_000),
    // A SPAN circuit (by name) that feeds the rack UPS. The energy kiosk
    // splits that circuit into the UPS's measured output and the rest —
    // useful when the circuit is an unmetered subpanel.
    upsCircuit: process.env.PANEL_UPS_CIRCUIT
      ? {
          name: process.env.PANEL_UPS_CIRCUIT,
          upsLabel: process.env.PANEL_UPS_CIRCUIT_LABEL ?? 'Server cabinet',
          restLabel: process.env.PANEL_UPS_CIRCUIT_REST ?? 'Everything else',
        }
      : null,
    // The SPAN circuit (by name) the plug-in microinverters feed into. SPAN
    // meters that circuit net of their output; the energy kiosk adds it
    // back there instead of leaving the circuit under-read.
    plugInSolarCircuit: process.env.PANEL_PLUGIN_SOLAR_CIRCUIT?.trim() || null,
  },
  udm: {
    host: process.env.UDM_HOST ?? '',
    apiKey: process.env.UDM_API_KEY ?? '',
    username: process.env.UDM_USERNAME ?? '',
    password: process.env.UDM_PASSWORD ?? '',
    site: process.env.UDM_SITE ?? 'default',
    insecureTls: bool(process.env.UDM_INSECURE_TLS, true),
  },
  // UPS power monitoring over SNMP (vendor-neutral RFC 1628 UPS-MIB, with
  // an APC PowerNet fallback). Disabled unless UPS_HOST is set. Runs
  // independently of the UDM subsystems — a UPS on a different subnet is
  // fine as long as the server can route to it.
  ups: {
    enabled: !!process.env.UPS_HOST,
    host: process.env.UPS_HOST ?? '',
    community: process.env.UPS_SNMP_COMMUNITY ?? 'public',
    port: num(process.env.UPS_SNMP_PORT, 161),
  },
  // Tesla Powerwall over the gateway's local HTTPS API (customer login).
  // Disabled unless POWERWALL_HOST is set. POWERWALL_PASSWORD is the
  // customer password — on a Powerwall 3, the last 5 characters of the
  // password printed on the unit's label. The gateway's TLS cert is
  // self-signed, hence the insecure-TLS default.
  powerwall: {
    enabled: !!process.env.POWERWALL_HOST,
    host: process.env.POWERWALL_HOST ?? '',
    email: process.env.POWERWALL_EMAIL ?? 'panel@localhost',
    password: process.env.POWERWALL_PASSWORD ?? '',
    insecureTls: bool(process.env.POWERWALL_INSECURE_TLS, true),
    // Name shown on the energy kiosk's top bar.
    siteName: process.env.PANEL_ENERGY_SITE_NAME ?? process.env.PANEL_SITE_NAME ?? 'Home',
  },
  // Plug-in microinverters (APsystems EZ1) over their local HTTP API on
  // :8050 — enable "Local Mode" (Continuous) in the AP EasyPower app over a
  // Bluetooth Direct Connection first. Comma-separated hosts; optional
  // APSYSTEMS_NAMES labels them in the same order. No auth.
  apsystems: {
    enabled: list(process.env.APSYSTEMS_HOSTS).length > 0,
    hosts: list(process.env.APSYSTEMS_HOSTS),
    names: list(process.env.APSYSTEMS_NAMES),
    port: num(process.env.APSYSTEMS_PORT, 8050),
  },
  // Tuya-module plug-in microinverters (e.g. SMI800W in Smart Life) over
  // Tuya's local protocol 3.5 on :6668. Comma lists in the same order: the
  // host (give it a DHCP reservation), the Tuya device id, the local key
  // (from `tinytuya wizard`; write it as hex:<32 hex digits> — raw keys hold
  // punctuation, commas included), and optional names. Read-only.
  tuyaInverters: {
    hosts: list(process.env.TUYA_INVERTER_HOSTS),
    ids: list(process.env.TUYA_INVERTER_IDS),
    keys: list(process.env.TUYA_INVERTER_KEYS),
    names: list(process.env.TUYA_INVERTER_NAMES),
    // Panels on each unit (its connectors feed one input, so the data
    // can't count them). Optional.
    panels: list(process.env.TUYA_INVERTER_PANELS).map((s) => Number(s)),
  },
  // A CT submeter (Refoss EM16P) inside one SPAN circuit, over its local
  // JSON-RPC API on :80 (no auth unless enabled in the Refoss app). Clamps
  // are named as printed on the unit: A1–A6 measure against voltage input A,
  // B1–B6 against B, C1–C6 against C (or channel numbers 1–18). Circuits are
  // `Name=A3+B3@40` (a 240 V load is one clamp per leg; @ = breaker amps),
  // comma separated. REFOSS_MAIN names the feed's clamps. Read-only.
  submeter: {
    enabled: !!process.env.REFOSS_HOST,
    host: process.env.REFOSS_HOST ?? '',
    name: process.env.REFOSS_NAME?.trim() || 'Subpanel',
    // The SPAN circuit it sits in; defaults to the UPS circuit (the rack's
    // subpanel is the reason to have one).
    spanCircuit: process.env.REFOSS_SPAN_CIRCUIT?.trim() || process.env.PANEL_UPS_CIRCUIT?.trim() || null,
    main: process.env.REFOSS_MAIN?.trim() || null,
    circuits: list(process.env.REFOSS_CIRCUITS),
    upsCircuit: process.env.REFOSS_UPS_CIRCUIT?.trim() || null,
    plugInCircuit: process.env.REFOSS_PLUGIN_CIRCUIT?.trim() || null,
  },
  // SPAN smart panel over its local v2 API. Disabled unless SPAN_HOST is
  // set. SPAN_PASSPHRASE comes from the SPAN Home app (On-premise settings
  // → Local network) and is the panel's MQTT broker password; the server
  // streams the panel's eBus tree with it. Personal, non-commercial,
  // LAN-only use per SPAN's terms.
  span: {
    enabled: !!process.env.SPAN_HOST,
    host: process.env.SPAN_HOST ?? '',
    passphrase: process.env.SPAN_PASSPHRASE ?? '',
    // MQTT client id prefix (the broker wants one per connection).
    clientName: process.env.SPAN_CLIENT_NAME ?? 'panel',
  },
  snmp: {
    community: process.env.UDM_SNMP_COMMUNITY ?? 'public',
    port: num(process.env.UDM_SNMP_PORT, 161),
    wanIfIndexes: list(process.env.UDM_WAN_IFINDEXES)
      .map((s) => Number.parseInt(s, 10))
      .filter((n) => Number.isFinite(n) && n > 0),
    wanLabels: list(process.env.UDM_WAN_LABELS),
    // Optional plan/link speeds per WAN in Mbps (same order as the WANs).
    // Used for utilization displays when SNMP ifHighSpeed is unreliable.
    wanSpeedsMbps: list(process.env.UDM_WAN_SPEEDS)
      .map((s) => Number.parseFloat(s))
      .map((n) => (Number.isFinite(n) && n > 0 ? n : 0)),
  },
  poll: {
    wanMs: num(process.env.PANEL_POLL_WAN_MS, 2000),
    // UDM controller caches /stat/sta responses for ~30s, so polling at
    // exactly 30s races the cache and yields zero deltas. 60s gives the
    // cache room to refresh; per-client rates become a 60s rolling avg.
    clientsMs: num(process.env.PANEL_POLL_CLIENTS_MS, 60000),
    dpiMs: num(process.env.PANEL_POLL_DPI_MS, 60000),
    udmInfoMs: num(process.env.PANEL_POLL_UDM_MS, 15000),
    // UPS SNMP is cheap and the interesting events (load spikes, transfer
    // to battery) are fast, so poll at 5s. The UPS agent is on a separate
    // host from the UDM, so this cadence is independent of the WAN tick.
    upsMs: num(process.env.PANEL_POLL_UPS_MS, 5000),
    // The gateway refreshes its meters about once a second; 5s keeps the
    // flow figures lively without leaning on a small embedded web server.
    powerwallMs: num(process.env.PANEL_POLL_POWERWALL_MS, 5000),
    // The EZ1 answers in 0.6–2 s over Wi-Fi and only refreshes its figures
    // every few seconds; 10s, one request at a time, is plenty.
    apsystemsMs: num(process.env.PANEL_POLL_APSYSTEMS_MS, 10000),
    // The EM16P refreshes its readings every second and answers in ~50 ms.
    submeterMs: num(process.env.PANEL_POLL_SUBMETER_MS, 5000),
    // How often to re-attempt a subsystem that came up dead. The Pi can
    // start panel.service before eth0 has an address, which used to leave
    // the poller WAN-less (and every chart blank) until a manual restart.
    recoveryMs: num(process.env.PANEL_POLL_RECOVERY_MS, 30000),
  },
  history: {
    // WAN throughput samples kept per WAN (2s tick → 450 = 15 minutes),
    // which is the window the overview chart draws.
    maxSamples: num(process.env.PANEL_HISTORY_SAMPLES, 450),
    // Device / gateway / UPS samples (15s cadence → 240 = 1 hour).
    deviceSamples: num(process.env.PANEL_HISTORY_DEVICE_SAMPLES, 240),
  },
  webDistPath: process.env.PANEL_WEB_DIST ?? '../web/build',
};

export type Config = typeof config;
