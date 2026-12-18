/**
 * Pull to refresh.
 *
 * The app scrolls inside the list and the reader, not the page, so the browser's
 * own pull-to-refresh never fires — and the Mac app has no reload button at all.
 * This adds it to a scroll container: pulled down from the top, an arrow appears in
 * the space above and turns with the pull; let go past the threshold and it spins
 * while `onRefresh` runs. It refreshes data, not the page, so whatever is open,
 * filtered or half-typed stays put.
 *
 * Two inputs drive it:
 *  - a finger on a touch screen;
 *  - two fingers on a trackpad in the Mac app. Wheel events carry no "finger lifted",
 *    so a gesture ends when the events stop. Only a gesture that *starts* at the top
 *    counts: a fling that scrolls up into the top keeps sending events, and that must
 *    not refresh.
 */
import { useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';

/** How far the indicator must be pulled for a release to refresh, in px. */
const THRESHOLD = 64;
const MAX_PULL = 110;
/** The indicator moves this many px per px the finger moves. */
const TOUCH_RESISTANCE = 0.5;
/** …and per px of trackpad scroll, which runs further than a finger for the same feel. */
const WHEEL_RESISTANCE = 0.35;
/** No wheel event for this long ends a trackpad gesture. */
const WHEEL_IDLE_MS = 160;
/** Long enough to be seen, even when the data comes back at once. */
const MIN_SPIN_MS = 600;
/** Where the indicator rests while it spins. */
const REST = 54;

export type PullState = 'idle' | 'pulling' | 'ready' | 'refreshing';

/** A panel puts its own reload here, so a pull refreshes what it shows without losing its state. */
export type ReloadHandle = MutableRefObject<(() => Promise<void>) | undefined>;

const inMacApp = () => typeof navigator !== 'undefined' && navigator.userAgent.includes('MONOLITH-Mac');

/** True if the gesture would scroll something rather than pull: the container or a scroller inside it is not at its top. */
function scrolled(target: EventTarget | null, root: HTMLElement): boolean {
  for (let n = target instanceof Element ? target : null; n && n !== root; n = n.parentElement) {
    if (n.scrollTop > 0) return true;
  }
  return root.scrollTop > 0;
}

const excluded = (target: EventTarget | null) => target instanceof Element && !!target.closest('[data-no-pull]');

/**
 * Returns a callback ref for the scroll container. A callback ref rather than a ref
 * object, because the container may only appear later (after sign-in), and the
 * listeners must follow it.
 */
export function usePullToRefresh(onRefresh: () => Promise<unknown>) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [pull, setPull] = useState(0);
  const [state, setState] = useState<PullState>('idle');
  const latest = useRef(onRefresh);
  latest.current = onRefresh;

  useEffect(() => {
    if (!el) return;
    const touch = window.matchMedia('(hover: none) and (pointer: coarse)').matches;
    const wheel = inMacApp();
    if (!touch && !wheel) return;

    let current = 0;
    let busy = false;

    const show = (px: number) => {
      current = Math.max(0, Math.min(MAX_PULL, px));
      setPull(current);
      setState(current === 0 ? 'idle' : current >= THRESHOLD ? 'ready' : 'pulling');
    };
    const release = () => {
      if (current < THRESHOLD) {
        show(0);
        return;
      }
      busy = true;
      current = 0;
      setPull(REST);
      setState('refreshing');
      const started = Date.now();
      void Promise.resolve()
        .then(() => latest.current())
        .catch(() => undefined) // the panels show their own errors
        .then(() => new Promise((r) => setTimeout(r, Math.max(0, MIN_SPIN_MS - (Date.now() - started)))))
        .then(() => {
          busy = false;
          setPull(0);
          setState('idle');
        });
    };

    // ---- touch
    let start: { x: number; y: number } | undefined;
    let vertical: boolean | undefined;
    const onTouchStart = (e: TouchEvent) => {
      start = undefined;
      if (busy || e.touches.length !== 1 || excluded(e.target) || scrolled(e.target, el)) return;
      start = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY };
      vertical = undefined;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!start) return;
      const dx = e.touches[0]!.clientX - start.x;
      const dy = e.touches[0]!.clientY - start.y;
      // A sideways swipe is not a pull; decide once, on the first real movement.
      if (vertical === undefined && Math.abs(dx) + Math.abs(dy) > 6) vertical = Math.abs(dy) > Math.abs(dx);
      if (vertical === false || dy <= 0) {
        if (vertical === false) start = undefined;
        if (current) show(0);
        return;
      }
      // Held, so neither the container bounces nor the browser's own refresh starts.
      if (e.cancelable) e.preventDefault();
      show(dy * TOUCH_RESISTANCE);
    };
    const onTouchEnd = () => {
      if (!start) return;
      start = undefined;
      release();
    };

    // ---- trackpad (Mac app)
    let armed = false;
    let lastWheel = 0;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const onWheel = (e: WheelEvent) => {
      const now = Date.now();
      const fresh = now - lastWheel > WHEEL_IDLE_MS;
      lastWheel = now;
      if (fresh) armed = !busy && !excluded(e.target) && !scrolled(e.target, el);
      // Pinch-zoom arrives as ctrl+wheel; sideways is the back/forward swipe.
      if (!armed || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      if (dy >= 0 && current === 0) {
        armed = false; // scrolling down into the content, as usual
        return;
      }
      e.preventDefault();
      show(current - dy * WHEEL_RESISTANCE);
      clearTimeout(idle);
      idle = setTimeout(() => {
        armed = false;
        release();
      }, WHEEL_IDLE_MS);
    };

    if (touch) {
      el.addEventListener('touchstart', onTouchStart, { passive: true });
      el.addEventListener('touchmove', onTouchMove, { passive: false });
      el.addEventListener('touchend', onTouchEnd);
      el.addEventListener('touchcancel', onTouchEnd);
    }
    if (wheel) el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      clearTimeout(idle);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      el.removeEventListener('wheel', onWheel);
    };
  }, [el]);

  return { ref: setEl, pull, state };
}

/** The space above the content, with the turning arrow. Render it as the container's first child. */
export function PullIndicator({ pull, state }: { pull: number; state: PullState }) {
  return (
    <div className={`ptr ${state}`} style={{ height: pull }} data-ptr={state}>
      {state === 'refreshing' && (
        <span className="sr-only" role="status">
          새로고침 중
        </span>
      )}
      <svg
        className="ptr-icon"
        viewBox="0 0 24 24"
        width="24"
        height="24"
        aria-hidden="true"
        style={state === 'refreshing' ? undefined : { transform: `rotate(${pull * 3.2}deg)`, opacity: Math.min(1, pull / THRESHOLD) }}
      >
        <path d="M20 12a8 8 0 1 1-2.34-5.66" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
        <path d="M20 4v5h-5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}
