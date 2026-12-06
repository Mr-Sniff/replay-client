/** Shared state for the desktop "Allow casting?" firewall prompt. */

import type { CastFirewallNotice } from '../native/player';

class FirewallPromptStore {
  notice = $state<CastFirewallNotice | null>(null);

  show(notice: CastFirewallNotice): void {
    this.notice = notice;
  }

  close(): void {
    this.notice = null;
  }
}

export const firewallPrompt = new FirewallPromptStore();
