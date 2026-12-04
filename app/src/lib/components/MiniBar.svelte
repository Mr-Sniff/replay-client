<script lang="ts">
  import { ReplayPlayer } from '../native/player';
  import { player } from '../stores/player.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { friendlyError } from '../api/subsonic';
  import Cover from './Cover.svelte';
  import Icon from './Icon.svelte';

  const current = $derived(player.state.current);
  const pct = $derived(player.progress * 100);

  async function toggle(): Promise<void> {
    try {
      await ReplayPlayer.toggle();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }
</script>

{#if current}
  <div class="mini">
    <button
      class="mini-open"
      aria-label={`Open now playing: ${current.title} by ${current.artist}`}
      onclick={() => ui.openNowPlaying()}
    >
      <Cover url={current.coverUrl ?? ''} alt="" />
      <span class="mini-text">
        <span class="mini-title">{current.title}</span>
        <span class="mini-artist">{current.artist}</span>
      </span>
    </button>
    <button
      class="mini-play"
      aria-label={player.state.playing ? `Pause ${current.title}` : `Play ${current.title}`}
      onclick={toggle}
    >
      <Icon name={player.state.playing ? 'pause' : 'play'} size={18} />
    </button>
    <div class="mini-progress" aria-hidden="true"><i style={`width:${pct.toFixed(2)}%`}></i></div>
  </div>
{/if}
