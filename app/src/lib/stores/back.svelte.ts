/**
 * A tiny LIFO registry for open overlays (bottom sheets, the Now-playing details panel).
 *
 * The Android hardware back button calls runBack() first: whatever the user opened most recently
 * gets closed before the router is touched. Components register while they are open and the
 * returned function unregisters them.
 */

type BackHandler = () => boolean;

interface Entry {
  id: number;
  fn: BackHandler;
}

const entries: Entry[] = [];
let nextId = 1;

export function registerBack(fn: BackHandler): () => void {
  const id = nextId++;
  entries.push({ id, fn });
  return () => {
    const at = entries.findIndex((entry) => entry.id === id);
    if (at >= 0) entries.splice(at, 1);
  };
}

/** Close the most recent overlay. Returns false when nothing was open. */
export function runBack(): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry) continue;
    if (entry.fn()) return true;
  }
  return false;
}
