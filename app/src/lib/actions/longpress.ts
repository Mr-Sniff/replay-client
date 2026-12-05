/**
 * Long-press to open a row's menu, on touch, mouse and keyboard.
 *
 * A pointerdown starts a short timer. Moving more than a few pixels, lifting the pointer or
 * scrolling cancels it. When it fires we open the menu, give a small vibration and swallow the
 * click that follows, so the row does not also play the song. Right-click (contextmenu) opens the
 * menu straight away, and a focused row answers Shift+F10 / the ContextMenu key.
 */

export type LongpressSource = 'pointer' | 'contextmenu' | 'keyboard';

/** Where the menu should appear: the pointer, or the focused row's box for keyboard opens. */
export interface LongpressPoint {
  x: number;
  y: number;
}

export interface LongpressParams {
  onLongPress: (source: LongpressSource, point?: LongpressPoint) => void;
  /** Time to hold before the menu opens. */
  delay?: number;
  /** Movement in px that cancels the press. */
  tolerance?: number;
  /** How long the row waits before showing the pressed state. */
  holdDelay?: number;
  holdingClass?: string;
  disabled?: boolean;
}

interface ResolvedOptions {
  onLongPress: (source: LongpressSource, point?: LongpressPoint) => void;
  delay: number;
  tolerance: number;
  holdDelay: number;
  holdingClass: string;
  disabled: boolean;
}

const DEFAULTS = {
  delay: 450,
  tolerance: 8,
  holdDelay: 150,
  holdingClass: 'lp-holding',
};

export function longpress(node: HTMLElement, params: LongpressParams) {
  let options = resolve(params);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let pointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let fired = false;
  let tracking = false;
  let lastFire = 0;
  let suppressClickUntil = 0;

  node.dataset.longpress = '';
  if (!node.hasAttribute('aria-keyshortcuts')) {
    node.setAttribute('aria-keyshortcuts', 'Shift+F10');
  }

  function resolve(next: LongpressParams): ResolvedOptions {
    return {
      onLongPress: next.onLongPress,
      delay: next.delay ?? DEFAULTS.delay,
      tolerance: next.tolerance ?? DEFAULTS.tolerance,
      holdDelay: next.holdDelay ?? DEFAULTS.holdDelay,
      holdingClass: next.holdingClass ?? DEFAULTS.holdingClass,
      disabled: next.disabled ?? false,
    };
  }

  function clearTimers(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (holdTimer !== undefined) {
      clearTimeout(holdTimer);
      holdTimer = undefined;
    }
  }

  function stopPress(): void {
    clearTimers();
    node.classList.remove(options.holdingClass);
    stopTracking();
  }

  function startTracking(): void {
    if (tracking) return;
    tracking = true;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    document.addEventListener('scroll', scroll, true);
  }

  function stopTracking(): void {
    if (!tracking) return;
    tracking = false;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    document.removeEventListener('scroll', scroll, true);
  }

  function fire(source: LongpressSource, point?: LongpressPoint): void {
    lastFire = performance.now();
    fired = true;
    // Keep listening for the pointerup: that is where the follow-up click gets suppressed.
    clearTimers();
    node.classList.remove(options.holdingClass);
    if (source !== 'keyboard') {
      try {
        navigator.vibrate?.(12);
      } catch {
        // vibration is best effort
      }
    }
    options.onLongPress(source, point);
  }

  function down(event: PointerEvent): void {
    if (options.disabled || !event.isPrimary || event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest('input, textarea, select')) return;
    stopPress();
    pointerId = event.pointerId;
    startX = event.clientX;
    startY = event.clientY;
    fired = false;
    holdTimer = setTimeout(() => {
      holdTimer = undefined;
      node.classList.add(options.holdingClass);
    }, options.holdDelay);
    timer = setTimeout(() => {
      timer = undefined;
      fire('pointer', { x: startX, y: startY });
    }, options.delay);
    startTracking();
  }

  function move(event: PointerEvent): void {
    if (pointerId === null || event.pointerId !== pointerId) return;
    if (Math.hypot(event.clientX - startX, event.clientY - startY) > options.tolerance) {
      pointerId = null;
      fired = false;
      stopPress();
    }
  }

  function up(event: PointerEvent): void {
    if (pointerId === null || event.pointerId !== pointerId) {
      if (pointerId === null) stopPress();
      return;
    }
    pointerId = null;
    stopPress();
    if (fired) suppressClickUntil = performance.now() + 300;
    fired = false;
  }

  function cancel(): void {
    pointerId = null;
    fired = false;
    stopPress();
  }

  function clickCapture(event: MouseEvent): void {
    if (performance.now() > suppressClickUntil) return;
    suppressClickUntil = 0;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  function contextMenu(event: MouseEvent): void {
    if (options.disabled) return;
    event.preventDefault();
    if (performance.now() - lastFire < 400) return;
    suppressClickUntil = performance.now() + 300;
    fire('contextmenu', { x: event.clientX, y: event.clientY });
  }

  function keydown(event: KeyboardEvent): void {
    if (options.disabled) return;
    const isMenuKey = event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
    if (!isMenuKey) return;
    event.preventDefault();
    if (performance.now() - lastFire < 300) return;
    const rect = node.getBoundingClientRect();
    fire('keyboard', { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  }

  function scroll(): void {
    cancel();
  }

  node.addEventListener('pointerdown', down);
  node.addEventListener('click', clickCapture, true);
  node.addEventListener('contextmenu', contextMenu);
  node.addEventListener('keydown', keydown);

  return {
    update(next: LongpressParams): void {
      options = resolve(next);
    },
    destroy(): void {
      stopPress();
      node.removeEventListener('pointerdown', down);
      node.removeEventListener('click', clickCapture, true);
      node.removeEventListener('contextmenu', contextMenu);
      node.removeEventListener('keydown', keydown);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      document.removeEventListener('scroll', scroll, true);
    },
  };
}
