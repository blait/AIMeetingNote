/**
 * Swipe in from the left edge to go back, on touch screens.
 *
 * A round arrow follows the finger in from the edge; past the threshold it turns
 * solid, and letting go goes back. A swipe that drifts vertical is left alone, and a
 * cancelled touch (the system took the gesture over, as Android's own back gesture
 * does) never goes back, so the two cannot both fire.
 *
 * Safari on iPhone and iPad already goes back on this same swipe, through the
 * history entries the app now keeps, so there this stays off rather than going back
 * twice. Opened from the home screen there is no browser around the app, and it is on.
 */
import { useEffect, useRef, useState } from 'react';

/** How close to the left edge the touch must start, in px. */
const EDGE = 24;
/** How far it must travel to count. */
const THRESHOLD = 80;

/** Whether the browser itself goes back on an edge swipe. */
export function browserSwipesBack(): boolean {
  const ua = navigator.userAgent;
  const ios = /iP(hone|ad|od)/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const standalone =
    (navigator as { standalone?: boolean }).standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  return ios && !standalone;
}

export function useSwipeBack(enabled: boolean, onBack: () => void) {
  const [drag, setDrag] = useState<{ dx: number; y: number }>();
  const latest = useRef(onBack);
  latest.current = onBack;

  useEffect(() => {
    if (!enabled || !window.matchMedia('(hover: none) and (pointer: coarse)').matches || browserSwipesBack()) return;
    let start: { x: number; y: number } | undefined;
    let horizontal: boolean | undefined;
    let dx = 0;
    const stop = () => {
      start = undefined;
      setDrag(undefined);
    };
    const onStart = (e: TouchEvent) => {
      start = undefined;
      const t = e.touches[0];
      if (e.touches.length !== 1 || !t || t.clientX > EDGE) return;
      start = { x: t.clientX, y: t.clientY };
      horizontal = undefined;
      dx = 0;
    };
    const onMove = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!start || !t) return;
      dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      if (horizontal === undefined && Math.abs(dx) + Math.abs(dy) > 10) horizontal = dx > Math.abs(dy);
      if (horizontal === false) return stop();
      if (!horizontal) return;
      // Held, so nothing underneath scrolls or pans while the arrow comes in.
      if (e.cancelable) e.preventDefault();
      setDrag({ dx: Math.max(0, dx), y: t.clientY });
    };
    const onEnd = () => {
      if (!start) return;
      const go = horizontal === true && dx >= THRESHOLD;
      stop();
      if (go) latest.current();
    };
    // Capture, so this sees the touch before the list's pull-to-refresh does.
    document.addEventListener('touchstart', onStart, { passive: true, capture: true });
    document.addEventListener('touchmove', onMove, { passive: false, capture: true });
    document.addEventListener('touchend', onEnd, { capture: true });
    document.addEventListener('touchcancel', stop, { capture: true });
    return () => {
      stop();
      document.removeEventListener('touchstart', onStart, { capture: true });
      document.removeEventListener('touchmove', onMove, { capture: true });
      document.removeEventListener('touchend', onEnd, { capture: true });
      document.removeEventListener('touchcancel', stop, { capture: true });
    };
  }, [enabled]);

  return drag;
}

export function SwipeBackIndicator({ drag }: { drag?: { dx: number; y: number } }) {
  if (!drag) return null;
  const p = Math.min(1, drag.dx / THRESHOLD);
  return (
    <div
      className={`swipe-back ${p >= 1 ? 'ready' : ''}`}
      style={{ top: drag.y - 22, transform: `translateX(${-46 + p * 58}px)`, opacity: 0.35 + p * 0.65 }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 24 24" width="22" height="22">
        <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}
