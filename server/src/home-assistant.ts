import { config } from './config.js';
import { store } from './store.js';
import type { HomeAssistantInfo, ThermostatInfo } from './types.js';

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

export function startHomeAssistant(): void {
  const { url, token, climateEntities } = config.homeAssistant;
  if (!url || !token) return;
  let base: URL;
  try {
    base = new URL(url);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error();
  } catch {
    console.error('[home-assistant] invalid HA_URL');
    return;
  }
  let info: HomeAssistantInfo = { status: 'connecting', updatedAt: null, thermostats: [] };
  store.setHomeAssistant(info);
  const ids = [...new Set(climateEntities)].filter((id) => /^climate\.[a-z0-9_]+$/.test(id));
  const read = (path: string) => fetch(new URL(path, base.href.replace(/\/?$/, '/')), {
    headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  const poll = async (): Promise<void> => {
    try {
      // Fetch only configured entities and never follow a redirect with credentials.
      const [settings, ...states] = await Promise.all([
        read('api/config'),
        ...ids.map((id) => read(`api/states/${id}`)),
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
