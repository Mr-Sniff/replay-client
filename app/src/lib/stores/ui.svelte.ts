/**
 * Tiny hash router with a real back stack.
 *
 * Every navigation is a history.pushState(), so the Android back gesture / hardware back works
 * through the WebView's own history. popstate restores the route object from history.state.
 */

export type Tab = 'home' | 'library' | 'search' | 'replay' | 'settings';

export type Route =
  | { kind: 'tab'; tab: Tab }
  | { kind: 'artist'; id: string }
  | { kind: 'album'; id: string }
  | { kind: 'playlist'; id: string }
  | { kind: 'nowplaying' }
  | { kind: 'log' };

export function hrefFor(route: Route): string {
  switch (route.kind) {
    case 'tab':
      return `#/${route.tab}`;
    case 'artist':
      return `#/artist/${encodeURIComponent(route.id)}`;
    case 'album':
      return `#/album/${encodeURIComponent(route.id)}`;
    case 'playlist':
      return `#/playlist/${encodeURIComponent(route.id)}`;
    case 'nowplaying':
      return '#/now';
    case 'log':
      return '#/log';
  }
}

function parseHash(hash: string): Route {
  const path = hash.replace(/^#\/?/, '');
  const [head, rawId] = path.split('/');
  const id = rawId ? decodeURIComponent(rawId) : '';
  switch (head) {
    case 'home':
    case 'library':
    case 'search':
    case 'replay':
    case 'settings':
      return { kind: 'tab', tab: head };
    case 'artist':
      if (id) return { kind: 'artist', id };
      break;
    case 'album':
      if (id) return { kind: 'album', id };
      break;
    case 'playlist':
      if (id) return { kind: 'playlist', id };
      break;
    case 'now':
      return { kind: 'nowplaying' };
    case 'log':
      return { kind: 'log' };
    default:
      break;
  }
  return { kind: 'tab', tab: 'home' };
}

function sameRoute(a: Route, b: Route): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'tab' && b.kind === 'tab') return a.tab === b.tab;
  if ('id' in a && 'id' in b) return a.id === b.id;
  return true;
}

class UiStore {
  route = $state<Route>({ kind: 'tab', tab: 'home' });
  /** The tab the user came from; detail pages keep it highlighted. */
  tab = $state<Tab>('home');
  librarySegment = $state<'artists' | 'albums' | 'playlists' | 'starred' | 'downloads'>(
    'artists',
  );

  private started = false;
  private depth = 0;

  get activeTab(): Tab {
    return this.route.kind === 'tab' ? this.route.tab : this.tab;
  }

  get isDetail(): boolean {
    return this.route.kind !== 'tab';
  }

  init(): void {
    if (this.started) return;
    this.started = true;
    const initial = parseHash(window.location.hash);
    this.route = initial;
    if (initial.kind === 'tab') this.tab = initial.tab;
    if (!window.location.hash) {
      window.history.replaceState({ rp: initial }, '', hrefFor(initial));
    }
    window.addEventListener('popstate', (event) => {
      const state = event.state as { rp?: Route } | null;
      const next = state?.rp ?? parseHash(window.location.hash);
      this.route = next;
      if (next.kind === 'tab') this.tab = next.tab;
      this.depth = Math.max(0, this.depth - 1);
      window.scrollTo(0, 0);
    });
  }

  navigate(route: Route, replace = false): void {
    if (sameRoute(this.route, route)) return;
    if (replace) {
      window.history.replaceState({ rp: route }, '', hrefFor(route));
    } else {
      window.history.pushState({ rp: route }, '', hrefFor(route));
      this.depth += 1;
    }
    this.route = route;
    if (route.kind === 'tab') this.tab = route.tab;
    window.scrollTo(0, 0);
  }

  setTab(tab: Tab): void {
    this.navigate({ kind: 'tab', tab });
  }

  back(): void {
    if (this.depth > 0 && window.history.state && window.history.state.rp) {
      window.history.back();
    } else {
      // first entry (e.g. a deep link): fall back to the last tab instead of doing nothing
      this.navigate({ kind: 'tab', tab: this.tab }, true);
    }
  }

  openAlbum(id: string): void {
    if (id) this.navigate({ kind: 'album', id });
  }

  openArtist(id: string): void {
    if (id) this.navigate({ kind: 'artist', id });
  }

  openPlaylist(id: string): void {
    if (id) this.navigate({ kind: 'playlist', id });
  }

  openNowPlaying(): void {
    this.navigate({ kind: 'nowplaying' });
  }

  openLog(): void {
    this.navigate({ kind: 'log' });
  }
}

export const ui = new UiStore();
