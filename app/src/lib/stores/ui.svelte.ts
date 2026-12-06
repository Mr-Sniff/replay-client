/**
 * Hash router + shell state.
 *
 * Tabs (Home, Search, Library, Activity) are routes. Album / artist / playlist pages sit on top of
 * the tab the user came from. Now playing is an overlay: it pushes its own history entry, so the
 * Android back gesture closes it and the screen underneath stays alive (no reload, no lost scroll).
 */

export type Tab = 'home' | 'search' | 'library' | 'activity';

export const SETTINGS_SECTIONS = [
  'account',
  'playback',
  'desktop',
  'lyrics',
  'downloads',
  'tracking',
  'updates',
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export type Route =
  | { kind: 'tab'; tab: Tab }
  | { kind: 'artist'; id: string }
  | { kind: 'album'; id: string }
  | { kind: 'playlist'; id: string }
  | { kind: 'settings'; section?: SettingsSection }
  | { kind: 'diagnostics' }
  | { kind: 'downloads' };

function isSettingsSection(value: string): value is SettingsSection {
  return (SETTINGS_SECTIONS as readonly string[]).includes(value);
}

export type LibrarySegment = 'playlists' | 'albums' | 'artists' | 'tracks';
export type NowTab = 'info' | 'playback' | 'lyrics' | 'queue';
export type ActivityView = 'stats' | 'log';

const SIDEBAR_KEY = 'rp.desktopSidebar.v1';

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
    case 'settings':
      return route.section ? `#/settings/${route.section}` : '#/settings';
    case 'diagnostics':
      return '#/diagnostics';
    case 'downloads':
      return '#/downloads';
  }
}

function parseHash(hash: string): Route {
  const path = hash.replace(/^#\/?/, '');
  const [head, rawId] = path.split('/');
  const id = rawId ? decodeURIComponent(rawId) : '';
  switch (head) {
    case 'home':
    case 'search':
    case 'library':
    case 'activity':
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
    case 'settings':
      return id && isSettingsSection(id) ? { kind: 'settings', section: id } : { kind: 'settings' };
    case 'diagnostics':
      return { kind: 'diagnostics' };
    case 'downloads':
      return { kind: 'downloads' };
    default:
      break;
  }
  return { kind: 'tab', tab: 'home' };
}

function sameRoute(a: Route, b: Route): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'tab' && b.kind === 'tab') return a.tab === b.tab;
  if (a.kind === 'settings' && b.kind === 'settings') return a.section === b.section;
  if ('id' in a && 'id' in b) return a.id === b.id;
  return true;
}

/** History entries must be structured-cloneable; Svelte $state objects are proxies. */
function plainRoute(route: Route): Route {
  const plain: Route =
    route.kind === 'tab'
      ? { kind: 'tab', tab: route.tab }
      : route.kind === 'settings'
        ? route.section
          ? { kind: 'settings', section: route.section }
          : { kind: 'settings' }
        : route.kind === 'diagnostics'
          ? { kind: 'diagnostics' }
          : route.kind === 'downloads'
            ? { kind: 'downloads' }
            : { kind: route.kind, id: route.id };
  // A second pass removes any proxy wrapper the compiler may have left around nested values.
  return JSON.parse(JSON.stringify(plain)) as Route;
}

interface HistoryState {
  rp?: Route;
  now?: boolean;
}

export type NavDirection = 'push' | 'back' | 'tab';

function loadSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === '1';
  } catch {
    return false;
  }
}

function loadActivityView(): ActivityView {
  try {
    const saved = localStorage.getItem('rp.activityView.v1');
    if (saved === 'stats' || saved === 'log') return saved;
  } catch {
    // default
  }
  return 'stats';
}

class UiStore {
  route = $state<Route>({ kind: 'tab', tab: 'home' });
  /** The last tab the user was on; detail pages keep it highlighted in the dock. */
  tab = $state<Tab>('home');
  nowOpen = $state(false);
  /** Sets the entrance/exit animation used by the screen transition in App.svelte. */
  navDirection = $state<NavDirection>('tab');
  /** Bumped when the active tab is tapped again (screens scroll to top). */
  tabClickRev = $state(0);
  librarySegment = $state<LibrarySegment>('playlists');
  /** Restored after returning from an album/artist/playlist page. */
  libraryScroll = 0;
  /** Desktop sidebar state; remembered in localStorage (a per-view convenience). */
  sidebarCollapsed = $state<boolean>(loadSidebarCollapsed());
  /** Which Activity segment the sidebar asked for; ActivityScreen follows it. */
  activityView = $state<ActivityView>(loadActivityView());
  /** Tab Now playing should open on when it is shown from the desktop player bar. */
  nowTabRequest = $state<NowTab | null>(null);

  private started = false;
  private depth = 0;

  get activeTab(): Tab {
    return this.route.kind === 'tab' ? this.route.tab : this.tab;
  }

  /** Identity of the visible screen, used to key its transition. */
  get routeKey(): string {
    const route = this.route;
    if (route.kind === 'tab') return `tab:${route.tab}`;
    if (route.kind === 'album' || route.kind === 'artist' || route.kind === 'playlist') {
      return `${route.kind}:${route.id}`;
    }
    if (route.kind === 'settings') return `settings:${route.section ?? 'main'}`;
    return route.kind;
  }

  get isHomeTab(): boolean {
    return this.route.kind === 'tab' && this.route.tab === 'home';
  }

