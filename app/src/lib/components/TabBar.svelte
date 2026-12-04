<script lang="ts">
  import { ui, type Tab } from '../stores/ui.svelte';
  import Icon from './Icon.svelte';

  const TABS: { id: Tab; label: string; icon: string }[] = [
    { id: 'home', label: 'Home', icon: 'home' },
    { id: 'search', label: 'Search', icon: 'search' },
    { id: 'library', label: 'Library', icon: 'library' },
    { id: 'activity', label: 'Activity', icon: 'activity' },
  ];

  function go(tab: Tab): void {
    const same = ui.route.kind === 'tab' && ui.route.tab === tab;
    ui.setTab(tab);
    if (same) {
      document.querySelector<HTMLElement>('.screen.active')?.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }
</script>

<nav class="tabbar" aria-label="Primary">
  {#each TABS as tab (tab.id)}
    <button
      class="tab"
      class:on={ui.activeTab === tab.id}
      aria-current={ui.activeTab === tab.id ? 'page' : undefined}
      onclick={() => go(tab.id)}
    >
      <Icon name={tab.icon} size={22} />
      <span>{tab.label}</span>
    </button>
  {/each}
</nav>
