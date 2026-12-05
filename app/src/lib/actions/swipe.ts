/**
 * Swipe a row sideways to run an action, with the row content following the finger.
 *
 * A horizontal drag only locks in after 10px with a clear horizontal bias, so vertical scrolling
 * keeps working (`touch-action: pan-y`). While dragging, the content translates and an action strip
 * grows in from the edge: "Play next" on the left (revealed by a right swipe) and "Playlists" on the
 * right (revealed by a left swipe). Releasing past the threshold (35% of the row width, at most
 * 96px) runs the callback, then the row springs back. Any swipe swallows the click that follows, so
 * the row does not also play the song.
 *
 * The desktop shell is pointer-first: gestures stay on touch, and its song menu covers Play next and
 * Playlists instead.
 */

import { isDesktop } from '../desktop';

export interface SwipeParams {
  onRight?: () => void;
  onLeft?: () => void;
  disabled?: boolean;
}

interface ResolvedOptions {
  onRight?: () => void;
  onLeft?: () => void;
  disabled: boolean;
}

const LOCK_DISTANCE = 10;
const THRESHOLD_RATIO = 0.35;
const MAX_THRESHOLD = 96;
const SPRING_MS = 200;
const SPRING_EASE = 'cubic-bezier(.22, .8, .2, 1)';

/** Fixed, trusted icon markup (the same paths as Icon.svelte). */
const ICONS = {
  queued:
    '<svg class="ic" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.4 7h9M4.4 12h6.4M4.4 17h4.4"/><path d="M15 9.4v9.2"/><path d="M15 9.4l4.2-1.2v9.2"/></svg>',
  plus:
    '<svg class="ic" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
};

function resolve(next: SwipeParams): ResolvedOptions {
  return {
    onRight: next.onRight,
    onLeft: next.onLeft,
    disabled: next.disabled ?? false,
  };
}

function makeStrip(side: 'left' | 'right'): HTMLSpanElement {
  const strip = document.createElement('span');
  strip.className = `swipe-bg ${side}`;
  strip.setAttribute('aria-hidden', 'true');
  const icon = document.createElement('span');
  icon.className = 'swipe-bg-icon';
  icon.innerHTML = ICONS[side === 'left' ? 'queued' : 'plus'];
  const label = document.createElement('span');
  label.textContent = side === 'left' ? 'Play next' : 'Playlists';
  strip.append(icon, label);
  strip.style.width = '0px';
  return strip;
}

