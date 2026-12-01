import { config } from './config.js';
import { store } from './store.js';
import type { HomeAssistantHistory, HomeAssistantInfo, ThermostatHistoryPoint, ThermostatInfo } from './types.js';

const number = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;
const string = (v: unknown): string | null => typeof v === 'string' ? v : null;
export function thermostat(raw: unknown, unit: string | null = null): ThermostatInfo {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid entity');
  const e = raw as Record<string, unknown>;
  if (typeof e.entity_id !== 'string' || !e.entity_id.startsWith('climate.') || typeof e.state !== 'string') throw new Error('Invalid climate entity');
  const a = (e.attributes && typeof e.attributes === 'object' ? e.attributes : {}) as Record<string, unknown>;
  const available = !['unavailable', 'unknown'].includes(e.state);
  return {
    id: e.entity_id, name: string(a.friendly_name) ?? e.entity_id, state: e.state,
    action: available ? string(a.hvac_action) : null,
    temperature: available ? number(a.current_temperature) : null,
    target: available ? number(a.temperature) : null,
    targetLow: available ? number(a.target_temp_low) : null,
    targetHigh: available ? number(a.target_temp_high) : null,
    humidity: available ? number(a.current_humidity) : null,
    unit: string(a.temperature_unit) ?? unit, updatedAt: string(e.last_updated),
  };
}

const ids = [...new Set(config.homeAssistant.climateEntities)].filter((id) => /^climate\.[a-z0-9_]+$/.test(id));

function makeReader(): ((path: string) => Promise<Response>) | null {
  const { url, token } = config.homeAssistant;
  if (!url || !token) return null;
  try {
    const base = new URL(url);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error();
    return (path) => fetch(new URL(path, base.href.replace(/\/?$/, '/')), {
      headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(8000),
    });
  } catch {
    console.error('[home-assistant] invalid HA_URL');
    return null;
  }
}

const read = makeReader();

export function startHomeAssistant(): void {
  if (!read) return;
  const request = read;
  let info: HomeAssistantInfo = { status: 'connecting', updatedAt: null, thermostats: [] };
  store.setHomeAssistant(info);
  const poll = async (): Promise<void> => {
    try {
      // Fetch only configured entities and never follow a redirect with credentials.
      const [settings, ...states] = await Promise.all([
        request('api/config'),
        ...ids.map((id) => request(`api/states/${id}`)),
      ]);
      const unauthorized = [settings, ...states].some(({ status }) => status === 401 || status === 403);
      if (unauthorized || !settings.ok || states.some((res) => !res.ok && res.status !== 404)) {
        info = { ...info, status: unauthorized ? 'unauthorized' : 'unreachable', thermostats: [] };
      } else {
        const system = await settings.json() as { unit_system?: { temperature?: unknown } };
        const unit = string(system?.unit_system?.temperature);
        const thermostats = await Promise.all(states.map(async (response, index) => {
          if (response.status === 404) return null;
          const reading = thermostat(await response.json(), unit);
          if (reading.id !== ids[index]) throw new Error('Unexpected climate entity');
          return reading;
        }));
        info = { status: 'online', updatedAt: Date.now(), thermostats: thermostats.filter((reading) => reading !== null) };
      }
    } catch {
      info = { ...info, status: 'unreachable', thermostats: [] };
    }
    store.setHomeAssistant(info);
    setTimeout(() => void poll(), 15_000);
  };
  void poll();
}

const HISTORY_WINDOW_MS = 24 * 60 * 60_000;
const HISTORY_CACHE_MS = 60_000;
let cachedHistory: HomeAssistantHistory | null = null;
let pendingHistory: Promise<HomeAssistantHistory> | null = null;

export function thermostatHistory(raw: unknown, allowedIds: readonly string[], from: number, to: number): HomeAssistantHistory {
  if (!Array.isArray(raw)) throw new Error('Invalid history');
  const entities: HomeAssistantHistory['entities'] = Object.fromEntries(allowedIds.map((id) => [id, []]));
  for (const group of raw) {
    if (!Array.isArray(group)) throw new Error('Invalid entity history');
    for (const row of group) {
      if (!row || !Object.hasOwn(entities, row.entity_id)) continue;
      const reading = thermostat(row);
      // Attribute-only changes (temperature, humidity, equipment) use last_updated.
      const ts = Date.parse(reading.updatedAt ?? string(row.last_changed) ?? '');
      if (!Number.isFinite(ts) || ts > to) continue;
      const { temperature, target, targetLow, targetHigh, humidity, action, unit } = reading;
      entities[reading.id]!.push({ ts, temperature, target, targetLow, targetHigh, humidity, action, unit });
    }
  }
  for (const [id, points] of Object.entries(entities)) {
    points.sort((a, b) => a.ts - b.ts);
    const compact: ThermostatHistoryPoint[] = [];
    for (const point of points) {
      const ts = Math.max(from, point.ts);
      // The recorder may supply a pre-window state as the opening value.
      if (compact.at(-1)?.ts === ts) compact.pop();
      const prev = compact.at(-1);
      if (prev && prev.temperature === point.temperature && prev.target === point.target &&
        prev.targetLow === point.targetLow && prev.targetHigh === point.targetHigh &&
        prev.humidity === point.humidity && prev.action === point.action && prev.unit === point.unit) continue;
      compact.push({ ...point, ts });
    }
    entities[id] = compact;
  }
  return { from, to, entities };
}

export async function getHomeAssistantHistory(): Promise<HomeAssistantHistory | null> {
  if (!read || ids.length === 0) return null;
  if (cachedHistory && Date.now() - cachedHistory.to < HISTORY_CACHE_MS) return cachedHistory;
  if (!pendingHistory) {
    const to = Date.now();
    const from = to - HISTORY_WINDOW_MS;
    const query = new URLSearchParams({
      filter_entity_id: ids.join(','),
      end_time: new Date(to).toISOString(),
      significant_changes_only: '0',
    });
    pendingHistory = read(`api/history/period/${encodeURIComponent(new Date(from).toISOString())}?${query}`)
      .then(async (response) => {
        if (!response.ok) throw new Error('Home Assistant history unavailable');
        return cachedHistory = thermostatHistory(await response.json(), ids, from, to);
      })
      .finally(() => { pendingHistory = null; });
  }
  return pendingHistory;
}
