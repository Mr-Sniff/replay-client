<script lang="ts">
  import type { Tab } from '../stores/ui.svelte';
  import { ui } from '../stores/ui.svelte';
  import Icon from './Icon.svelte';

  const TABS: { tab: Tab; label: string; icon: string }[] = [
    { tab: 'home', label: 'Home', icon: 'home' },
    { tab: 'library', label: 'Library', icon: 'library' },
    { tab: 'search', label: 'Search', icon: 'search' },
    { tab: 'replay', label: 'Replay', icon: 'replay' },
    { tab: 'settings', label: 'Settings', icon: 'settings' },
  ];
</script>

<nav class="tabbar" aria-label="Sections">
  {#each TABS as item (item.tab)}
    <button
      class="tab-item"
      class:active={ui.activeTab === item.tab}
      aria-current={ui.activeTab === item.tab ? 'page' : undefined}
      onclick={() => ui.setTab(item.tab)}
    >
      <Icon name={item.icon} size={19} />
      <span class="tab-label">{item.label}</span>
    </button>
  {/each}
</nav>
