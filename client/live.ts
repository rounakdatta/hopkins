// One live Today view per host, shared by everything that shows it. The sidebar row keeps it live
// (it is mounted whenever the app is), so the Today screen opens on the latest view at once, with no
// round trip, and an app holds one subscription to hopkins instead of two. When no feed is live (an
// app with no sidebar row, or its feed failed), the Today screen keeps one of its own.

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useRpc, useSubscription, type PluginSubscriptionState } from "@getpaseo/plugin/client";
import type { NoticedItem, TodayView } from "../shared/model";
import { noticedRpc, todayWatch } from "../shared/rpc";

type Status = PluginSubscriptionState["status"];

interface Shared {
  view: TodayView | null;
  /** Feeds mounted, and how each stands: the best one is the host's status. */
  feeds: Map<symbol, Status>;
  status: Status | "none";
  onView: Set<(view: TodayView) => void>;
}

const hosts = new Map<string, Shared>();
const changes = new Set<() => void>();

function shared(host: string): Shared {
  let entry = hosts.get(host);
  if (!entry) {
    entry = { view: null, feeds: new Map(), status: "none", onView: new Set() };
    hosts.set(host, entry);
  }
  return entry;
}

const RANK: Record<Status | "none", number> = { live: 3, connecting: 2, closed: 1, error: 0, none: -1 };

function restate(entry: Shared): void {
  let best: Status | "none" = "none";
  for (const s of entry.feeds.values()) if (RANK[s] > RANK[best]) best = s;
  if (best === entry.status) return;
  entry.status = best;
  for (const change of changes) change();
}

/** The latest view hopkins sent this host, if any yet. */
export function latestToday(host: string): TodayView | null {
  return shared(host).view;
}

/** Calls `listener` with each new view for this host; returns the unsubscribe. */
export function onToday(host: string, listener: (view: TodayView) => void): () => void {
  const entry = shared(host);
  entry.onView.add(listener);
  return () => void entry.onView.delete(listener);
}

/** How the host's best feed stands: "live" or "connecting" means views keep coming; "none" means no feed is mounted. */
export function useTodayStatus(host: string): Status | "none" {
  const subscribe = useCallback((change: () => void) => {
    changes.add(change);
    return () => void changes.delete(change);
  }, []);
  return useSyncExternalStore(subscribe, () => shared(host).status, () => "none" as const);
}

/** Keeps this host's Today view live while mounted, and hands each view to `onView` too. */
export function useTodayFeed(host: string, onView?: (view: TodayView) => void): PluginSubscriptionState {
  const latest = useRef(onView);
  latest.current = onView;
  const state = useSubscription(todayWatch, {}, (view: TodayView) => {
    const entry = shared(host);
    entry.view = view;
    for (const listener of entry.onView) listener(view);
    latest.current?.(view);
  });
  const id = useRef(Symbol("feed")).current;
  useEffect(() => {
    const entry = shared(host);
    entry.feeds.set(id, state.status);
    restate(entry);
  }, [host, id, state.status]);
  useEffect(
    () => () => {
      const entry = shared(host);
      entry.feeds.delete(id);
      restate(entry);
    },
    [host, id],
  );
  return state;
}

/** A feed with nothing to show: mounted by the Today screen only while no other feed is live. */
export function TodayFeed(props: { host: string }): null {
  useTodayFeed(props.host);
  return null;
}

// --- the noticed list -------------------------------------------------------------------------
// Today's view carries the first few noticed things; the review goes through all of them. The whole
// list is asked for once Today is on screen (after it is drawn), and again when the count moves, so
// the review opens at once without every update carrying it.

const noticed = new Map<string, { count: number; items: NoticedItem[] | null; asking: boolean }>();
const noticedChanges = new Set<() => void>();

/**
 * Every noticed thing for this host, asked for when `count` (Today's) is new: null while it is being
 * asked for; null too when asking failed (asked again only when the count moves), so the caller falls back.
 */
export function useNoticedList(host: string, count: number): { items: NoticedItem[] | null; loading: boolean } {
  const ask = useRpc(noticedRpc);
  const subscribe = useCallback((change: () => void) => {
    noticedChanges.add(change);
    return () => void noticedChanges.delete(change);
  }, []);
  const entry = useSyncExternalStore(subscribe, () => noticed.get(host) ?? null, () => null);
  useEffect(() => {
    if (count === 0) return;
    const known = noticed.get(host);
    if (known && (known.count === count || known.asking)) return;
    noticed.set(host, { count, items: known?.items ?? null, asking: true });
    void Promise.resolve(ask({}))
      .then((r) => noticed.set(host, { count, items: r.items, asking: false }))
      .catch(() => noticed.set(host, { count, items: null, asking: false }))
      .finally(() => {
        for (const change of noticedChanges) change();
      });
    for (const change of noticedChanges) change();
  }, [ask, host, count, entry?.asking]);
  if (count === 0) return { items: [], loading: false };
  return { items: entry?.count === count ? entry.items : null, loading: !entry || entry.asking || entry.count !== count };
}
