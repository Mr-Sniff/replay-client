/** Small transient messages ("Added to queue", errors). */

class ToastStore {
  items = $state<{ id: number; text: string; kind: 'info' | 'error' }[]>([]);
  private next = 1;

  show(text: string, kind: 'info' | 'error' = 'info'): void {
    const id = this.next++;
    this.items = [...this.items, { id, text, kind }];
    setTimeout(() => {
      this.items = this.items.filter((t) => t.id !== id);
    }, kind === 'error' ? 5200 : 2600);
  }

  error(text: string): void {
    this.show(text, 'error');
  }
}

export const toast = new ToastStore();
