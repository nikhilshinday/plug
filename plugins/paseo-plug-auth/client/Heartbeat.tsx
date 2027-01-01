import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { z } from "zod";

export const heartbeatData = z.object({ name: z.string(), text: z.string() });

export function Heartbeat({ item, theme, layout }: PluginTimelineItemProps<z.output<typeof heartbeatData>>) {
  const [expanded, setExpanded] = useState(false);
  const { foreground, foregroundMuted, border } = theme.colors;
  return <View style={{ gap: 4, minWidth: 0 }}>
    <Pressable accessibilityRole="button" aria-expanded={expanded} accessibilityState={{ expanded }}
      accessibilityLabel={"Plug heartbeat, " + item.data.name}
      onPress={() => setExpanded(open => !open)}
      style={{ flexDirection: "row", alignItems: "center", gap: 7, minHeight: layout.compact ? 44 : 32 }}>
      <Icon name="Sparkles" size={15} color={foregroundMuted} />
      <Text style={{ color: foreground, fontSize: 13, fontWeight: "500" }}>Plug heartbeat</Text>
      <Text numberOfLines={1} style={{ color: foregroundMuted, fontSize: 13, flexShrink: 1 }}>
        {item.data.name}
      </Text>
      <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={14} color={foregroundMuted} />
    </Pressable>
    {expanded && <View style={{ marginLeft: 7, paddingLeft: 14, borderLeftWidth: 1, borderLeftColor: border }}>
      <Text selectable style={{ color: foreground, fontSize: 13, lineHeight: 20 }}>{item.data.text}</Text>
    </View>}
  </View>;
}
