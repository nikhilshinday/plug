import assert from "node:assert/strict";
import { test } from "node:test";
import { conversationPage } from "../conversation";
import { heartbeatTimeline } from "../../client/heartbeatTimeline";
import { plugHeartbeat } from "../../shared/heartbeat";

const wake = [
  "Morning review", "Space: demo-eng", "Subscription: review.queue-1",
  "Delivery ID: 01J00000000000000000000004", "Review pending work.\nReport changes in Plug.",
].join("\n");

test("shared history distinguishes scheduled Plug prompts without changing their text or authorship", () => {
  const items = [
    { type: "user_message", text: wake, private: "omit" },
    { type: "assistant_message", text: wake },
    { type: "user_message", text: "Please review the schedule." },
    { type: "tool_call", name: "heartbeat", text: wake },
  ];
  assert.deepEqual(conversationPage(JSON.stringify({ agentId: "made", items }), "made", null), {
    before: null,
    messages: [
      { role: "user", text: wake, presentation: "plug_heartbeat" },
      { role: "assistant", text: wake },
      { role: "user", text: "Please review the schedule." },
    ],
  });
});

test("the timeline keeps the complete Plug prompt behind a single heartbeat disclosure", () => {
  for (const text of [wake, wake.replaceAll("\n", "\r\n")]) {
    assert.deepEqual(heartbeatTimeline.transform({ item: { type: "user_message", text }, phase: "complete" }), {
      items: [{ type: "plugin", kind: "plug-heartbeat", version: 1, data: { name: "Morning review", text } }],
    });
  }
});

test("never relabels conversation, attachments, task references, partial or quoted notifications", () => {
  for (const text of [
    "Plug heartbeat", "Schedule fired (id=example, run=123).", "Context\n" + wake,
    wake.replace("Subscription: review.queue-1", "Subscription: team/review"),
    wake.replace("demo-eng", "untrusted.host"), wake.replace("01J", "ZZZ"),
    wake.split("\n").slice(0, 4).join("\n") + "\n ",
    ...["Anchor: task", "Reply in Plug (thread): thread-1", "Reference: task-2"]
      .map(line => wake.replace("Review pending", line + "\nReview pending")),
  ]) assert.equal(heartbeatTimeline.transform({ item: { type: "user_message", text }, phase: "complete" }), undefined);
  assert.equal(plugHeartbeat({ type: "assistant_message", text: wake }), undefined);
  assert.equal(plugHeartbeat({ type: "user_message", text: wake, images: [{}] }), undefined);
});
