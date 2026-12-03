<script lang="ts">
  import { ReplayPlayer } from '../native/player';
  import { player } from '../stores/player.svelte';
  import { clock } from '../format';
  import { toast } from '../stores/toast.svelte';
  import { friendlyError } from '../api/subsonic';
  import Sheet from './Sheet.svelte';
  import Cover from './Cover.svelte';
  import Icon from './Icon.svelte';

  let { open, onclose }: { open: boolean; onclose: () => void } = $props();

  const items = $derived(player.queue.items);
  const index = $derived(player.queue.index);

  async function act(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function clear(): Promise<void> {
    if (!confirm('Clear the queue? Playback stops.')) return;
    await act(() => ReplayPlayer.clearQueue());
    onclose();
  }
</script>

<Sheet {open} title="Queue" {onclose}>
  <p class="muted-line">
    {items.length} {items.length === 1 ? 'song' : 'songs'} · playing in order
  </p>
  <div class="queue-list">
    {#each items as item, i (item.id + ':' + i)}
      <div class="queue-row" class:current={i === index}>
        <button
          class="queue-main"
          onclick={() => {
            void act(() => ReplayPlayer.skipTo({ index: i }));
            onclose();
          }}
        >
          <span class="queue-num">{i === index ? '▶' : i + 1}</span>
          <Cover url={item.coverUrl} alt="" className="queue-cover" />
          <span class="queue-text">
            <span class="queue-title">{item.title}</span>
            <span class="queue-sub">{item.artist}</span>
          </span>
          <span class="queue-time">{clock(item.durationMs)}</span>
        </button>
        <div class="queue-tools">
          <button
            aria-label="Move up"
            disabled={i === 0}
            onclick={() => void act(() => ReplayPlayer.move({ from: i, to: i - 1 }))}
          >
            <Icon name="arrowUp" size={14} />
          </button>
          <button
            aria-label="Move down"
            disabled={i === items.length - 1}
            onclick={() => void act(() => ReplayPlayer.move({ from: i, to: i + 1 }))}
          >
            <Icon name="arrowDown" size={14} />
          </button>
          <button
            aria-label="Remove from queue"
            onclick={() => void act(() => ReplayPlayer.removeAt({ index: i }))}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </div>
    {/each}
  </div>
  <div class="sheet-foot">
    <button class="text-btn" onclick={clear}>Clear queue</button>
  </div>
</Sheet>
