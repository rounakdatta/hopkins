// The role hopkins has on this app's host (docs/design/computers.md), live: the main one shows its row and
// its Today screen, a helper shows neither, and the settings say how the user's computers stand.

import { useSyncExternalStore } from "react";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { PlaceView } from "../shared/calls";
import { placeWatch } from "../shared/rpc";

/** Asked again after it ended: at once when hopkins changed its role, a little later each time when it does not answer. */
const AGAIN_MS = [500, 2_000, 5_000, 15_000, 30_000];

export interface Place {
  /** The latest view, null until there is one. */
  now(): PlaceView | null;
  subscribe(listener: () => void): () => void;
  stop(): void;
}

/** Follows the host's hopkins for as long as the app has it. */
export function followPlace(client: Pick<PluginClientContext, "subscribe">): Place {
  let view: PlaceView | null = null;
  let stopped = false;
  let tries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let release: () => void = () => undefined;
  const listeners = new Set<() => void>();
  const ask = () => {
    if (stopped) return;
    const again = () => {
      if (stopped) return;
      clearTimeout(timer);
      timer = setTimeout(ask, AGAIN_MS[Math.min(tries, AGAIN_MS.length - 1)]);
      tries += 1;
    };
    try {
      const handle = client.subscribe(
        placeWatch,
        {},
        (next) => {
          tries = 0;
          view = next;
          for (const listener of listeners) listener();
        },
        { onClosed: again },
      );
      handle.ready.catch(() => undefined); // onClosed is told too
      release = handle;
    } catch {
      again();
    }
  };
  ask();
  return {
    now: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      release();
    },
  };
}

export const usePlace = (place: Place): PlaceView | null => useSyncExternalStore(place.subscribe, place.now, place.now);
