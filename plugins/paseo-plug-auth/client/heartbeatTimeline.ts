import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import { plugHeartbeat } from "../shared/heartbeat";

export const heartbeatTimeline: PluginTimelineTransformerContribution<"user_message"> = {
  id: "plug-heartbeat",
  query: { itemType: "user_message" },
  transform({ item }) {
    const data = plugHeartbeat(item);
    if (data) return { items: [{ type: "plugin", kind: "plug-heartbeat", version: 1, data }] };
  },
};
