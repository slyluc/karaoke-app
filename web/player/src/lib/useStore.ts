import { useCallback, useRef, useSyncExternalStore } from "react";
import { shallowEqual, type Store } from "./store";

/**
 * Subscribe a component to a slice of a store. The selector may return a new object
 * each time; the component only re-renders when the slice is not shallowly equal.
 */
export function useStore<T extends object, S>(store: Store<T>, selector: (state: T) => S): S {
  const last = useRef<{ state: T; slice: S } | null>(null);
  const getSnapshot = useCallback((): S => {
    const state = store.get();
    const cached = last.current;
    if (cached && cached.state === state) return cached.slice;
    const slice = selector(state);
    if (cached && shallowEqual(cached.slice, slice)) {
      last.current = { state, slice: cached.slice };
      return cached.slice;
    }
    last.current = { state, slice };
    return slice;
    // The selector is expected to be a pure function of the state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store]);
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