  get isDetail(): boolean {
    return this.route.kind === 'album' || this.route.kind === 'artist' || this.route.kind === 'playlist';
  }

  get showDock(): boolean {
    return (
      this.route.kind !== 'settings' &&
      this.route.kind !== 'diagnostics' &&
      this.route.kind !== 'downloads'
    );
  }

  init(): void {
    if (this.started) return;
    this.started = true;
    const hash = window.location.hash;
    if (/^#\/now\/?$/.test(hash)) {
      this.nowOpen = true;
      this.route = { kind: 'tab', tab: 'home' };
      this.tab = 'home';
      window.history.replaceState({ rp: plainRoute(this.route), now: true }, '', '#/home');
    } else {
      const initial = parseHash(hash);
      this.route = initial;
      if (initial.kind === 'tab') this.tab = initial.tab;
      if (!hash)
        window.history.replaceState({ rp: plainRoute(initial), now: false }, '', hrefFor(initial));
    }
    window.addEventListener('popstate', (event) => {
      const state = event.state as HistoryState | null;
      const next = state?.rp ?? parseHash(window.location.hash);
      const previous = this.route;
      this.navDirection =
        previous.kind === 'tab' && next.kind === 'tab' ? 'tab' : 'back';
      this.route = next;
      this.nowOpen = Boolean(state?.now);
      this.closingNow = false;
      if (next.kind === 'tab') this.tab = next.tab;
      this.depth = Math.max(0, this.depth - 1);
    });
  }

  navigate(route: Route, replace = false): void {
    if (sameRoute(this.route, route) && !this.nowOpen) return;
    const plain = plainRoute(route);
    const from = this.route;
    this.navDirection =
      from.kind === 'tab' && plain.kind === 'tab'
        ? 'tab'
        : plain.kind === 'tab'
          ? 'back'
          : 'push';
    if (replace) {
      window.history.replaceState({ rp: plain, now: false }, '', hrefFor(plain));
    } else {
      window.history.pushState({ rp: plain, now: false }, '', hrefFor(plain));
      this.depth += 1;
    }
    this.route = plain;
    this.nowOpen = false;
    if (plain.kind === 'tab') this.tab = plain.tab;
  }

  setTab(tab: Tab): void {
    if (this.nowOpen) {
      this.closeNow();
      return;
    }
    if (this.route.kind === 'tab' && this.route.tab === tab) {
      this.tabClickRev += 1;
      return;
    }
    this.navigate({ kind: 'tab', tab });
  }

  back(): void {
    if (this.nowOpen) {
      this.closeNow();
      return;
    }
    if (this.depth > 0 && window.history.state && (window.history.state as HistoryState).rp) {
      window.history.back();
    } else {
      this.navigate({ kind: 'tab', tab: this.tab }, true);
    }
  }

  /** Android back from any non-Home tab lands on Home without stacking history entries. */
  goHome(): void {
    if (this.nowOpen) {
      this.closeNow();
      return;
    }
    this.navigate({ kind: 'tab', tab: 'home' }, true);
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

  /**
   * Open Settings. A section keeps the main page underneath it in history, so Back (on-screen,
   * browser, Android, desktop) always lands on the menu first, even when linked from elsewhere.
   */
  openSettings(section?: SettingsSection): void {
    if (section && this.route.kind !== 'settings') {
      this.navigate({ kind: 'settings' });
      this.navigate({ kind: 'settings', section });
      return;
    }
    this.navigate(section ? { kind: 'settings', section } : { kind: 'settings' });
  }

  /** Back from a Settings sub-page: to the menu, and to the previous screen from the menu. */
  backFromSettings(): void {
    if (this.route.kind === 'settings' && this.route.section && this.depth === 0) {
      this.navigate({ kind: 'settings' }, true);
      return;
    }
    this.back();
  }

  openDiagnostics(): void {
    this.navigate({ kind: 'diagnostics' });
  }

  openDownloads(): void {
    this.navigate({ kind: 'downloads' });
  }

  setActivityView(view: ActivityView): void {
    this.activityView = view;
    try {
      localStorage.setItem('rp.activityView.v1', view);
    } catch {
      // session only
    }
  }

  toggleSidebar(): void {
    this.sidebarCollapsed = !this.sidebarCollapsed;
    try {
      localStorage.setItem(SIDEBAR_KEY, this.sidebarCollapsed ? '1' : '0');
    } catch {
      // session only
    }
  }

  openNowPlaying(tab?: NowTab): void {
    if (this.nowOpen) return;
    if (tab) this.nowTabRequest = tab;
    this.nowOpen = true;
    window.history.pushState({ rp: plainRoute(this.route), now: true }, '', '#/now');
  }

  /** Read and clear the tab the desktop player bar asked Now playing to open on. */
  takeNowTab(): NowTab | null {
    const tab = this.nowTabRequest;
    this.nowTabRequest = null;
    return tab;
  }

  /** A history.back() for Now playing is in flight (popstate hasn't arrived yet). */
  private closingNow = false;

  closeNow(): void {
    if (!this.nowOpen || this.closingNow) return;
    const state = window.history.state as HistoryState | null;
    if (state?.now) {
      // history.back() is asynchronous and nowOpen only flips on popstate: a second close in that
      // window (Escape + the close button, a double tap) would pop one entry too many and later
      // close Now playing again out of nowhere.
      this.closingNow = true;
      setTimeout(() => (this.closingNow = false), 600);
      window.history.back();
    } else {
      this.nowOpen = false;
    }
  }
}

export const ui = new UiStore();
