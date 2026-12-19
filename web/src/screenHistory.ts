/**
 * Going back on a phone, on the browser's own history.
 *
 * A phone shows one screen at a time — the list, a meeting, TODO, ONTOLOGY, one
 * node of it — and people go back the way their phone goes back: the edge swipe,
 * Android's back button, the 「‹」 bar. Each of those ends in `history.back()` (or
 * arrives as `popstate`), so every screen the user moves to is pushed as a history
 * entry carrying what it showed, and `popstate` puts that back.
 *
 * The list is the root: reaching it any other way (a panel closed, a meeting
 * deleted) unwinds the entries instead of piling one on top, and moving to the
 * screen just below is a step back rather than a new entry. Wider screens show the
 * list and the reader together and keep no history.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export const ROOT = 'list';

interface Entry<S> {
  depth: number;
  key: string;
  snap: S;
}

function read<S>(state: unknown): Entry<S> | undefined {
  const entry = (state as { monolith?: Entry<S> } | null)?.monolith;
  return entry && typeof entry.depth === 'number' ? entry : undefined;
}

/**
 * @param key   names the screen shown now; a change of key is a move to another screen.
 *              Undefined while between screens: nothing is recorded.
 * @param snap  enough to show that screen again
 * @param apply shows a snapshot; `undefined` is the root
 * @param enabled false on wide screens
 */
export function useScreenHistory<S>(key: string | undefined, snap: S, apply: (snap?: S) => void, enabled: boolean) {
  /** The key of each entry below the current one, as far as this page has seen them. */
  const keys = useRef<string[]>([ROOT]);
  const [depth, setDepth] = useState(() => read<S>(history.state)?.depth ?? 0);
  const latest = useRef({ snap, apply });
  latest.current = { snap, apply };

  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const entry = read<S>(e.state);
      setDepth(entry?.depth ?? 0);
      latest.current.apply(entry?.snap);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    if (!enabled || key === undefined) return;
    const current = read<S>(history.state);
    const d = current?.depth ?? 0;
    if ((current?.key ?? ROOT) === key) return; // arrived here by popstate, or nothing moved
    if (key === ROOT) {
      if (d > 0) history.go(-d);
      return;
    }
    if (d > 0 && keys.current[d - 1] === key) {
      history.back();
      return;
    }
    history.pushState({ monolith: { depth: d + 1, key, snap: latest.current.snap } }, '');
    keys.current[d + 1] = key;
    keys.current.length = d + 2;
    setDepth(d + 1);
  }, [enabled, key]);

  /** One screen back; from a screen with no entry under it (after a reload), to the list. */
  const back = useCallback(() => {
    if ((read(history.state)?.depth ?? 0) > 0) history.back();
    else latest.current.apply(undefined);
  }, []);

  /** Where `back` goes: a key, or undefined when this page never saw that entry. */
  const backKey: string | undefined = depth > 0 ? keys.current[depth - 1] : ROOT;
  return { back, backKey };
}

/** Tracks a media query. */
export function useMedia(query: string) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatches(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return matches;
}
