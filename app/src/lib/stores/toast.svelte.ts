/** Small transient messages ("Added to queue", errors). */

class ToastStore {
  items = $state<{ id: number; text: string; kind: 'info' | 'error'; leaving: boolean }[]>([]);
  private next = 1;

  show(text: string, kind: 'info' | 'error' = 'info'): void {
    const id = this.next++;
    this.items = [...this.items, { id, text, kind, leaving: false }];
    setTimeout(() => {
      this.items = this.items.map((t) => (t.id === id ? { ...t, leaving: true } : t));
      setTimeout(() => {
        this.items = this.items.filter((t) => t.id !== id);
      }, 190);
    }, kind === 'error' ? 5200 : 2600);
  }

  error(text: string): void {
    this.show(text, 'error');
  }
}

export const toast = new ToastStore();
