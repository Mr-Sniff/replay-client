<script lang="ts">
  import type { RemoteSession } from '../native/player';
  import { ReplayPlayer } from '../native/player';
  import { devicesSheet } from '../stores/devices-sheet.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { friendlyError } from '../api/subsonic';
  import { coverArt } from '../api/art';
  import { clock } from '../format';
  import Cover from './Cover.svelte';
  import Icon from './Icon.svelte';
  import Sheet from './Sheet.svelte';

  let sessions = $state<RemoteSession[]>([]);
  let loading = $state(false);
  let error = $state('');
  let busy = $state('');
  let now = $state(Date.now());
  let loadedOnce = $state(false);

  function kindIcon(kind: string): string {
    if (kind === 'phone' || kind === 'tablet' || kind === 'watch') return 'phone';
    if (kind === 'desktop' || kind === 'laptop') return 'desktop';
    return 'devices';
  }

  function positionOf(session: RemoteSession): number {
    let position = session.positionMs;
    if (session.playing) position += Math.max(0, now - session.positionAt);
    const duration = session.current?.durationMs ?? 0;
    if (duration > 0) position = Math.min(position, duration);
    return Math.max(0, position);
  }

  function coverFor(session: RemoteSession): string {
    const track = session.current;
    if (!track) return '';
    return (
      track.coverUrl ||
      coverArt(track.coverArt || track.albumId || track.id, 200)
    );
  }

  async function load(): Promise<void> {
    loading = true;
    try {
      const result = await ReplayPlayer.getSessions();
      sessions = result.sessions;
      error = '';
      loadedOnce = true;
    } catch (err) {
      error = friendlyError(err);
    } finally {
      loading = false;
    }
  }

  async function continueHere(session: RemoteSession): Promise<void> {
    if (busy) return;
    busy = session.deviceId;
    try {
      await ReplayPlayer.takeover({ deviceId: session.deviceId });
      devicesSheet.close();
      // From Home the takeover should land in Now playing; when it's already open, stay there
      // (opening it again pushed a second history entry that the sheet's close popped).
      if (!ui.nowOpen) ui.openNowPlaying();
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      busy = '';
    }
  }

  async function send(session: RemoteSession, type: 'play' | 'pause' | 'next' | 'previous'): Promise<void> {
    if (busy) return;
    busy = session.deviceId;
    try {
      await ReplayPlayer.sendCommand({ deviceId: session.deviceId, command: { type } });
      setTimeout(() => void load(), 500);
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      busy = '';
    }
  }

  $effect(() => {
    if (!devicesSheet.open) return () => undefined;
    void load();
    const refresh = setInterval(() => void load(), 5000);
    return () => clearInterval(refresh);
  });

  $effect(() => {
    if (!devicesSheet.open) return () => undefined;
    const timer = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(timer);
  });
</script>

<Sheet open={devicesSheet.open} title="Devices" onclose={() => devicesSheet.close()}>
  {#if error}
    <p class="devices-error">{error}</p>
  {/if}
  {#if !loadedOnce && loading}
    <p class="devices-empty">Looking for your other devices…</p>
  {:else if !sessions.length}
    <p class="devices-empty">
      No other device is playing right now. Play something on your phone or computer and it will
      show up here.
    </p>
  {:else}
    <div class="device-list">
      {#each sessions as session (session.deviceId)}
        <div class="device-session" class:stale={session.stale}>
          <div class="device-cover">
            {#if session.current}
              <Cover url={coverFor(session)} alt="" />
            {:else}
              <span class="device-placeholder"><Icon name="disc" size={22} /></span>
            {/if}
          </div>
          <div class="device-main">
            <div class="device-head">
              <span class="device-kind"><Icon name={kindIcon(session.kind)} size={14} /></span>
              <span class="device-name">{session.deviceName || session.deviceId}</span>
              <span class="device-state" class:on={session.playing}>
                {session.playing ? 'Playing' : 'Paused'}
              </span>
            </div>
            <div class="device-track">
              {#if session.current}
                <span class="device-title">{session.current.title}</span>
                <span class="device-sub">
                  {session.current.artist}
                  {#if session.current.album} · {session.current.album}{/if}
                </span>
              {:else}
                <span class="device-title">Nothing playing</span>
              {/if}
            </div>
            {#if session.current}
              <div class="device-position">{clock(positionOf(session))} / {clock(session.current.durationMs)}</div>
            {/if}
          </div>
          <div class="device-actions">
            <button
              class="device-continue"
              disabled={busy === session.deviceId}
              onclick={() => void continueHere(session)}
            >
              Continue here
            </button>
            <div class="device-transport">
              <button
                class="iconbtn"
                aria-label={`Previous on ${session.deviceName}`}
                disabled={busy === session.deviceId}
                onclick={() => void send(session, 'previous')}
              >
                <Icon name="prev" size={17} />
              </button>
              <button
                class="iconbtn"
                aria-label={`${session.playing ? 'Pause' : 'Play'} on ${session.deviceName}`}
                disabled={busy === session.deviceId}
                onclick={() => void send(session, session.playing ? 'pause' : 'play')}
              >
                <Icon name={session.playing ? 'pause' : 'play'} size={17} />
              </button>
              <button
                class="iconbtn"
                aria-label={`Next on ${session.deviceName}`}
                disabled={busy === session.deviceId}
                onclick={() => void send(session, 'next')}
              >
                <Icon name="next" size={17} />
              </button>
            </div>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</Sheet>

<style>
  .device-list {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding-bottom: 8px;
  }
  .device-session {
    display: grid;
    grid-template-columns: 56px minmax(0, 1fr);
    gap: 12px;
    padding: 12px;
    border: 1px solid var(--hairline);
    border-radius: 16px;
    background: rgba(255, 255, 255, 0.025);
  }
  .device-session.stale {
    opacity: 0.65;
  }
  .device-cover {
    width: 56px;
    height: 56px;
    border-radius: 10px;
    overflow: hidden;
    background: var(--tint-1-soft);
  }
  .device-placeholder {
    display: grid;
    place-items: center;
    width: 100%;
    height: 100%;
    color: var(--text-2);
  }
  .device-main {
    min-width: 0;
  }
  .device-head {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-2);
    min-width: 0;
  }
  .device-kind {
    display: inline-flex;
    color: var(--text-2);
  }
  .device-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-2);
  }
  .device-state {
    margin-left: auto;
    font-size: 10.5px;
    white-space: nowrap;
  }
  .device-state.on {
    color: var(--tint-1);
  }
  .device-track {
    margin-top: 3px;
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .device-title {
    font-weight: 600;
    font-size: 15px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .device-sub {
    font-size: 12px;
    color: var(--text-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .device-position {
    margin-top: 2px;
    font-size: 11px;
    color: var(--text-2);
    font-variant-numeric: tabular-nums;
  }
  .device-actions {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-top: 2px;
  }
  .device-continue {
    border: 1px solid var(--hairline);
    background: var(--tint-1-soft);
    color: var(--tint-1);
    border-radius: 999px;
    padding: 7px 14px;
    font-size: 12.5px;
    font-weight: 600;
  }
  .device-continue:disabled,
  .device-transport button:disabled {
    opacity: 0.5;
  }
  .device-transport {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .device-transport .iconbtn {
    width: 34px;
    height: 34px;
  }
  .devices-empty,
  .devices-error {
    padding: 10px 2px 20px;
    font-size: 13.5px;
    line-height: 1.55;
    color: var(--text-2);
  }
  .devices-error {
    color: #ff9c8c;
  }
</style>
