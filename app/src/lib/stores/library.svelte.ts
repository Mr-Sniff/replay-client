/** Local star overrides, so a tap in one row updates every row on screen. */

class LibraryStore {
  stars = $state<Record<string, boolean>>({});
  /** Bumped when a star changes, so cached lists can refresh. */
  rev = $state(0);

  isStarred(id: string, fallback = false): boolean {
    return this.stars[id] ?? fallback;
  }

  setStar(id: string, value: boolean): void {
    this.stars = { ...this.stars, [id]: value };
    this.rev += 1;
  }
}

export const library = new LibraryStore();
