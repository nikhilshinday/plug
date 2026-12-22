import { useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import { useState } from "react";
import { ScrollView, Switch, Text, TextInput, View } from "react-native";
import { brokerSettings, settingsSchema } from "../shared/settings";
import { Button, Roles, type Theme } from "./Controls";

type Schema = typeof settingsSchema;
type State = SettingsState<Schema>;
type Ready = Extract<State, { status: "ready" }>;

function Form({ settings, theme }: { settings: Ready; theme: Theme }) {
  const lists = [
    ["allowedWorkspaces", "Workspace IDs"], ["allowedProviders", "Provider IDs"],
    ["allowedModels", "Model IDs"], ["allowedRoles", "Agent roles"],
  ] as const;
  const saved = { allow: Object.fromEntries(lists.map(([key]) => [key, settings.values[key].join(", ")])), values: settings.values, revision: settings.revision, hours: String(settings.values.tokenTtlHours) };
  type Draft = typeof saved;
  const [edits, edit] = useState<Draft | null>(null);
  const { values: draft, revision, hours, allow } = edits ?? saved;
  const setDraft = (values: typeof draft) => edit({ values, revision, hours, allow });
  const [error, setError] = useState("");
  const { colors } = theme;
  function field(label: string, value: string, change: (next: string) => void, numeric = false) {
    return <View style={{ gap: 4 }}>
      <Text style={{ color: colors.foregroundMuted }}>{label}</Text>
      <TextInput accessibilityLabel={label} value={value} onChangeText={change}
        autoCapitalize="none" autoCorrect={false} keyboardType={numeric ? "decimal-pad" : "default"}
        style={{ color: colors.foreground, backgroundColor: colors.surface1, padding: 10,
          borderColor: colors.border, borderWidth: 1, borderRadius: 6 }} />
    </View>;
  }
  const save = async () => {
    const permissions = Object.fromEntries(lists.map(([key]) =>
      [key, allow[key].split(",").map(value => value.trim()).filter(Boolean)]));
    const parsed = settingsSchema.safeParse({ ...draft, ...permissions, tokenTtlHours: Number(hours) });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      setError([issue.path.join("."), issue.message].filter(Boolean).join(" · "));
      return;
    }
    setError("");
    if (await settings.save(parsed.data, revision)) edit(null);
  };
  return <View style={{ gap: 12 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <Text style={{ color: colors.foreground }}>Enable provisioning and host bridge</Text>
      <Switch accessibilityLabel="Enable provisioning and host bridge" value={draft.enabled}
        onValueChange={enabled => setDraft({ ...draft, enabled })} />
    </View>
    {field("Plug server URL", draft.plugServerUrl, plugServerUrl => setDraft({ ...draft, plugServerUrl }))}
    {field("Space ID", draft.spaceId, spaceId => setDraft({ ...draft, spaceId }))}
    {field("Provisioner token file on daemon (0600)", draft.provisionerTokenFile,
      provisionerTokenFile => setDraft({ ...draft, provisionerTokenFile }))}
    {field("Human sponsor node ID", draft.defaultHumanSponsorNodeId,
      defaultHumanSponsorNodeId => setDraft({ ...draft, defaultHumanSponsorNodeId }))}
    <Text style={{ color: colors.foregroundMuted }}>Default agent role</Text>
    <Roles theme={theme} value={draft.defaultAgentRole} onChange={defaultAgentRole => setDraft({ ...draft, defaultAgentRole })} />
    {field("Token lifetime in hours", hours, next => edit({ values: draft, revision, hours: next, allow }), true)}
    <Text style={{ color: colors.foreground }}>Agent management</Text>
    <Text style={{ color: colors.foregroundMuted }}>Allow only the IDs listed here, separated by commas. An empty list blocks all operations.</Text>
    {field("Host key file on daemon (0600)", draft.hostTokenFile, hostTokenFile => setDraft({ ...draft, hostTokenFile }))}
    {lists.map(([key, label]) => <View key={key}>{field(label, allow[key], value =>
      edit({ values: draft, revision, hours, allow: { ...allow, [key]: value } }))}</View>)}
    {(["allowSpawn", "allowStop", "allowArchive"] as const).map(key => {
      const label = "Allow " + key.slice(5).toLowerCase();
      return <View key={key} style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Text style={{ color: colors.foreground }}>{label}</Text>
        <Switch accessibilityLabel={label} value={draft[key]} onValueChange={value => setDraft({ ...draft, [key]: value })} />
      </View>;
    })}
    <Text style={{ color: colors.foreground }}>Read-only conversation sharing</Text>
    <Text style={{ color: colors.foregroundMuted }}>
      Each reader can request all past and future user and assistant text for one session, including private content.
      Sharing also requires permission in the Plug space. Remove a reader and save to revoke access.
    </Text>
    {draft.conversationShares.map((share, i) => {
      const update = (key: keyof typeof share) => (value: string) => setDraft({ ...draft,
        conversationShares: draft.conversationShares.map((s, j) => i === j ? { ...s, [key]: value.trim() } : s) });
      return <View key={i} style={{ gap: 8 }}>
        <Text style={{ color: colors.foreground }}>{share.server} · {share.space}</Text>
        {field("Paseo host ID", share.host, update("host"))}
        {field("Paseo agent ID", share.session, update("session"))}
        {field("Plug agent node ID", share.agent, update("agent"))}
        {field("Plug reader node ID", share.reader, update("reader"))}
        <Button label="Remove reader" theme={theme} onPress={() => setDraft({ ...draft,
          conversationShares: draft.conversationShares.filter((_, j) => i !== j) })} />
      </View>;
    })}
    <Button label="Add conversation reader" theme={theme} onPress={() => setDraft({ ...draft,
      conversationShares: [...draft.conversationShares, { server: draft.plugServerUrl, space: draft.spaceId,
        host: "", session: "", agent: "", reader: "" }] })} />
    {Boolean(error || settings.saveError) && <Text style={{ color: colors.statusDanger }}>{error || settings.saveError}</Text>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      <Button label="Save" theme={theme} onPress={save} disabled={settings.saving} />
      <Button label="Use saved values" theme={theme} disabled={settings.saving} onPress={() => {
        edit(null); setError(""); void settings.reload();
      }} />
    </View>
  </View>;
}

export function BrokerSettings({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(brokerSettings);
  return <ScrollView style={{ backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 16 : 24 }}>
    {settings.status === "ready" ? <Form theme={theme} settings={settings} /> : <View style={{ gap: 8 }}>
      <Text style={{ color: theme.colors.foreground }}>{settings.status === "loading" ? "Loading settings…" : settings.error}</Text>
      {settings.status === "error" && <Button theme={theme} label="Retry" onPress={settings.reload} />}
      {settings.status === "invalid" && <Button theme={theme} label="Reset settings" onPress={settings.reset} />}
    </View>}
  </ScrollView>;
}
