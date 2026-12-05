/** Session state: server, user, Subsonic token. The password is never stored. */

import { Preferences } from '@capacitor/preferences';
import { Subsonic, connect } from '../api/subsonic';
import type { Credentials } from '../api/subsonic';
import { desktopApi, isDesktop } from '../desktop';

const AUTH_KEY = 'rp.auth.v1';

class AuthStore {
  ready = $state(false);
  session = $state<Credentials | null>(null);

  private api: Subsonic | null = null;

  get client(): Subsonic | null {
    return this.api;
  }

  /** Throws when not logged in, so screens fail loudly instead of silently. */
  require(): Subsonic {
    if (!this.api) throw new Error('Not signed in.');
    return this.api;
  }

  async init(): Promise<void> {
    try {
      const saved = isDesktop && desktopApi
        ? ((await desktopApi.kvGet(AUTH_KEY)) as Credentials | null)
        : await this.prefGet();
      if (saved?.server && saved?.user && saved?.token && saved?.salt) {
        this.session = saved;
        this.api = new Subsonic(saved);
      }
    } catch {
      // corrupted storage: start at login
    }
    this.ready = true;
  }

  private async prefGet(): Promise<Credentials | null> {
    const { value } = await Preferences.get({ key: AUTH_KEY });
    return value ? (JSON.parse(value) as Credentials) : null;
  }

  async login(server: string, user: string, password: string): Promise<void> {
    const creds = await connect(server, user, password);
    if (isDesktop && desktopApi) await desktopApi.kvSet(AUTH_KEY, creds);
    else await Preferences.set({ key: AUTH_KEY, value: JSON.stringify(creds) });
    this.session = creds;
    this.api = new Subsonic(creds);
  }

  async logout(): Promise<void> {
    try {
      if (isDesktop && desktopApi) await desktopApi.kvDelete(AUTH_KEY);
      else await Preferences.remove({ key: AUTH_KEY });
    } catch {
      // ignore
    }
    this.session = null;
    this.api = null;
  }
}

export const auth = new AuthStore();
