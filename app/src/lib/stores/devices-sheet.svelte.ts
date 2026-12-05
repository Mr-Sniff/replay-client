/** Shared open/closed state for the Devices sheet (Now playing header and desktop bar). */

class DevicesSheetStore {
  open = $state(false);

  show(): void {
    this.open = true;
  }

  close(): void {
    this.open = false;
  }
}

export const devicesSheet = new DevicesSheetStore();
