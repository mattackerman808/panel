<script lang="ts">
  import type { PowerwallInfo, SubmeterInfo, UpsInfo } from '$lib/types';
  import { submeterRows } from '$lib/derive';
  import { formatW, kwh, num, relativeTime } from '$lib/format';
  import Panel from './Panel.svelte';
  import Meter from './Meter.svelte';

  /** A subpanel split by its CT submeter: each clamped circuit with live
   *  draw, today's energy and how hard its breaker is working (the busiest
   *  clamp against the breaker rating), then whatever the main clamps carry
   *  that no circuit clamp sees. The feed's legs sit on top. */
  type Props = { sub: SubmeterInfo; ups: UpsInfo | null; pw: PowerwallInfo | null };
  let { sub, ups, pw }: Props = $props();

  const rows = $derived(submeterRows(sub, { ups, pw }));
  const legs = $derived(sub.main?.currentA ?? []);
  const feedA = $derived(sub.main?.ratingA ?? null);
  const f = (w: number) => formatW(w);
  const load = (a: number | null, rating: number | null) => (a != null && rating ? (a / rating) * 100 : null);
</script>

<Panel title={sub.name} tone={sub.reachable ? 'none' : 'warn'}>
  {#snippet meta()}
    <span>{sub.model ?? 'submeter'}{sub.spanCircuit ? ` in ${sub.spanCircuit}` : ''}</span>
    <span>{sub.reachable && sub.updatedAt != null ? `updated ${relativeTime(sub.updatedAt)}` : 'not answering'}</span>
  {/snippet}
  {#if !sub.reachable && sub.updatedAt == null}
    <div class="empty">Waiting for the meter</div>
  {:else}
    <div class="sub" class:stale={!sub.reachable}>
      {#if sub.main}
        <div class="legs">
          {#each legs as a, i (i)}
            <div class="leg">
              <span class="leg-name">L{i + 1}</span>
              <Meter value={load(a, feedA)} warn={80} crit={90} height={5} />
              <span class="leg-a mono">{num(a, 1)} A</span>
            </div>
          {/each}
          <div class="feed">
            <span class="feed-v">{f(sub.main.powerW).value}<span class="u">{f(sub.main.powerW).unit}</span></span>
            <span class="feed-sub">{feedA ? `${feedA} A feed` : 'feed'}</span>
          </div>
        </div>
      {/if}
      <ul class="rows">
        {#each rows as r (r.key)}
          {@const pct = load(r.peakA, r.ratingA)}
          <li class:dim={!r.active} class:unmetered={r.kind === 'unmetered'}>
            <div class="text">
              <div class="label-row">
                <span class="label truncate">{r.name}</span>
                <span class="detail truncate">
                  {#if r.parts}
                    {r.parts.map((p) => `${p.label} ${f(p.watts).value} ${f(p.watts).unit}${p.measured ? '' : ' (est.)'}`).join(' · ')}
                  {:else if r.kind === 'unmetered'}
                    main minus circuits
                  {:else if r.peakA != null && r.ratingA}
                    {num(r.peakA, 1)} of {r.ratingA} A
                  {/if}
                </span>
              </div>
              {#if r.kind === 'circuit'}
                <div class="track">
                  <span class="fill" class:warn={pct != null && pct >= 80} style="width: {Math.min(100, pct ?? 0)}%"></span>
                </div>
              {/if}
            </div>
            <span class="w num">{f(r.watts).value}<span class="u">{f(r.watts).unit}</span></span>
            <span class="kwh num">{r.todayWh != null ? kwh(r.todayWh) : '—'}</span>
          </li>
        {/each}
      </ul>
    </div>
  {/if}
</Panel>

<style>
  .sub {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-width: 0;
  }
  .sub.stale {
    opacity: 0.55;
  }
  .legs {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
    gap: 0 1rem;
    align-items: center;
  }
  .leg {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    gap: 0.5rem;
    align-items: center;
    font-size: 0.8rem;
  }
  .leg-name {
    color: var(--ink-3);
    font-weight: 600;
    letter-spacing: 0.06em;
  }
  .leg-a {
    color: var(--ink-2);
    font-size: 0.78rem;
  }
  .feed {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    line-height: 1.1;
  }
  .feed-v {
    font-family: var(--font-display);
    font-size: 1.35rem;
    color: var(--ink);
    font-variant-numeric: tabular-nums;
  }
  .feed-sub {
    font-size: 0.7rem;
    color: var(--ink-3);
  }
  .u {
    font-family: var(--font-ui);
    font-size: 0.7rem;
    color: var(--ink-3);
    margin-left: 0.2em;
  }
  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
  }
  li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 4.2rem 4.6rem;
    gap: 0 0.7rem;
    align-items: center;
    min-width: 0;
  }
  .text {
    display: flex;
    flex-direction: column;
    gap: 0.28rem;
    min-width: 0;
  }
  .label-row {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
    min-width: 0;
    font-size: 0.84rem;
  }
  .label {
    font-weight: 600;
    color: var(--ink);
    flex: 0 1 auto;
    min-width: 0;
  }
  .detail {
    font-size: 0.72rem;
    color: var(--ink-3);
    flex: 1 1 0;
    min-width: 0;
  }
  .track {
    height: 4px;
    border-radius: 2px;
    background: var(--home-soft);
    overflow: hidden;
  }
  .fill {
    display: block;
    height: 100%;
    background: var(--home);
    border-radius: 2px;
    transition: width 600ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .fill.warn {
    background: var(--warn);
  }
  .num {
    font-family: var(--font-display);
    font-variant-numeric: tabular-nums;
    text-align: right;
    color: var(--ink);
  }
  .w {
    font-size: 1.05rem;
  }
  .kwh {
    font-size: 0.8rem;
    color: var(--ink-2);
  }
  li.dim .label,
  li.dim .w {
    color: var(--ink-3);
  }
  li.unmetered .label {
    font-weight: 500;
    color: var(--ink-2);
  }
  .empty {
    color: var(--ink-3);
    font-size: 0.85rem;
  }
  @media (prefers-reduced-motion: reduce) {
    .fill {
      transition: none;
    }
  }
</style>
