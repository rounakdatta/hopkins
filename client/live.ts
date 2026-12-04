// One live Today view per host, shared by everything that shows it. The sidebar row keeps it live
// (it is mounted whenever the app is), so the Today screen opens on the latest view at once, with no
// round trip, and an app holds one subscription to hopkins instead of two. When no feed is live (an
// app with no sidebar row, or its feed failed), the Today screen keeps one of its own.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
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
// list is asked for once Today is on screen, and again whenever the server's key for it moves (any
// change to a suggestion moves it, whatever the count). While a newer list loads, the last one stays,
// so an open review is never swapped for a spinner. A failed ask is tried again a few times.

interface NoticedEntry {
  key: string;
  items: NoticedItem[] | null;
  asking: boolean;
  failures: number;
  /** When the list last came in, and when the last asks failed. */
  fetchedAt: number;
  failedAt: number;
  /** The ask this entry waits for: an older answer that lands late never overwrites a newer one. */
  ticket: number;
}
const noticed = new Map<string, NoticedEntry>();
const noticedChanges = new Set<() => void>();
const RETRY_MS = [3_000, 10_000];
/** After the tries failed, asked again only once this much has passed (and something asks: a review opening, Today again). */
const GIVE_UP_MS = 60_000;
let tickets = 0;

function tellNoticed(): void {
  for (const change of noticedChanges) change();
}

/**
 * Every noticed thing for this host, for Today's `count` and `key`. `items`: the newest list
 * fetched (the last one while a newer one loads; null only before the first arrives). `failed`: the
 * asks failed and there is no list to show. `maxAgeMs`: a list older than this is asked for again
 * (the review passes it: its time labels move with the clock); the old one shows meanwhile.
 */
export function useNoticedList(host: string, count: number, key: string, enabled = true, maxAgeMs?: number, tick = 0): { items: NoticedItem[] | null; loading: boolean; failed: boolean } {
  const ask = useRpc(noticedRpc);
  const subscribe = useCallback((change: () => void) => {
    noticedChanges.add(change);
    return () => void noticedChanges.delete(change);
  }, []);
  const entry = useSyncExternalStore(subscribe, () => noticed.get(host) ?? null, () => null);
  useEffect(() => {
    if (count === 0) {
      // Nothing waits: forget the list, so the next one is never an old copy.
      if (noticed.delete(host)) tellNoticed();
      return;
    }
    if (!enabled) return;
    const known = noticed.get(host);
    if (known?.asking) return;
    const now = Date.now();
    const same = known?.key === key;
    // Given up on a moment ago, or fresh enough: not asked again yet.
    if (same && known!.failures > 0 && now - known!.failedAt < GIVE_UP_MS) return;
    if (same && known!.items && (maxAgeMs === undefined || now - known!.fetchedAt < maxAgeMs)) return;
    const ticket = ++tickets;
    noticed.set(host, { key, items: known?.items ?? null, asking: true, failures: 0, fetchedAt: known?.fetchedAt ?? 0, failedAt: known?.failedAt ?? 0, ticket });
    tellNoticed();
    void (async () => {
      let failures = 0;
      let items: NoticedItem[] | null = null;
      for (;;) {
        try {
          items = (await ask({})).items;
          break;
        } catch {
          failures += 1;
          // A couple more tries, a little apart; then it waits to be asked again.
          if (failures > RETRY_MS.length) break;
          await new Promise((r) => setTimeout(r, RETRY_MS[failures - 1]));
        }
      }
      const current = noticed.get(host);
      if (current?.ticket !== ticket) return; // forgotten (nothing waits) or a newer ask took over
      // A failed refresh keeps the last list, and its age: the next ask (after the wait) tries again.
      const at = Date.now();
      noticed.set(host, items ? { key, items, asking: false, failures: 0, fetchedAt: at, failedAt: 0, ticket } : { ...current, key, asking: false, failures, failedAt: at });
      tellNoticed();
    })();
  }, [ask, host, count, key, enabled, maxAgeMs, tick, entry?.asking]);
  if (count === 0) return { items: [], loading: false, failed: false };
  const loading = !entry || entry.asking || entry.key !== key;
  return { items: entry?.items ?? null, loading, failed: !loading && !entry?.items && (entry?.failures ?? 0) > 0 };
}

/**
 * Asks for the whole noticed list a moment after Today opens (never during the open itself), so the
 * review opens at once. Draws nothing; only it redraws when the list arrives.
 */
export function NoticedPrefetch(props: { host: string; count: number; listKey: string }): null {
  const [go, setGo] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setGo(true), 1_500);
    return () => clearTimeout(timer);
  }, []);
  useNoticedList(props.host, props.count, props.listKey, go);
  return null;
}
