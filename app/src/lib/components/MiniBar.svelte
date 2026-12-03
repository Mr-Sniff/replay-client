<script lang="ts">
  import { player } from '../stores/player.svelte';
  import { ui } from '../stores/ui.svelte';
  import Cover from './Cover.svelte';
  import Icon from './Icon.svelte';

  const current = $derived(player.state.current);
</script>

{#if current}
  <div class="minibar">
    <div class="mini-progress" aria-hidden="true">
      <div style={`width:${(player.progress * 100).toFixed(2)}%`}></div>
    </div>
    <div
      class="mini-main"
      role="button"
      tabindex="0"
      onclick={() => ui.openNowPlaying()}
      onkeydown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          ui.openNowPlaying();
        }
      }}
      aria-label="Open now playing"
    >
      <Cover url={current.coverUrl} alt="" className="mini-cover" />
      <span class="mini-text">
        <span class="mini-title">{current.title}</span>
        <span class="mini-artist">
          {current.artist}
          {#if player.state.fromDownload}<span class="mini-offline"><Icon name="download" size={11} /></span>{/if}
        </span>
      </span>
    </div>
    <button
      class="mini-btn"
      aria-label={player.state.playing ? 'Pause' : 'Play'}
      onclick={() => void player.toggle()}
    >
      <Icon name={player.state.playing ? 'pause' : 'play'} size={19} />
    </button>
  </div>
{/if}
