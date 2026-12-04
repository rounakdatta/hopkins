// Runs: every agent hopkins started for a task, one tap from each, newest first. What needs you
// comes first, then what is working; the finished ones fold away by day. The same runs are in
// Paseo's own search under their tasks' names, so this is the list, and the search is the shortcut.

import { useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { useSubscription } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { runsWatch } from "../shared/rpc";
import { allAtWork, filterRuns, groupRuns, runAsks, runLine, runsHeadline, type Run, type RunsView } from "../shared/runs";
import { Button, Card, Fold, Rows, Section, Spinner, type } from "./kit";
import { space, tabular, type Colors } from "./theme";

/** A filter earns its place once the list is longer than a glance. */
const FILTER_FROM = 8;

export function RunsList(props: { colors: Colors; phone: boolean; switcher: ReactNode; openAgent: ((agentId: string) => void) | null }) {
  const { colors, phone } = props;
  const [view, setView] = useState<RunsView | null>(null);
  const subscription = useSubscription(runsWatch, {}, setView);
  const [query, setQuery] = useState("");
  const shown = useMemo(() => (view ? groupRuns(filterRuns(view.runs, query)) : null), [view, query]);
  const all = useMemo(() => (view ? groupRuns(view.runs) : null), [view]);

  // Not loaded is not empty: a calm placeholder until the first list arrives.
  if (!view || !shown || !all) {
    return (
      <View style={{ gap: space.l }}>
        {props.switcher}
        <View style={{ paddingVertical: space.xl * 2, alignItems: "center" }}>
          {subscription.status === "error" ? (
            <Text style={[type.meta, { color: colors.foregroundMuted, textAlign: "center" }]}>hopkins isn't answering right now. It will catch up on its own; nothing is lost.</Text>
          ) : (
            <Spinner color={colors.foregroundMuted} large />
          )}
        </View>
      </View>
    );
  }

  const h = runsHeadline(all);
  const searching = query.trim().length > 0;
  const matches = shown.needsYou.length + shown.working.length + shown.finished.length;
  const open = props.openAgent;

  return (
    <View style={{ gap: phone ? space.l : space.xl, width: "100%" }}>
      {/* The caption row spans the page, as on Day, Week and Month (the switcher stays put); the list keeps a reading width. */}
      <View style={{ gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.s, flexWrap: "wrap" }}>
          <Text style={[type.meta, { color: colors.foregroundMuted, flex: 1 }]}>Each task's latest run, newest first</Text>
          {phone ? null : props.switcher}
        </View>
        <View style={{ gap: 6, maxWidth: 820 }}>
          <Text accessibilityRole="header" style={[type.headline, { color: colors.foreground }]}>
            {h.title}
          </Text>
          {h.detail ? <Text style={[type.title, { color: colors.foregroundMuted }]}>{h.detail}</Text> : null}
          {view.metrics ? <Text style={[type.small, tabular, { color: colors.foregroundMuted, paddingTop: 2 }]}>{view.metrics}</Text> : null}
        </View>
      </View>
      <View style={{ gap: phone ? space.l : space.xl, maxWidth: 820, width: "100%" }}>

      {view.runs.length >= FILTER_FROM ? <Filter colors={colors} query={query} onQuery={setQuery} /> : null}

      {searching && matches === 0 ? (
        <View style={{ gap: space.s, alignItems: "flex-start" }}>
          <Text style={[type.title, { color: colors.foregroundMuted }]}>{`No run matches “${query.trim()}”.`}</Text>
          <Button colors={colors} tone="secondary" compact label="Show every run" onPress={() => setQuery("")} />
        </View>
      ) : null}

      {shown.needsYou.length > 0 ? (
        <Section colors={colors} title="Needs you" count={shown.needsYou.length}>
          <Card colors={colors}>
            <Rows colors={colors}>
              {shown.needsYou.map((run) => (
                <RunRow key={run.id} run={run} colors={colors} open={open} />
              ))}
            </Rows>
          </Card>
        </Section>
      ) : null}

      {shown.working.length > 0 ? (
        <Section colors={colors} title={allAtWork(shown.working) ? "Working" : "Under way"} count={shown.working.length}>
          <Card colors={colors}>
            <Rows colors={colors}>
              {shown.working.map((run) => (
                <RunRow key={run.id} run={run} colors={colors} open={open} />
              ))}
            </Rows>
          </Card>
        </Section>
      ) : null}

      {shown.finished.length > 0 ? (
        // A search opens it: what was asked for is usually in here.
        <Fold colors={colors} title="Finished" count={shown.finished.length} open={searching ? true : undefined}>
          <View style={{ gap: space.l }}>
            {byDay(shown.finished).map(([day, runs]) => (
              <Section key={day} colors={colors} title={day}>
                <Card colors={colors}>
                  <Rows colors={colors}>
                    {runs.map((run) => (
                      <RunRow key={run.id} run={run} colors={colors} open={open} inDay />
                    ))}
                  </Rows>
                </Card>
              </Section>
            ))}
          </View>
        </Fold>
      ) : null}

      {view.runs.length > 0 ? (
        <Text style={[type.small, { color: colors.foregroundMuted, paddingHorizontal: space.xs }]}>
          {open ? "Each run is a conversation in Paseo too: History finds it by its task's name. A done run's tab closes by itself; tap it here to open it again." : "This app can't open a run from here; Paseo's History finds each one by its task's name."}
        </Text>
      ) : null}
      </View>
    </View>
  );
}

/** Finished runs by the day they ran, newest day first (the runs arrive newest first). */
function byDay(runs: Run[]): [string, Run[]][] {
  const days = new Map<string, Run[]>();
  for (const run of runs) days.set(run.day, [...(days.get(run.day) ?? []), run]);
  return [...days];
}

const STATE_WORDS: Record<Run["state"], string> = {
  "needs-you": "needs you",
  running: "working",
  done: "done",
  failed: "didn't work",
  cancelled: "cancelled",
  missed: "missed",
  scheduled: "waiting to start",
};

/** The row's label, as on Today: its time ("12:24pm"; "Yesterday 10:57pm" another day), or since when it has been at work. */
export function runLabel(run: Pick<Run, "state" | "day" | "time">): string {
  const at = run.day === "Today" ? run.time : `${run.day} ${run.time}`;
  return run.state === "running" ? `Since ${run.day === "Today" ? at : at.charAt(0).toLowerCase() + at.slice(1)}` : at;
}

/** The meta line: an icon only for what needs a look (a question, a stall, didn't work), as on Today. */
function RunMeta(props: { colors: Colors; run: Run; text: string; warning: boolean; lines: number }) {
  const { colors, run } = props;
  const icon = run.state === "failed" || props.warning ? "TriangleAlert" : run.state === "needs-you" ? "CircleAlert" : null;
  const tint = props.warning ? colors.statusWarning : colors.foregroundMuted;
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 5, minWidth: 0 }}>
      {icon ? (
        <View style={{ paddingTop: 3 }}>
          <Icon name={icon} size={12} color={tint} />
        </View>
      ) : null}
      <Text style={[type.meta, { color: tint, flexShrink: 1 }]} numberOfLines={props.lines}>
        {props.text}
      </Text>
    </View>
  );
}

