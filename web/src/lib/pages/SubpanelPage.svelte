<script lang="ts">
  import { panel } from '$lib/store.svelte';
  import { untrack } from 'svelte';
  import { submeterRows, submeterSources, unclampedW } from '$lib/derive';
  import { formatW, kwh, num, relativeTime } from '$lib/format';
  import type { RankedRow } from '$lib/ui';
  import Panel from '$lib/components/Panel.svelte';
  import Stat from '$lib/components/Stat.svelte';
  import Meter from '$lib/components/Meter.svelte';
  import RankedBars from '$lib/components/RankedBars.svelte';
  import CircuitFlow from '$lib/components/CircuitFlow.svelte';
  import CircuitList from '$lib/components/CircuitList.svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { COMPACT_QUERY } from '$lib/ui';

  /** The Circuits page's flow, one level down: a subpanel that SPAN sees as
   *  a single breaker, split by its CT submeter. Its feed from SPAN (and
   *  plug-in solar, where it enters through one of its circuits) runs into
   *  the subpanel and out to a card per clamped circuit, plus whatever the
   *  feed carries that no clamp sees. Side column: today's energy by
   *  circuit, and the feed's legs. */
  let { active = true }: { active?: boolean } = $props();
  const compact = new MediaQuery(COMPACT_QUERY, false);

  const sub = $derived(panel.submeter);
  // "Not clamped" from a 30 s running average (six readings): single
  // readings swing by tens of watts as the clamps disagree.
  const SMOOTH_N = 6;
  let rests = $state<number[]>([]);
  let seenAt: number | null = null;
  $effect(() => {
    const s = panel.submeter;
    const r = s ? unclampedW(s) : null;
    if (!s || r == null || s.updatedAt == null || s.updatedAt === seenAt) return;
    seenAt = s.updatedAt;
    rests = [...untrack(() => rests).slice(1 - SMOOTH_N), r];
  });
  const smoothed = $derived(rests.length ? rests.reduce((a, b) => a + b, 0) / rests.length : undefined);
  const rows = $derived(sub ? submeterRows(sub, { ups: panel.ups, pw: panel.powerwall, unclampedW: smoothed }) : []);
  const sources = $derived(sub ? submeterSources(sub, panel.powerwall) : []);
  const today = $derived<RankedRow[]>(
    rows
      .filter((r): r is typeof r & { todayWh: number } => r.todayWh != null && r.todayWh > 0)
      .sort((a, b) => b.todayWh - a.todayWh)
      .map((r) => ({ id: r.key, label: r.name, value: r.todayWh, text: kwh(r.todayWh).replace(' kWh', ''), unit: 'kWh' })),
  );
  const feedA = $derived(sub?.main?.ratingA ?? null);
  const legs = $derived(sub?.main?.currentA ?? []);
  const legTone = (a: number | null) => {
    if (a == null || !feedA) return 'ok' as const;
    return a / feedA >= 0.9 ? ('crit' as const) : a / feedA >= 0.8 ? ('warn' as const) : ('ok' as const);
  };
  // The UPS's outlet draws more than the UPS delivers: conversion loss plus
  // anything else on that circuit.
  const upsGap = $derived.by(() => {
    const ups = panel.ups;
    const outlet = sub?.upsCircuit ? sub.circuits.find((c) => c.name.trim().toLowerCase() === sub.upsCircuit!.trim().toLowerCase()) : null;
    if (!outlet || !ups?.reachable || ups.outputPowerW == null) return null;
    return { outletW: outlet.powerW, upsW: ups.outputPowerW, gapW: Math.max(0, outlet.powerW - ups.outputPowerW) };
  });
  const f = (w: number) => formatW(w);
</script>

{#if !sub}
  <div class="single" data-active={active}>
    <Panel title="Subpanel" tone="warn">
      <div class="empty"><strong>Waiting for the submeter</strong>No reading from the CT meter yet</div>
    </Panel>
  </div>
{:else}
  <div class="subpanel" data-active={active}>
    <Panel title={sub.name} tone={sub.reachable ? 'none' : 'warn'} class="flow-panel">
      {#snippet meta()}
        <span>{sub.model ?? 'CT meter'}{sub.spanCircuit ? ` in the ${sub.spanCircuit} circuit` : ''}</span>
        <span>{sub.reachable && sub.updatedAt != null ? `updated ${relativeTime(sub.updatedAt)}` : 'meter not answering'}</span>
      {/snippet}
      {#if compact.current}
        <CircuitList pw={panel.powerwall} {rows} {sources} hubLabel={sub.name} {active} />
      {:else}
        <CircuitFlow pw={panel.powerwall} {rows} {sources} hubLabel={sub.name} {active} />
      {/if}
    </Panel>

    <Panel title="Today by circuit">
      {#snippet meta()}<span>since midnight</span>{/snippet}
      {#if today.length}
        <RankedBars rows={today} color="var(--home)" />
      {:else}
        <div class="empty">Circuit totals start after the first readings</div>
      {/if}
    </Panel>

    <Panel title="Feed">
      {#snippet meta()}<span>{feedA ? `${feedA} A breaker` : 'main clamps'}</span>{/snippet}
      <div class="feed">
        {#each legs as a, i (i)}
          <Stat label="Leg L{i + 1}" value={num(a, 1)} unit="A" sub={sub.voltageV[i] != null ? `${num(sub.voltageV[i], 1)} V` : ''}>
            <Meter value={feedA ? (a / feedA) * 100 : null} tone={legTone(a)} />
          </Stat>
        {/each}
        {#if sub.main}
          {@const fw = f(sub.main.powerW)}
          <Stat label="Feed" value={fw.value} unit={fw.unit} sub={sub.main.powerW < 0 ? 'back to SPAN' : 'from SPAN'} />
        {/if}
        {#if upsGap}
          {@const g = f(upsGap.gapW)}
          <Stat label="UPS outlet gap" value={g.value} unit={g.unit} sub="outlet {f(upsGap.outletW).value} {f(upsGap.outletW).unit} · UPS {f(upsGap.upsW).value} {f(upsGap.upsW).unit}" />
        {/if}
      </div>
    </Panel>
  </div>
{/if}

<style>
  .single {
    height: 100%;
    display: grid;
  }
  .subpanel {
    display: grid;
    grid-template-columns: minmax(0, 2.4fr) minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr) auto;
    gap: 1rem;
    height: 100%;
    min-height: 0;
  }
  .subpanel > :global(.flow-panel) {
    grid-row: 1 / 3;
  }
  .feed {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.9rem 1.2rem;
    padding: 0.2rem 0 0.4rem;
  }
  /* Compact (COMPACT_QUERY): one column; CircuitList replaces the flow
     diagram and sizes itself. */
  @media (max-width: 900px), (max-height: 500px) {
    .subpanel {
      display: flex;
      flex-direction: column;
      height: auto;
    }
  }
</style>