export function swipe(node: HTMLElement, params: SwipeParams) {
  let options = resolve(params);

  const computed = getComputedStyle(node);
  const children = Array.from(node.childNodes);

  // Inline styles: Svelte owns the row's class attribute and may rewrite it on updates.
  node.style.position = 'relative';
  node.style.overflow = 'hidden';
  node.style.touchAction = 'pan-y';
  node.style.userSelect = 'none';
  node.style.setProperty('-webkit-user-select', 'none');

  // Move the row's padding onto the sliding content, so the revealed strip starts at the very
  // edge of the row instead of inside its padding.
  const content = document.createElement('span');
  content.className = 'swipe-content';
  content.style.display = computed.display;
  content.style.alignItems = computed.alignItems;
  content.style.justifyContent = computed.justifyContent;
  content.style.flexDirection = computed.flexDirection;
  content.style.flexWrap = computed.flexWrap;
  content.style.gap = computed.gap;
  content.style.padding = computed.padding;
  node.style.padding = '0';

  const left = makeStrip('left');
  const right = makeStrip('right');
  node.append(left, right, content);
  content.append(...children);

  let pointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let dx = 0;
  let axis: 'pending' | 'horizontal' | 'vertical' = 'pending';
  let crossed = false;
  let suppressClickUntil = 0;
  let resetTimer: ReturnType<typeof setTimeout> | undefined;

  function vibrate(): void {
    try {
      navigator.vibrate?.(10);
    } catch {
      // vibration is best effort
    }
  }

  function thresholdFor(): number {
    return Math.min(node.clientWidth * THRESHOLD_RATIO, MAX_THRESHOLD);
  }

  function stopReset(): void {
    if (resetTimer !== undefined) {
      clearTimeout(resetTimer);
      resetTimer = undefined;
    }
  }

  function paint(): void {
    content.style.transition = 'none';
    left.style.transition = 'none';
    right.style.transition = 'none';
    content.style.transform = `translate3d(${dx}px, 0, 0)`;
    left.style.width = dx > 0 ? `${dx}px` : '0px';
    right.style.width = dx < 0 ? `${-dx}px` : '0px';
  }

  function springBack(): void {
    content.style.transition = `transform ${SPRING_MS}ms ${SPRING_EASE}`;
    left.style.transition = `width ${SPRING_MS}ms ${SPRING_EASE}`;
    right.style.transition = `width ${SPRING_MS}ms ${SPRING_EASE}`;
    content.style.transform = 'translate3d(0, 0, 0)';
    left.style.width = '0px';
    right.style.width = '0px';
    stopReset();
    resetTimer = setTimeout(() => {
      resetTimer = undefined;
      content.style.transition = 'none';
      left.style.transition = 'none';
      right.style.transition = 'none';
    }, SPRING_MS);
  }

  function startTracking(): void {
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  }

  function stopTracking(): void {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', cancel);
  }

  function down(event: PointerEvent): void {
    if (isDesktop) return;
    if (options.disabled || pointerId !== null || !event.isPrimary || event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest('input, textarea, select')) return;
    stopReset();
    pointerId = event.pointerId;
    startX = event.clientX;
    startY = event.clientY;
    dx = 0;
    axis = 'pending';
    crossed = false;
    startTracking();
  }

  function move(event: PointerEvent): void {
    if (pointerId === null || event.pointerId !== pointerId) return;
    const mx = event.clientX - startX;
    const my = event.clientY - startY;

    if (axis === 'pending') {
      if (Math.abs(mx) > LOCK_DISTANCE && Math.abs(mx) > Math.abs(my) * 1.5) {
        axis = 'horizontal';
      } else if (Math.abs(my) > LOCK_DISTANCE) {
        axis = 'vertical';
        return;
      } else {
        return;
      }
    }
    if (axis !== 'horizontal') return;

    dx = mx;
    if (event.cancelable) event.preventDefault();
    paint();

    const ready =
      Math.abs(dx) >= thresholdFor() &&
      ((dx > 0 && Boolean(options.onRight)) || (dx < 0 && Boolean(options.onLeft)));
    if (ready && !crossed) {
      crossed = true;
      vibrate();
    } else if (!ready) {
      crossed = false;
    }
  }

  function finish(trigger: boolean): void {
    if (axis === 'horizontal') {
      suppressClickUntil = performance.now() + 350;
      const travelled = dx;
      dx = 0;
      springBack();
      if (trigger && Math.abs(travelled) >= thresholdFor()) {
        if (travelled > 0) options.onRight?.();
        else options.onLeft?.();
      }
    }
    pointerId = null;
    axis = 'pending';
    crossed = false;
    stopTracking();
  }

  function up(event: PointerEvent): void {
    if (pointerId === null || event.pointerId !== pointerId) return;
    finish(true);
  }

  function cancel(event: PointerEvent): void {
    if (pointerId === null || event.pointerId !== pointerId) return;
    finish(false);
  }

  function clickCapture(event: MouseEvent): void {
    if (performance.now() > suppressClickUntil) return;
    suppressClickUntil = 0;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  node.addEventListener('pointerdown', down);
  node.addEventListener('click', clickCapture, true);

  return {
    update(next: SwipeParams): void {
      options = resolve(next);
      if (options.disabled && pointerId !== null) finish(false);
    },
    destroy(): void {
      stopReset();
      stopTracking();
      node.removeEventListener('pointerdown', down);
      node.removeEventListener('click', clickCapture, true);
    },
  };
}