function RunRow(props: { run: Run; colors: Colors; open: ((agentId: string) => void) | null; inDay?: boolean }) {
  const { run, colors } = props;
  const [hover, setHover] = useState(false);
  const line = runLine(run);
  const asks = runAsks(run);
  const open = props.open;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${run.title}: ${line.text && run.state !== "done" ? line.text : run.state === "needs-you" && run.unreported ? "stopped without saying how it went" : STATE_WORDS[run.state]}, ${run.when}. ${open ? "Open the run" : ""}`.trim()}
        disabled={!open}
        onPress={() => open?.(run.agentId)}
        onHoverIn={() => setHover(true)}
        onHoverOut={() => setHover(false)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.m,
          paddingHorizontal: space.l,
          paddingVertical: space.m,
          minHeight: 52,
          backgroundColor: hover && open ? colors.surface2 : "transparent",
        }}
      >
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={[type.small, tabular, { color: colors.foregroundMuted, fontWeight: "600", letterSpacing: 0.2 }]} numberOfLines={1}>
            {props.inDay ? run.time : runLabel(run)}
          </Text>
          <Text style={[type.title, { color: colors.foreground, fontWeight: asks ? "600" : "400" }]} numberOfLines={2}>
            {run.title}
          </Text>
          {line.text ? <RunMeta colors={colors} run={run} text={line.text} warning={line.tone === "warning"} lines={asks ? 3 : 2} /> : null}
        </View>
        {open ? <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} /> : null}
      </Pressable>
      {run.series ? <SeriesRuns run={run} colors={colors} open={open} /> : null}
      {open && run.tries?.length ? (
        // Earlier tries close with the last one; each still opens from here (beside the row's own
        // button, not inside it, so a screen reader reaches each).
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.s, paddingHorizontal: space.l, paddingBottom: space.m, marginTop: -space.s }}>
          <Text style={[type.small, { color: colors.foregroundMuted }]}>Earlier tries:</Text>
          {run.tries.map((t) => (
            <Pressable key={t.agentId} accessibilityRole="link" accessibilityLabel={`Open the earlier try of ${run.title} from ${t.time}`} onPress={() => open(t.agentId)} hitSlop={8}>
              <Text style={[type.small, tabular, { color: colors.accent, textDecorationLine: "underline" }]}>{t.time.replace(/^today /, "")}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

/**
 * A recurring task is one entry in Runs: under it, the repeat and how many runs it has had, and its
 * other runs folded away (newest first), each one tap from its conversation.
 */
function SeriesRuns(props: { run: Run; colors: Colors; open: ((agentId: string) => void) | null }) {
  const { run, colors, open } = props;
  const [shown, setShown] = useState(false);
  const earlier = run.earlier ?? [];
  return (
    <View style={{ gap: space.s, paddingHorizontal: space.l, paddingBottom: space.m, marginTop: -space.s }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <Icon name="Repeat" size={12} color={colors.accent} />
        <Text style={[type.small, { color: colors.foregroundMuted }]}>
          {run.series!.repeat} · {run.series!.runs === 1 ? "1 run" : `${run.series!.runs} runs`}
        </Text>
        {earlier.length ? (
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: shown }} accessibilityLabel={`${shown ? "Hide" : "Show"} the ${earlier.length} earlier runs of ${run.title}`} onPress={() => setShown(!shown)} hitSlop={8} style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
            <Text style={[type.small, { color: colors.accent }]}>{shown ? "Hide earlier runs" : `${earlier.length} earlier`}</Text>
            <Icon name={shown ? "ChevronUp" : "ChevronDown"} size={12} color={colors.accent} />
          </Pressable>
        ) : null}
      </View>
      {shown
        ? earlier.map((e) => (
            <Pressable key={e.id} accessibilityRole="link" disabled={!open} accessibilityLabel={`${run.title}, the run from ${e.when}: ${STATE_WORDS[e.state]}. ${open ? "Open it" : ""}`.trim()} onPress={() => open?.(e.agentId)} hitSlop={4}>
              <Text style={[type.small, { color: colors.foregroundMuted }]} numberOfLines={2}>
                <Text style={[tabular, { color: open ? colors.accent : colors.foregroundMuted }]}>{e.when.replace(/^today /, "")}</Text>
                {` · ${STATE_WORDS[e.state]}${e.report && e.state !== "running" ? `: ${e.report}` : ""}`}
              </Text>
            </Pressable>
          ))
        : null}
    </View>
  );
}

function Filter(props: { colors: Colors; query: string; onQuery: (q: string) => void }) {
  const { colors } = props;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.s,
        paddingHorizontal: space.m,
        minHeight: 40,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      <Icon name="Search" size={15} color={colors.foregroundMuted} />
      <TextInput
        value={props.query}
        onChangeText={props.onQuery}
        placeholder="Find a run"
        accessibilityLabel="Find a run by its task"
        autoCorrect={false}
        autoCapitalize="none"
        style={{ flex: 1, paddingVertical: space.s, fontSize: 15, color: colors.foreground, outlineStyle: "none" } as never}
      />
      {props.query ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Clear the search" onPress={() => props.onQuery("")} hitSlop={8}>
          <Icon name="X" size={15} color={colors.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}
