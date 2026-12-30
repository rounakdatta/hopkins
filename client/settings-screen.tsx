import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsInput, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { BILL_CALL_DAYS, BILL_STATUSES, billStatusesText, daysBeforeDue, hopkinsSettings, parseBillStatuses, parseCallDays, type HopkinsSettings } from "../shared/settings";
import { Spinner, type } from "./kit";
import { usePlace, type Place } from "./place";
import { space } from "./theme";
import { chatsOnHint, useAnotherHint } from "./words";

const REPING = ["15", "30", "60", "120"] as const;
const IMPORTANT_FROM = [3, 2, 1, 0];

/** Settings → Plugins → hopkins. Text fields save shortly after you stop typing. */
export function SettingsScreen(props: PluginSurfaceProps & { place: Place }) {
  const settings = useSettings(hopkinsSettings);
  const place = usePlace(props.place);
  const colors = props.theme.colors;
  const pending = useRef<Partial<HopkinsSettings>>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // What is wrong with a text field as typed: it is not saved until it reads.
  const [wrong, setWrong] = useState<{ billCallDays?: string; billStatuses?: string }>({});

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  if (settings.status === "loading") {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
        <Spinner color={props.theme.colors.foregroundMuted} large />
      </View>
    );
  }
  if (settings.status === "error") {
    return <Text style={[type.meta, { color: colors.foregroundMuted, padding: space.l }]}>Couldn't load the settings: {settings.error}</Text>;
  }
  if (settings.status === "invalid") {
    return <Text style={{ color: colors.foreground, padding: space.l }}>The saved settings are not valid ({settings.error}). Reset them from the plugin menu.</Text>;
  }

  const values = settings.values;
  const revision = settings.revision;
  const saveNow = (patch: Partial<HopkinsSettings>) => {
    // Fold in anything still waiting from a text field, so one save carries both against this revision.
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const next = { ...values, ...pending.current, ...patch };
    pending.current = {};
    void settings.save(next, revision);
  };
  const saveSoon = (patch: Partial<HopkinsSettings>) => {
    pending.current = { ...pending.current, ...patch };
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const next = pending.current;
      pending.current = {};
      void settings.save({ ...values, ...next }, revision);
    }, 700);
  };

  // Whose chats use this hopkins, or that this computer's use another one's.
  const computers = (
    <SettingsSection title="More than one computer">
      {(values.useAnother ? [] : (place?.computers ?? [])).map((c) => (
        <SettingsSwitch
          key={c.id}
          label={`Chats on ${c.name}`}
          hint={chatsOnHint(c)}
          value={c.served}
          onValueChange={(on) => {
            // Named by hand it may be there by its name; from here it goes by its id, which stays when the name changes.
            const others = values.chatsFrom.filter((x) => x !== c.id && x.trim().toLowerCase() !== c.name.toLowerCase());
            saveNow({ chatsFrom: on ? [...others, c.id] : others });
          }}
        />
      ))}
      <SettingsSwitch label="Use the hopkins on another computer" hint={useAnotherHint(values.useAnother, place)} value={values.useAnother} onValueChange={(useAnother) => saveNow({ useAnother })} />
    </SettingsSection>
  );
  const notSaved = settings.saveError ? <Text style={{ color: colors.statusDanger }}>Not saved: {settings.saveError}</Text> : null;

  // Nothing else applies here while another hopkins does the work.
  if (values.useAnother) {
    return (
      <ScrollView contentContainerStyle={{ padding: space.l, gap: space.xl }}>
        {notSaved}
        {computers}
      </ScrollView>
    );
  }

  return (
    <ScrollView contentContainerStyle={{ padding: space.l, gap: space.xl }}>
      {notSaved}

      <SettingsSection title="Time">
        <SettingsInput
          label="Time zone"
          hint="An IANA name such as Asia/Kolkata. Leave empty to use this computer's zone."
          initialValue={values.timezone}
          placeholder="Asia/Kolkata"
          onChangeText={(timezone) => saveSoon({ timezone: timezone.trim() })}
        />
        <SettingsInput
          label="Morning"
          hint="Used when only a day is given (“tomorrow”) and for “morning”."
          initialValue={values.morning}
          placeholder="09:00"
          onChangeText={(morning) => saveSoon({ morning: morning.trim() })}
        />
        <SettingsInput
          label="Evening"
          hint="Used for “evening” and “tonight”."
          initialValue={values.evening}
          placeholder="19:00"
          onChangeText={(evening) => saveSoon({ evening: evening.trim() })}
        />
        <SettingsSelect
          label="Clock"
          value={values.clock}
          options={[
            { label: "12-hour (6:30pm)", value: "12h" },
            { label: "24-hour (18:30)", value: "24h" },
          ]}
          onValueChange={(clock) => saveNow({ clock })}
        />
      </SettingsSection>

      <SettingsSection title="Work and personal">
        <SettingsInput
          label="Work folders"
          hint="Agents working inside these folders tag their reminders as work. Separate with commas."
          initialValue={values.workRoots.join(", ")}
          placeholder="~/work"
          onChangeText={(text) =>
            saveSoon({
              workRoots: text
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean),
            })
          }
        />
      </SettingsSection>

      <SettingsSection title="Reminders">
        <SettingsSelect
          label="Ping important ones again after"
          hint="Only if you haven't opened the reminder, and only once."
          value={String(values.importantRepingMinutes) as (typeof REPING)[number]}
          options={REPING.map((m) => ({ label: m === "60" ? "1 hour" : m === "120" ? "2 hours" : `${m} minutes`, value: m }))}
          onValueChange={(m) => saveNow({ importantRepingMinutes: Number(m) })}
        />
        <SettingsSwitch
          label="Pause deliveries"
          hint="Reminders still queue up and arrive when you turn this off."
          value={values.paused}
          onValueChange={(paused) => saveNow({ paused })}
        />
      </SettingsSection>

      <SettingsSection title="Bills">
        <SettingsInput
          label="Feed"
          hint="An address that lists your bills as JSON (see README). Each unpaid one stays under “Needs you” and closes by itself once the feed has it paid. Leave empty for none."
          initialValue={values.billsUrl}
          placeholder="http://bills.local/api/bills"
          onChangeText={(billsUrl) => saveSoon({ billsUrl: billsUrl.trim() })}
        />
        <SettingsInput
          label="Comes back"
          hint="Days before it's due, each in the morning; 0 is the day itself. Separate with commas. Leave empty for the usual 3, 1, 0."
          error={wrong.billCallDays}
          initialValue={values.billCallDays.join(", ")}
          placeholder={BILL_CALL_DAYS.join(", ")}
          onChangeText={(text) => {
            const days = parseCallDays(text);
            setWrong((w) => ({ ...w, billCallDays: typeof days === "string" ? days : undefined }));
            if (typeof days !== "string") saveSoon({ billCallDays: days });
          }}
        />
        <SettingsSwitch
          label="And each day it's late"
          value={values.billCallLate}
          onValueChange={(billCallLate) => saveNow({ billCallLate })}
        />
        <SettingsSelect
          label="Important from"
          hint="One more ping if you haven't opened it, and Later never sleeps through its calls."
          value={String(values.billImportantDays)}
          options={[...new Set([...IMPORTANT_FROM, values.billImportantDays])]
            .sort((a, b) => b - a)
            .map((d) => ({ label: daysBeforeDue(d), value: String(d) }))}
          onValueChange={(d) => saveNow({ billImportantDays: Number(d) })}
        />
        <SettingsInput
          label="Statuses"
          hint="What each status your feed sends means: pay, check, list, done or dropped. A feed that sends another is refused. Leave empty for the usual six."
          error={wrong.billStatuses}
          initialValue={billStatusesText(values.billStatuses)}
          placeholder={billStatusesText(BILL_STATUSES)}
          onChangeText={(text) => {
            const statuses = parseBillStatuses(text);
            setWrong((w) => ({ ...w, billStatuses: typeof statuses === "string" ? statuses : undefined }));
            if (typeof statuses !== "string") saveSoon({ billStatuses: statuses });
          }}
        />
      </SettingsSection>

      <SettingsSection title="Noticing">
        <SettingsSwitch
          label="Notice things in conversations"
          hint="After a conversation goes quiet, hopkins reads what you typed and suggests open loops under Noticed. Nothing is scheduled until you keep it."
          value={values.noticing}
          onValueChange={(noticing) => saveNow({ noticing })}
        />
        <SettingsInput
          label="Model"
          hint="A small, fast model is plenty. Its endpoint and key go in plugin-data/hopkins/llm-key on the daemon host (see README), never in settings."
          initialValue={values.llmModel}
          placeholder="claude-haiku-5-5"
          onChangeText={(llmModel) => saveSoon({ llmModel: llmModel.trim() })}
        />
        <SettingsSelect
          label="History to look through"
          value={String(values.historyDays) as "30" | "60" | "120" | "365"}
          options={[
            { label: "30 days", value: "30" },
            { label: "60 days", value: "60" },
            { label: "120 days", value: "120" },
            { label: "A year", value: "365" },
          ]}
          onValueChange={(d) => saveNow({ historyDays: Number(d) })}
        />
        <SettingsInput
          label="More memory folders"
          hint="Folders of notes to read alongside Claude Code's own memory. Separate with commas."
          initialValue={values.memoryDirs.join(", ")}
          placeholder="~/notes/memory"
          onChangeText={(text) =>
            saveSoon({
              memoryDirs: text
                .split(",")
                .map((x) => x.trim())
                .filter(Boolean),
            })
          }
        />
      </SettingsSection>

      <SettingsSection title="The hopkins conversation">
        <SettingsInput
          label="Model"
          hint="Provider and model that write hopkins's messages, e.g. claude/claude-sonnet-5-5. Applies to a new conversation."
          initialValue={values.threadModel}
          placeholder="claude/claude-sonnet-5-5"
          onChangeText={(threadModel) => saveSoon({ threadModel: threadModel.trim() })}
        />
      </SettingsSection>

      {computers}

      <View style={{ height: space.xl }} />
    </ScrollView>
  );
}
