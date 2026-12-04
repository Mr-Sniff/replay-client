/**
 * Browser-side diagnostics ring buffer.
 *
 * The native player has its own 300-line ring buffer (DiagLog.kt). This one captures the things
 * only the WebView can see: uncaught errors, unhandled rejections, failed cover images and rejected
 * bridge calls. Settings → Diagnostics merges both by timestamp so the next phone run explains
 * itself.
 */

const MAX_LINES = 300;
const lines: string[] = [];

/** Format a line exactly like the native side: ISO timestamp + source tag + message. */
export function diagLog(message: string): void {
  const line = `${new Date().toISOString()} [js] ${message}`;
  lines.push(line);
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
}

export function diagLines(): string[] {
  return [...lines];
}

export function clearDiagLines(): void {
  lines.length = 0;
}

/** Strip the query string (auth tokens, salts) from a URL before it reaches the log. */
export function stripQuery(url: string): string {
  if (!url) return url;
  const cut = url.indexOf('?');
  const base = cut >= 0 ? `${url.slice(0, cut)}?…` : url;
  return base.length > 240 ? `${base.slice(0, 240)}…` : base;
}

function describe(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

let installed = false;

/** Call once from main.ts. Safe to call more than once. */
export function installDiagnostics(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  window.addEventListener(
    'error',
    (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target && target.tagName === 'IMG') {
        const img = target as HTMLImageElement;
        diagLog(`image failed: ${stripQuery(img.currentSrc || img.src)}`);
        return;
      }
      const err = event as ErrorEvent;
      if (!err.message) return;
      const where = err.filename ? ` (${err.filename}:${err.lineno}:${err.colno})` : '';
      diagLog(`window.error: ${err.message}${where}`);
    },
    true,
  );

  window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    diagLog(`unhandledrejection: ${describe(event.reason)}`);
  });
}
