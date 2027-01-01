import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Heartbeat, heartbeatData } from "./client/Heartbeat";
import { heartbeatTimeline } from "./client/heartbeatTimeline";
import { PrincipalPanel } from "./client/PrincipalPanel";
import { BrokerSettings } from "./client/BrokerSettings";

export default function contribute(client: PluginClientContext) {
  const settings = client.addSettingsScreen({
    id: "broker", title: "Plug broker", icon: "KeyRound", Component: BrokerSettings,
  });
  const panel = client.addAgentPanel({
    id: "principal", title: "Plug identity", icon: "Fingerprint", Component: PrincipalPanel,
  });
  const renderer = client.addTimelineRenderer({
    kind: "plug-heartbeat", version: 1, schema: heartbeatData, Component: Heartbeat,
  });
  const transformer = client.addTimelineTransformer(heartbeatTimeline);
  return () => { transformer(); renderer(); panel(); settings(); };
}
