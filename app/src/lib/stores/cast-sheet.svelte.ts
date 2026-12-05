/** Shared open/closed state for the "Play on" cast sheet. */

class CastSheetStore {
  open = $state(false);

  show(): void {
    this.open = true;
  }

  close(): void {
    this.open = false;
  }
}

export const castSheet = new CastSheetStore();
