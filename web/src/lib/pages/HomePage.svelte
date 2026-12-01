<script lang="ts">
  import { panel } from '$lib/store.svelte';
  import Panel from '$lib/components/Panel.svelte';
  import Stat from '$lib/components/Stat.svelte';
  import ClimateHistory from '$lib/components/ClimateHistory.svelte';
  import type { HomeAssistantHistory } from '$lib/types';
  let { active = false, detail = false }: { active?: boolean; detail?: boolean } = $props();
  const ha = $derived(panel.homeAssistant);
  const connected = $derived(panel.connection === 'open' && ha.status === 'online');
  const status = $derived(panel.connection !== 'open' ? 'Dashboard disconnected' : ({ unconfigured: 'Setup required', connecting: 'Connecting', online: 'Connected', unauthorized: 'Authentication required', unreachable: 'Connection lost' })[ha.status]);
  let history = $state.raw<HomeAssistantHistory | null>(null);
  let historyFailed = $state(false);

  $effect(() => {
    if (!detail || !active || !connected) return;
    const controller = new AbortController();
    async function refreshHistory() {
      try {
        const reply = await fetch('/api/home-assistant/history', { signal: controller.signal });
        if (!reply.ok) throw new Error('History unavailable');
        const payload: HomeAssistantHistory = await reply.json();
        if (controller.signal.aborted) return;
        history = payload;
        historyFailed = false;
      } catch {
        if (!controller.signal.aborted) historyFailed = true;
      }
    }
    void refreshHistory();
    const refresh = setInterval(() => void refreshHistory(), 60_000);
    return () => {
      controller.abort();
      clearInterval(refresh);
    };
  });

  const display = (n: number | null) => n == null ? '—' : n.toLocaleString(undefined, { maximumFractionDigits: 1 });
</script>

<div class="home-page" aria-label={detail ? 'Ecobee detail' : 'Home summary'}>
  <Panel title={detail ? 'Ecobee · Climate' : 'Home · Summary'} tone={connected ? 'ok' : 'warn'}>
    <div class="summary">
      <Stat label="Home Assistant" value={status} size="lg" />
      <Stat label="Thermostats" value={connected ? String(ha.thermostats.length) : '—'} sub="Selected climate entities" />
      <Stat label="Last received" value={ha.updatedAt ? new Date(ha.updatedAt).toLocaleTimeString() : '—'} sub="Refreshes every 15 seconds" />
    </div>
  </Panel>
  {#if !connected}
    <Panel title="Waiting for Home Assistant" tone="warn">
      <p>{ha.status === 'unconfigured' ? 'Configure the Home Assistant connection on the panel server to begin.' : ha.status === 'unauthorized' ? 'Check the Home Assistant access token on the panel server.' : 'Readings will return when the connection recovers.'}</p>
      <p class="muted">Ecobee pairing is managed in Home Assistant. No thermostat controls are enabled here.</p>
    </Panel>
  {:else if ha.thermostats.length === 0}
    <Panel title="No selected thermostats" tone="off">
      <p>Pair Ecobee with Home Assistant, then select its climate entity in the panel server configuration.</p>
      <p class="muted">Discovery alone does not provide temperature readings. Pairing requires the owner’s on-device code.</p>
    </Panel>
  {:else}
    <div class="thermostats">
      {#each ha.thermostats as t (t.id)}
        {@const available = !['unavailable', 'unknown'].includes(t.state)}
        <Panel title={t.name} tone={available ? 'ok' : 'warn'}>
          <div class="readings">
            <Stat label="Indoor" value={display(t.temperature)} unit={t.unit ?? ''} size="xl" sub={available ? (t.action ?? t.state) : 'Unavailable'} />
            <Stat label="Target" value={t.target != null ? display(t.target) : t.targetLow != null || t.targetHigh != null ? `${display(t.targetLow)} – ${display(t.targetHigh)}` : '—'} unit={t.unit ?? ''} size="lg" />
            <Stat label="Humidity" value={display(t.humidity)} unit="%" size="lg" />
          </div>
          {#if detail}
            {#if history}
              <ClimateHistory points={history.entities[t.id] ?? []} from={history.from} to={history.to} unit={t.unit} />
              {#if historyFailed}<p class="muted">Showing the last available history.</p>{/if}
            {:else}
              <p class="muted">{historyFailed ? 'Temperature history is unavailable.' : 'Loading recorded history…'}</p>
            {/if}
            <div class="details"><span class="eyebrow">Mode</span><strong>{t.state}</strong><span class="eyebrow">Equipment</span><strong>{t.action ?? '—'}</strong><span class="eyebrow">Entity updated</span><strong>{t.updatedAt && Number.isFinite(Date.parse(t.updatedAt)) ? new Date(t.updatedAt).toLocaleString() : '—'}</strong></div>
          {/if}
        </Panel>
      {/each}
    </div>
  {/if}
</div>

<style>
  .home-page { display: flex; flex-direction: column; gap: .75rem; height: 100%; overflow: auto; }
  .summary, .readings { display: grid; grid-template-columns: 2fr 1fr 1fr; gap: 1.5rem; align-items: center; }
  .thermostats { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 28rem), 1fr)); gap: .75rem; }
  .details { display: grid; grid-template-columns: auto 1fr; gap: .7rem 1.5rem; margin-top: 1.5rem; border-top: 1px solid var(--line); padding-top: 1rem; }
  strong { font-weight: 500; } p { margin: .5rem 0; } .muted { color: var(--ink-3); }
  @media (max-width: 700px) { .summary, .readings { grid-template-columns: 1fr; } .thermostats { grid-template-columns: 1fr; } }
</style>
