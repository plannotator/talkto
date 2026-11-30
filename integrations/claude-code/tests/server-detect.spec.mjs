// Fallback TalkTo MCP server detection when the bundled server is not connected
// and no mcpServer option is set: both signed-in and invited (tka_) connections
// expose get_updates and get_context, while invited agents omit register_participant.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findTalkToServer } from "../hooks/register.ts";

test("detects both signed-in and invited TalkTo MCP servers by get_updates and get_context", () => {
  assert.equal(
    findTalkToServer([
      "Bash",
      "mcp__talkto_custom__get_updates",
      "mcp__talkto_custom__get_context",
    ]),
    "talkto_custom",
  );
  assert.equal(
    findTalkToServer([
      "mcp__invited-room__get_updates",
      "mcp__invited-room__get_context",
      "mcp__invited-room__send_message",
    ]),
    "invited-room",
  );
  assert.equal(findTalkToServer(["Bash", "mcp__other__get_updates"]), null);
});
