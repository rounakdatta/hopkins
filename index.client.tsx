import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { CueRow, cueRowSchema } from "./client/cue-row";
import { reportFocus } from "./client/focus";
import { followPlace } from "./client/place";
import { SettingsScreen } from "./client/settings-screen";
import { SidebarItem } from "./client/sidebar-item";
import { TodayScreen } from "./client/today-screen";
import { CUE_KIND, parseCue } from "./shared/cue";

export default function hopkins(client: PluginClientContext) {
  const place = followPlace(client);
  const cleanups = [
    () => place.stop(),
    reportFocus(client),
    client.addSettingsScreen({ id: "settings", title: "hopkins", icon: "Bell", Component: (props: PluginSurfaceProps) => <SettingsScreen {...props} place={place} /> }),
    client.addTimelineRenderer({ kind: CUE_KIND, version: 1, schema: cueRowSchema, Component: CueRow }),
    // hopkins's own prompts to its conversation render as a quiet line, not as a message you typed.
    client.addTimelineTransformer({
      id: "hopkins-cues",
      query: { itemType: "user_message" },
      transform: ({ item }) => {
        const cue = parseCue(item.text);
        return cue
          ? {
              items: [
                {
                  type: "plugin",
                  kind: CUE_KIND,
                  version: 1,
                  data: { kind: cue.kind, items: cue.items, ...(cue.status ? { status: cue.status } : {}), ...(cue.asks ? { asks: cue.asks.map((a) => ({ ...a })) } : {}) },
                },
              ],
            }
          : undefined;
      },
    }),
  ];

  // The row and its screen belong to the hopkins that keeps things. The app draws one row for all of a
  // user's computers, from the one whose chat is open: a helper with a row of its own, even an empty one,
  // would take the place of the real one while its chats are read.
  let shown: (() => unknown)[] = [];
  const hide = () => {
    for (const remove of shown.splice(0)) void remove();
  };
  const show = () => {
    if (place.now()?.helper) return hide();
    if (shown.length > 0) return;
    shown = [client.addScreen({ id: "today", title: "hopkins", Component: TodayScreen }), client.addSidebarHeaderItem({ id: "today", title: "hopkins", Component: SidebarItem })];
  };
  show(); // at once: it nearly always is the main one, and says so in a moment
  cleanups.push(place.subscribe(show), hide);
  return () => {
    for (const cleanup of cleanups) void cleanup();
  };
}
