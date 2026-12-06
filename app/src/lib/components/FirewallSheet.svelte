<script lang="ts">
  import { ReplayPlayer } from '../native/player';
  import { friendlyError } from '../api/subsonic';
  import { firewallPrompt } from '../stores/firewall-prompt.svelte';
  import { toast } from '../stores/toast.svelte';
  import { ui } from '../stores/ui.svelte';
  import Sheet from './Sheet.svelte';

  let busy = $state(false);

  const notice = $derived(firewallPrompt.notice);
  const tool = $derived(notice?.tool === 'firewalld' ? 'firewalld' : 'ufw');
  const device = $derived(notice?.deviceName || 'The TV');

  $effect(() => {
    let disposed = false;
    const registered = ReplayPlayer.addListener('castFirewall', (event) => {
      if (!disposed) firewallPrompt.show(event);
    }).catch(() => undefined);
    return () => {
      disposed = true;
      void registered.then((handle) => handle?.remove()).catch(() => undefined);
    };
  });

  async function allow(): Promise<void> {
    const current = notice;
    if (!current || busy) return;
    busy = true;
    try {
      const result = await ReplayPlayer.castAllowFirewall({
        tool: current.tool,
        port: current.port,
        subnet: current.subnet,
      });
      if (!result.ok) {
        toast.error(result.error || 'Could not update the firewall.');
        return;
      }
      firewallPrompt.close();
      await ReplayPlayer.retryCast(current.port);
      toast.show('Firewall updated — trying the TV again');
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      busy = false;
    }
  }

  function dismiss(): void {
    if (!busy) firewallPrompt.close();
  }

  function openRelaySettings(): void {
    if (busy) return;
    firewallPrompt.close();
    ui.openSettings('desktop');
  }
</script>

<Sheet open={Boolean(notice)} title="Allow casting?" onclose={dismiss}>
  <div class="firewall">
    <p class="lead">Your firewall blocks the TV.</p>
    <p class="body">
      {device} can't reach this computer on port {notice?.port ?? ''}, so the music never arrives.
      {tool === 'firewalld' ? 'firewalld' : 'ufw'} needs a rule for your local network
      ({notice?.subnet ?? ''}).
    </p>
    <p class="hint">
      Allow adds one rule for this port and computer only. Your system will ask for your password.
    </p>
    <div class="actions">
      <button class="text-btn firewall-settings" onclick={openRelaySettings} disabled={busy}>
        Relay port
      </button>
      <button class="btn ghost" onclick={dismiss} disabled={busy}>Not now</button>
      <button class="btn" onclick={() => void allow()} disabled={busy}>
        {#if busy}<span class="spinner small"></span>{/if}
        Allow
      </button>
    </div>
  </div>
</Sheet>

<style>
  .firewall {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding-bottom: 8px;
  }
  .lead {
    margin: 0;
    font-size: var(--fs-15);
    font-weight: 700;
    color: var(--text-1);
  }
  .body,
  .hint {
    margin: 0;
    font-size: var(--fs-13);
    line-height: 1.5;
    color: var(--text-2);
  }
  .hint {
    font-size: var(--fs-11);
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }
  .firewall-settings {
    margin-right: auto;
  }
  .spinner.small {
    width: 16px;
    height: 16px;
    border-width: 2px;
  }
</style>
