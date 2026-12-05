<script lang="ts">
  import { tick } from 'svelte';
  import { player } from '../stores/player.svelte';
  import { settings } from '../stores/settings.svelte';
  import { ui } from '../stores/ui.svelte';

  function isTyping(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    if (!el || !el.closest) return false;
    return Boolean(el.closest('input, textarea, select, [contenteditable="true"]'));
  }

  async function focusSearch(): Promise<void> {
    if (ui.route.kind !== 'tab' || ui.route.tab !== 'search') {
      ui.setTab('search');
    }
    await tick();
    window.setTimeout(() => {
      const input = document.querySelector<HTMLInputElement>('.search-input');
      input?.focus();
      input?.select();
    }, 60);
  }

  function changeVolume(delta: number): void {
    const current = settings.s.volume ?? 1;
    const next = Math.max(0, Math.min(1, Math.round((current + delta) * 100) / 100));
    if (next !== current) void settings.patch({ volume: next });
  }

  function onKeydown(event: KeyboardEvent): void {
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key;
    const typing = isTyping(event.target);

    if (mod && key.toLowerCase() === 'f') {
      event.preventDefault();
      void focusSearch();
      return;
    }
    if (!mod && key === '/' && !typing) {
      event.preventDefault();
      void focusSearch();
      return;
    }
    if (typing) return;
    if (key === ' ' && !mod) {
      event.preventDefault();
      void player.toggle().catch(() => undefined);
      return;
    }
    if (mod && key === 'ArrowRight') {
      event.preventDefault();
      void player.next().catch(() => undefined);
      return;
    }
    if (mod && key === 'ArrowLeft') {
      event.preventDefault();
      void player.previous().catch(() => undefined);
      return;
    }
    if (mod && key === 'ArrowUp') {
      event.preventDefault();
      changeVolume(0.05);
      return;
    }
    if (mod && key === 'ArrowDown') {
      event.preventDefault();
      changeVolume(-0.05);
      return;
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />
