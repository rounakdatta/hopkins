// hopkins has one row in Paseo's sidebar. Runs, every agent it started, is a tab inside hopkins,
// beside Day, Week and Month; a link to Runs from when it had a row of its own still opens it.
// On a computer whose chats use the hopkins on another one it has no row at all.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { idleBackfill, type TodayItem, type TodayView } from "../shared/model";

// What the app hands a plugin (react, react-native, Paseo's kit) is not installed here, so it is
// stood in for: an element stays a plain { type, props } to read and press, an app component is its
// name, and the first state a component starts empty (null) with is the view the test gives it.
const stub = vi.hoisted(() => {
  const views: unknown[] = [];
  // Any name the code imports: a component (capitalised) is its name, anything else does nothing.
  const name = (key: string | symbol): key is string => typeof key === "string" && /^[A-Za-z]/.test(key) && key !== "then" && key !== "default";
  const host = (named: Record<string, unknown>) =>
    new Proxy(named, {
      get: (target, key) => (key in target ? target[key as string] : !name(key) ? undefined : /^[A-Z]/.test(key) ? key : () => undefined),
      has: (target, key) => key in target || name(key),
    });
  return { views, host, settings: undefined as unknown };
});
vi.mock("react/jsx-runtime", () => {
  const jsx = (type: unknown, props: unknown) => ({ type, props });
  return { jsx, jsxs: jsx, Fragment: "Fragment" };
});
vi.mock("react/jsx-dev-runtime", () => ({ jsxDEV: (type: unknown, props: unknown) => ({ type, props }), Fragment: "Fragment" }));
vi.mock("react", () =>
  stub.host({
    useState: (init: unknown) => [init === null && stub.views.length > 0 ? stub.views.shift() : typeof init === "function" ? (init as () => unknown)() : init, () => undefined],
    useRef: (current: unknown) => ({ current }),
    useMemo: (make: () => unknown) => make(),
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: (_subscribe: unknown, now: () => unknown) => now(),
    createContext: () => ({}),
    Children: { toArray: (c: unknown) => (Array.isArray(c) ? c : c == null ? [] : [c]) },
    isValidElement: (x: unknown) => typeof x === "object" && x !== null && "type" in x,
  }),
);
vi.mock("react-native", () => stub.host({ Platform: { OS: "web", select: (o: { web?: unknown; default?: unknown }) => o.web ?? o.default }, Easing: { bezier: () => (t: number) => t } }));
vi.mock("@getpaseo/plugin/client", () => stub.host({ useSubscription: () => ({ status: "ready" }), useSettings: () => stub.settings }));
vi.mock("@getpaseo/plugin/client/ui", () => stub.host({}));

import hopkins from "../index.client";
import { SidebarItem } from "../client/sidebar-item";
import { TodayScreen } from "../client/today-screen";
import { RunsList } from "../client/runs";
import { reportFocus } from "../client/focus";
import { followPlace } from "../client/place";
import { SettingsScreen } from "../client/settings-screen";
import { chatsOnHint, useAnotherHint } from "../client/words";
import type { PlaceView } from "../shared/calls";
import { settingsSchema, type HopkinsSettings } from "../shared/settings";

type El = { type: unknown; props: Record<string, unknown> };
const isEl = (x: unknown): x is El => typeof x === "object" && x !== null && "type" in x && "props" in x;
/** Every element a component drew, its own children and the elements it passes in props included. */
function elements(node: unknown): El[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isEl(node)) return [];
  return [node, ...Object.values(node.props).flatMap(elements)];
}
/** Draws what a component element draws, one level down. */
const draw = (el: El) => (el.type as (props: unknown) => unknown)(el.props);
/** Elements of the component of that name (an app component is its name already). */
const named = (name: string) => (el: El) => (typeof el.type === "function" ? el.type.name : el.type) === name;

const colors = new Proxy({ surface0: "#ffffff" }, { get: (t, k) => (k in t ? t[k as "surface0"] : "#777777") });
const now = Date.parse("2026-11-28T06:00:00Z");
const waiting: TodayItem = {
  id: "r1", text: "call the bank", scope: "personal", important: false, state: "scheduled", dueAt: now - 600_000, when: "Today 11am", repeat: null, source: null, firedAt: now - 600_000, seen: null, late: false, day: "Today", time: "11am",
};
const view = (): TodayView => ({
  generatedAt: now, tz: "Asia/Kolkata", date: "2026-11-28", dateLabel: "Saturday 28 November",
  waiting: [waiting], today: [], upcoming: [], someday: [], recentlyClosed: [],
  health: { running: true, lastTickAt: now, threadAgentId: "thread", connected: true, problems: [] },
  counts: { waiting: 1, today: 0 }, noticed: [], noticing: { available: false, backfill: idleBackfill() },
  recaps: { morning: null, evening: null }, snoozeOptions: [], rhythms: [], tasks: [], machine: [], basket: [], yesterday: null,
});

function sidebar(currentScreen: { screenId: string; params: Record<string, string> } | null) {
  const openScreen = vi.fn();
  stub.views.push(view());
  const rows = elements(SidebarItem({ theme: { colors }, currentScreen, openScreen } as never)).filter((e) => e.type === "SidebarRow");
  return { rows, openScreen };
}

function screen(params: Record<string, string>, compact = false, shown: TodayView = view()) {
  stub.views.push(shown);
  return elements(TodayScreen({ theme: { colors }, host: { id: "srv" }, layout: { compact }, navigation: { openAgent: vi.fn() }, params } as never));
}

/** The tabs of the screen's switcher, and what a press on each one picks. */
function tabs(found: El[]) {
  const switchers = found.filter(named("ScaleSwitch"));
  expect(switchers.length).toBeGreaterThan(0);
  return switchers.map((s) => {
    const onScale = vi.fn();
    const pressables = elements(draw({ ...s, props: { ...s.props, onScale } })).filter((e) => e.type === "Pressable");
    return pressables.map((p) => {
      (p.props.onPress as () => void)();
      return [p.props.accessibilityLabel, onScale.mock.lastCall?.[0]];
    });
  });
}

beforeEach(() => void stub.views.splice(0));

describe("hopkins in Paseo's sidebar", () => {
  it("is one item with one row, hopkins with its badge, and no Runs row beside it", () => {
    const added: Record<string, { title?: string; Component?: unknown }[]> = {};
    const client = new Proxy({}, { get: (_, name: string) => (arg: { title?: string }) => ((added[name] ??= []).push(arg), () => undefined) });
    hopkins(client as never);
    // Whichever way a plugin adds to the sidebar (header item, footer item, view), hopkins adds one thing.
    expect(Object.entries(added).filter(([name]) => /sidebar/i.test(name)).map(([name, items]) => [name, items.length])).toEqual([["addSidebarHeaderItem", 1]]);
    expect(added.addSidebarHeaderItem?.map((i) => i.title)).toEqual(["hopkins"]);
    expect(added.addSidebarHeaderItem?.[0]?.Component).toBe(SidebarItem);

    const { rows } = sidebar(null);
    expect(rows.map((r) => r.props.label)).toEqual(["hopkins"]);
    // The badge: one thing needs you.
    expect(elements(rows[0]!.props.trailing).some((e) => e.props.children === "1")).toBe(true);
  });

  it("stays lit on every tab of hopkins, Runs included, and a press opens it on Day, afresh", () => {
    for (const params of [{}, { view: "runs" }] as Record<string, string>[]) {
      const { rows, openScreen } = sidebar({ screenId: "today", params });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.props.active).toBe(true);
      (rows[0]!.props.onPress as () => void)();
      expect(openScreen).toHaveBeenCalledWith({ screenId: "today", params: { at: expect.any(String) } });
    }
    expect(sidebar({ screenId: "settings", params: {} }).rows[0]!.props.active).toBe(false);
  });
});

describe("Runs, inside hopkins", () => {
  it("is a tab of the screen's switcher on Day, on a desktop and on a phone", () => {
    for (const compact of [false, true]) {
      const found = screen({}, compact);
      expect(found.some(named(RunsList.name))).toBe(false);
      for (const tab of tabs(found)) expect(tab).toEqual([["Day", "day"], ["Week", "week"], ["Month", "month"], ["Runs", "runs"]]);
    }
  });

  it("is offered on an empty desk too once there are runs, the old row's only other way in; a first run stays calm", () => {
    const nothing = (): TodayView => ({ ...view(), waiting: [], counts: { waiting: 0, today: 0 } });
    for (const compact of [false, true]) {
      for (const tab of tabs(screen({}, compact, { ...nothing(), hasRuns: true }))) expect(tab).toContainEqual(["Runs", "runs"]);
      const first = screen({}, compact, nothing());
      expect(first.filter(named("ScaleSwitch"))).toEqual([]);
      expect(first.some(named("FirstRun"))).toBe(true);
    }
  });

  it("opens from a link to Runs, as the old Runs row made, with the switcher there to go back", () => {
    for (const compact of [false, true]) {
      const found = screen({ view: "runs", at: "1" }, compact);
      expect(found.filter(named(RunsList.name))).toHaveLength(1);
      expect(tabs(found).flat().map(([label]) => label)).toContain("Day");
    }
  });
});

/** The app's side of a hopkins: what it has added right now, and the line it follows its place on. */
function app() {
  const there = new Map<string, unknown>();
  const lines: { say: (p: PlaceView) => void; close: () => void; released: boolean }[] = [];
  const add = (kind: string) => (c: { id?: string; kind?: string }) => {
    const key = `${kind} ${c.id ?? c.kind}`;
    if (there.has(key)) throw new Error(`${key} is there already`);
    there.set(key, c);
    return () => void there.delete(key);
  };
  const client = {
    addScreen: add("screen"), addSidebarHeaderItem: add("row"), addSettingsScreen: add("settings"), addTimelineRenderer: add("renderer"), addTimelineTransformer: add("transformer"),
    composers: () => [],
    rpc: async () => ({ ok: true }),
    subscribe: (_contract: unknown, _input: unknown, onEvent: (p: PlaceView) => void, options: { onClosed: () => void }) => {
      const line = { say: onEvent, close: options.onClosed, released: false };
      lines.push(line);
      return Object.assign(() => void (line.released = true), { ready: Promise.resolve(), release: async () => undefined });
    },
  };
  return { client: client as never, has: () => [...there.keys()].filter((k) => /^(screen|row)/.test(k)), there, lines };
}
const place = (over: Partial<PlaceView> = {}): PlaceView => ({ helper: false, heard: false, open: 0, computers: [], ...over });

describe("the app on a computer whose chats use the hopkins on another one", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("has no row and no Today there: the app draws one row for all computers, and it must stay the real one's", () => {
    const a = app();
    const stop = hopkins(a.client);
    expect(a.has()).toEqual(["screen today", "row today"]); // at once, before anything is known
    a.lines[0]!.say(place({ helper: true }));
    expect(a.has()).toEqual([]);
    expect(a.there.has("settings settings")).toBe(true); // the way back
    // It keeps things again: the line ends, is asked for again, and says so.
    a.lines[0]!.close();
    vi.advanceTimersByTime(500);
    expect(a.lines).toHaveLength(2);
    expect(a.has()).toEqual([]);
    a.lines[1]!.say(place());
    a.lines[1]!.say(place({ open: 3 })); // shown once, however often it speaks
    expect(a.has()).toEqual(["screen today", "row today"]);
    stop();
    expect(a.there.size).toBe(0);
    expect(a.lines[1]!.released).toBe(true);
  });

  it("asks a hopkins that does not answer again, a little later each time, and never after it is gone", () => {
    const a = app();
    const p = followPlace(a.client);
    for (const wait of [500, 2_000, 5_000, 15_000, 30_000, 30_000]) {
      const asked = a.lines.length;
      a.lines.at(-1)!.close();
      vi.advanceTimersByTime(wait - 1);
      expect(a.lines).toHaveLength(asked);
      vi.advanceTimersByTime(1);
      expect(a.lines).toHaveLength(asked + 1);
    }
    a.lines.at(-1)!.close();
    p.stop();
    vi.advanceTimersByTime(60_000);
    expect(a.lines).toHaveLength(7);
  });
});

describe("the run the app has in view", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("is told when it changes, and every 30 seconds while it stays", () => {
    let shown: string | null = "t_1";
    const told: string[] = [];
    const run = (task: string) => ({ context: "agent", agent: { metadata: { "hopkins.task": task } } });
    const stop = reportFocus({ composers: (() => (shown === "?" ? [{ context: "agent", agent: { metadata: {} } }] : shown ? [run(shown)] : [])) as never, rpc: (async (_c: unknown, { task }: { task: string }) => void told.push(task)) as never });
    expect(told).toEqual(["t_1"]);
    vi.advanceTimersByTime(29_000);
    expect(told).toEqual(["t_1"]);
    vi.advanceTimersByTime(1_000);
    expect(told).toEqual(["t_1", "t_1"]);
    shown = "t_2";
    vi.advanceTimersByTime(5_000);
    expect(told).toEqual(["t_1", "t_1", "t_2"]);
    for (const other of [null, "?"]) {
      shown = other; // another chat, or none: nothing to tell
      vi.advanceTimersByTime(60_000);
    }
    expect(told).toHaveLength(3);
    shown = "t_2"; // back: told at once, not only after the 30 seconds
    vi.advanceTimersByTime(5_000);
    expect(told).toHaveLength(4);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(told).toHaveLength(4);
  });

  it("is simply not told in an app that does not say, or while hopkins does not answer", async () => {
    const old = reportFocus({ composers: () => { throw new Error("no composers here"); }, rpc: (() => { throw new Error("never asked"); }) as never });
    old();
    const away = reportFocus({ composers: (() => [{ context: "agent", agent: { metadata: { "hopkins.task": "t_1" } } }]) as never, rpc: () => Promise.reject(new Error("offline")) });
    await vi.advanceTimersByTimeAsync(31_000);
    away();
  });
});

describe("settings: more than one computer", () => {
  const heron = (over: object = {}) => ({ id: "srv_p", name: "heron", online: true, served: false, listening: false, ...over });
  /** The section's switches, by label, and what a press on one saves. */
  function settings(values: Partial<HopkinsSettings>, view: PlaceView | null) {
    const save = vi.fn(async (_next: HopkinsSettings, _revision: string) => undefined);
    stub.settings = { status: "ready", values: settingsSchema.parse(values), revision: "7", save };
    const found = elements(SettingsScreen({ theme: { colors }, place: { now: () => view, subscribe: () => () => undefined, stop: () => undefined } } as never));
    const sections = found.filter((e) => e.type === "SettingsSection").map((e) => e.props.title);
    const section = found.find((e) => e.type === "SettingsSection" && e.props.title === "More than one computer")!;
    const switches = elements(section.props.children).filter((e) => e.type === "SettingsSwitch");
    return { sections, switches, press: (label: string, on: boolean) => {
      (switches.find((s) => s.props.label === label)!.props.onValueChange as (on: boolean) => void)(on);
      return save.mock.lastCall![0];
    } };
  }

  it("on one computer alone it offers only what a second one needs, last of all", () => {
    const s = settings({}, place({ open: 2 }));
    expect(s.sections.at(-1)).toBe("More than one computer");
    expect(s.switches.map((x) => [x.props.label, x.props.value])).toEqual([["Use the hopkins on another computer", false]]);
    expect(s.press("Use the hopkins on another computer", true).useAnother).toBe(true);
  });

  it("lets the chats of each connected computer in, by its id, and out again however it was named", () => {
    const s = settings({ chatsFrom: ["egret"] }, place({ computers: [heron(), { ...heron({ served: true }), id: "srv_h", name: "Egret" }] }));
    expect(s.switches.map((x) => [x.props.label, x.props.value])).toEqual([["Chats on heron", false], ["Chats on Egret", true], ["Use the hopkins on another computer", false]]);
    expect(s.press("Chats on heron", true).chatsFrom).toEqual(["egret", "srv_p"]);
    expect(s.press("Chats on Egret", false).chatsFrom).toEqual([]);
  });

  it("shows nothing else where another hopkins does the work, and the way back", () => {
    const s = settings({ useAnother: true }, place({ helper: true, heard: true, open: 1 }));
    expect(s.sections).toEqual(["More than one computer"]);
    expect(s.switches.map((x) => [x.props.label, x.props.value])).toEqual([["Use the hopkins on another computer", true]]);
    expect(s.press("Use the hopkins on another computer", false).useAnother).toBe(false);
  });

  it("says how it stands, and what is still missing on which computer", () => {
    expect(chatsOnHint(heron())).toBe("They can set reminders and tasks with this hopkins. They see only their own, and their tasks run there.");
    expect(chatsOnHint(heron({ served: true, listening: true }))).toBe("Connected.");
    expect(chatsOnHint(heron({ served: true }))).toBe("Not connected yet: in hopkins's settings on heron, turn on “Use the hopkins on another computer”.");
    expect(chatsOnHint(heron({ served: true, online: false }))).toBe("heron is offline. It connects by itself when it is back.");
    expect(useAnotherHint(false, place())).toBe("For a second computer: its chats use your main hopkins, and this one keeps nothing.");
    expect(useAnotherHint(false, place({ open: 1 }))).toContain("1 thing still open here would wait until you turn it off again.");
    expect(useAnotherHint(true, place({ helper: true, heard: true }))).toBe("Connected. Reminders and tasks from the chats here are kept there.");
    expect(useAnotherHint(true, place({ helper: true, open: 2 }))).toBe("Not connected yet: in hopkins's settings on the other computer, turn on the chats on this one. 2 things set here before wait until you turn this off.");
    // Just switched, not known yet: nothing is claimed.
    expect(useAnotherHint(true, null)).toBe("");
    expect(useAnotherHint(true, place())).toBe("");
  });
});
