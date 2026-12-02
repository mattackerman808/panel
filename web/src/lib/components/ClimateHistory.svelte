<script lang="ts">
  import EnergyChart from './EnergyChart.svelte';
  import type { ThermostatHistoryPoint } from '$lib/types';

  let { points, from, to, unit }: {
    points: ThermostatHistoryPoint[];
    from: number;
    to: number;
    unit: string | null;
  } = $props();

  function inUnit(value: number | null, source: string | null, target: string): number | null {
    if (value == null || source == null || source === target) return value;
    if (source === '°C' && target === '°F') return value * 9 / 5 + 32;
    if (source === '°F' && target === '°C') return (value - 32) * 5 / 9;
    return null;
  }

  function bounds(values: Array<number | null>, padding: number, limits?: [number, number]) {
    let low = Infinity;
    let high = -Infinity;
    for (const value of values) {
      if (value == null) continue;
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    if (!Number.isFinite(low)) return undefined;
    return {
      min: Math.max(limits?.[0] ?? -Infinity, Math.floor(low - padding)),
      max: Math.min(limits?.[1] ?? Infinity, Math.ceil(high + padding)),
    };
  }

  const temperatureUnit = $derived(unit ?? points.findLast((p) => p.unit != null)?.unit ?? '');
  const plotPoints = $derived.by(() => {
    const last = points.at(-1);
    return last && last.ts < to ? [...points, { ...last, ts: to }] : points;
  });
  const times = $derived(plotPoints.map((p) => p.ts));
  const temperatureSeries = $derived(([
    { key: 'temperature', label: 'Indoor', color: 'var(--rx)', area: true },
    { key: 'target', label: 'Target', color: 'var(--tx)', area: false },
    { key: 'targetLow', label: 'Heat target', color: 'var(--tx)', area: false },
    { key: 'targetHigh', label: 'Cool target', color: 'var(--home)', area: false },
  ] as const).map((series) => ({
    ...series,
    values: plotPoints.map((p) => inUnit(p[series.key], p.unit, temperatureUnit)),
  })).filter(({ values }) => values.some((value) => value != null)));
  const tempRange = $derived(bounds(temperatureSeries.flatMap((s) => s.values), temperatureUnit === '°F' ? 2 : 1));
  const humidityValues = $derived(plotPoints.map(({ humidity }) =>
    humidity != null && humidity >= 0 && humidity <= 100 ? humidity : null,
  ));
  const humidityRange = $derived(bounds(humidityValues, 4, [0, 100]));

  const activity = $derived.by(() => {
    const spans: Array<{ action: string | null; start: number; end: number }> = [];
    for (let i = 0; i < points.length; i++) {
      const point = points[i]!;
      const end = points[i + 1]?.ts ?? to;
      if (end <= point.ts) continue;
      const last = spans.at(-1);
      if (last && last.action === point.action && last.end === point.ts) last.end = end;
      else spans.push({ action: point.action, start: point.ts, end });
    }
    return spans;
  });

  const actions = $derived([...new Set(activity.map((span) => span.action).filter((action): action is string => action !== null))]);

  function actionLabel(action: string | null): string {
    if (action == null) return 'Unavailable';
    if (action === 'fan') return 'Fan only';
    return action.charAt(0).toUpperCase() + action.slice(1);
  }

  function actionColor(action: string | null): string {
    switch (action) {
      case 'heating': return 'var(--tx)';
      case 'cooling': return 'var(--rx)';
      case 'fan': return 'var(--accent)';
      case 'idle':
      case 'off': return 'var(--ink-3)';
      default: return 'var(--line-strong)';
    }
  }

  const shortTime = (ts: number) => new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
</script>

<section class="history" aria-label="Thermostat history">
  <div class="history-heading">
    <h3 class="eyebrow">Last 24 hours</h3>
    <span>Home Assistant history</span>
  </div>
  {#if tempRange || humidityRange}
    <div class="plots">
      {#if tempRange}
        <div class="plot">
          <h4>Temperature</h4>
          <div class="graph">
            <EnergyChart ts={times} series={temperatureSeries} unit={temperatureUnit} now={to} windowMs={to - from} {...tempRange} stepped />
          </div>
          <div class="legend">
            {#each temperatureSeries as s (s.key)}
              <span><i class="swatch" style:background={s.color}></i>{s.label}</span>
            {/each}
          </div>
        </div>
      {/if}
      {#if humidityRange}
        <div class="plot">
          <h4>Indoor humidity</h4>
          <div class="graph">
            <EnergyChart ts={times} series={[{ key: 'humidity', label: 'Indoor humidity', color: 'var(--accent)', values: humidityValues }]} unit="%" now={to} windowMs={to - from} {...humidityRange} stepped />
          </div>
        </div>
      {/if}
    </div>
  {/if}
  {#if actions.length > 0}
    <div class="plot equipment">
      <h4>Equipment activity</h4>
      <div class="timeline" role="img" aria-label={`Equipment activity over the last 24 hours: ${actions.map(actionLabel).join(', ')}`}>
        {#each activity as span (span.start)}
          <div class="segment" style:left={`${(span.start - from) / (to - from) * 100}%`}
            style:width={`${(span.end - span.start) / (to - from) * 100}%`}
            style:background={actionColor(span.action)}
            title={`${actionLabel(span.action)} · ${shortTime(span.start)}–${shortTime(span.end)}`}></div>
        {/each}
      </div>
      <div class="timeline-labels"><span>{shortTime(from)} · 24h ago</span><span>{shortTime(to)}</span></div>
      <div class="legend">
        {#each actions as action (action)}
          <span><i class="swatch" style:background={actionColor(action)}></i>{actionLabel(action)}</span>
        {/each}
      </div>
    </div>
  {/if}
  {#if !tempRange && !humidityRange && actions.length === 0}
    <p>No history has been recorded for this thermostat yet.</p>
  {/if}
</section>

<style>
  .history { margin-top: 1.25rem; display: grid; gap: .65rem; }
  .history-heading { display: flex; align-items: baseline; justify-content: space-between; gap: .5rem; }
  h3, h4, p { margin: 0; }
  h4 { color: var(--ink-2); font-size: .85rem; font-weight: 600; }
  .history-heading span, .legend, p { color: var(--ink-3); font-size: .75rem; }
  .plots { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 17rem), 1fr)); gap: .65rem; }
  .plot { min-width: 0; padding: .65rem .75rem; border: 1px solid var(--line); border-radius: .5rem; }
  .graph { height: 10rem; }
  .legend { display: flex; flex-wrap: wrap; gap: .25rem .9rem; }
  .legend span { display: inline-flex; align-items: center; gap: .35rem; }
  .equipment { display: grid; gap: .45rem; }
  .timeline { position: relative; overflow: hidden; height: .8rem; background: var(--line); border-radius: .2rem; }
  .segment { position: absolute; top: 0; height: 100%; }
  .timeline-labels { display: flex; justify-content: space-between; gap: .5rem; color: var(--ink-3); font: .65rem var(--font-mono); }
</style>
