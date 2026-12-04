<script lang="ts">
  import { onMount } from 'svelte';
  import { ReplayPlayer } from '../native/player';
  import { diagLines } from '../diag';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { friendlyError } from '../api/subsonic';
  import Icon from '../components/Icon.svelte';

  let nativeLines = $state<string[]>([]);
  let js = $state<string[]>([]);
  let loading = $state(false);
  let nativeError = $state('');
  let copyFallback = $state<HTMLTextAreaElement | null>(null);

  const merged = $derived.by(() => {
    const all = [...nativeLines, ...js];
    return all.sort((a, b) => {
      const at = a.slice(0, 24);
      const bt = b.slice(0, 24);
      return at < bt ? 1 : at > bt ? -1 : 0;
    });
  });

  onMount(() => {
    void refresh();
  });

  async function refresh(): Promise<void> {
    loading = true;
    nativeError = '';
    js = diagLines();
    try {
      const res = await ReplayPlayer.getDiagnostics();
      nativeLines = res.lines ?? [];
    } catch (err) {
      nativeLines = [];
      nativeError = friendlyError(err);
    } finally {
      js = diagLines();
      loading = false;
    }
  }

  async function copyAll(): Promise<void> {
    const text = merged.join('\n');
    if (!text) {
      toast.error('Nothing to copy yet.');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast.show(`Copied ${merged.length} lines`);
    } catch {
      const area = copyFallback;
      if (!area) {
        toast.error('Could not copy — select the lines and copy them by hand.');
        return;
      }
      area.value = text;
      area.select();
      try {
        const ok = document.execCommand('copy');
        toast.show(ok ? `Copied ${merged.length} lines` : 'Could not copy — select the lines by hand.');
      } catch {
        toast.error('Could not copy — select the lines and copy them by hand.');
      }
      area.value = '';
    }
  }

  async function clearAll(): Promise<void> {
    try {
      await ReplayPlayer.clearDiagnostics();
    } catch (err) {
      toast.error(friendlyError(err));
    }
    nativeLines = [];
    js = [];
    await refresh();
    toast.show('Diagnostics cleared');
  }

  function split(line: string): { time: string; rest: string } {
    return { time: line.slice(11, 23), rest: line.slice(24) };
  }
</script>

<main class="screen active">
  <div class="screen-nav">
    <button class="iconbtn" aria-label="Back" onclick={() => ui.back()}>
      <Icon name="chevronLeft" size={22} />
    </button>
    <span class="nav-title">Diagnostics</span>
    <span class="nav-spacer"></span>
    <button class="iconbtn" aria-label="Refresh diagnostics" onclick={refresh} disabled={loading}>
      <Icon name="refresh" size={20} />
    </button>
  </div>

  <header class="shead">
    <span class="eyebrow">When something goes wrong</span>
    <h1 class="h1">What happened.</h1>
    <p class="sub">
      Native and browser lines merged by time, newest first. URLs lose their query string, so no
      password tokens are in here.
    </p>
  </header>

  <section class="settings-card">
    <div class="setting-row">
      <span class="setting-name">Lines</span>
      <span class="setting-value">{merged.length} · {nativeLines.length} native · {js.length} web</span>
    </div>
    {#if nativeError}
      <div class="error-box">{nativeError}</div>
    {/if}
    {#if loading}
      <div class="loading-row"><span class="spinner"></span> Reading the log…</div>
    {:else if merged.length === 0}
      <div class="empty"><Icon name="log" size={24} /><p>Nothing logged yet.</p></div>
    {:else}
      <div class="diag-list" role="log" aria-label="Diagnostics lines">
        {#each merged as line, i (line + ':' + i)}
          {@const parts = split(line)}
          <div class="diag-line"><span class="diag-time">{parts.time}</span><span>{parts.rest}</span></div>
        {/each}
      </div>
    {/if}
    <div class="text-actions">
      <button class="text-btn" onclick={copyAll}><Icon name="copy" size={15} /> Copy all</button>
      <button class="text-btn danger" onclick={clearAll}>Clear</button>
    </div>
    <textarea class="diag-fallback" bind:this={copyFallback} readonly aria-hidden="true" tabindex="-1"></textarea>
  </section>
</main>
