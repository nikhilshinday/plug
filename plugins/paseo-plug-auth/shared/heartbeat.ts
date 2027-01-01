// Both the host bridge and local Plug delivery use this reference envelope.
// Schedules have a name, space, schedule ID, delivery ULID and a nonempty prompt.
// Graph subscriptions and work assignments carry anchor, reply or reference lines.
// This is a display hint only. It never authorizes, sends or modifies a prompt.
const scheduleHeader = /^([^\r\n]{1,256})\r?\nSpace: [a-z0-9][a-z0-9_-]{1,62}\r?\nSubscription: [A-Za-z0-9._-]{1,128}\r?\nDelivery ID: [0-7][0-9A-HJKMNP-TV-Z]{25}\r?\n/;

export function plugHeartbeat(item: { type: string; text?: string; images?: readonly unknown[] }) {
  if (item.type !== "user_message" || item.images?.length || !item.text || item.text.length > 17000) return;
  const match = scheduleHeader.exec(item.text);
  if (!match?.[1].trim()) return;
  const prompt = item.text.slice(match[0].length);
  if (!prompt.trim() || /^(?:Anchor: |Reply in Plug \(|Reference: )/.test(prompt)) return;
  return { name: match[1].trim(), text: item.text };
}
