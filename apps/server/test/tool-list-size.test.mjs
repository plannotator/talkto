import assert from "node:assert/strict";
import { test } from "node:test";
import { rpc } from "./mcp-wire.mjs";
import { start } from "./platform-harness.mjs";
import { everyTool } from "./mcp-output.mjs";

/*
  ChatGPT refuses a connector whose tools/list is over 3 MB ("MCP metadata specification exceeds
  3 MB", plannotator/talkto#6, December 6, 2026). TalkTo's reached 3.5 MB with 30 tools, because
  every reply branch of every tool repeated each tool's input schema for meta.nextActions. Keep
  the whole listing, with every optional tool on, under a third of that limit, so new tools fit.
*/
const budget = 1_000_000;

test("tools/list with every tool stays well under ChatGPT's 3 MB limit", async (t) => {
  const x = await start(t, everyTool);
  const account = await x.account();
  const credential = await x.mcpToken(account.organizationId);
  const response = await x.raw("/mcp", rpc("tools/list", {}, credential));
  const text = await response.text();
  const tools = (text.match(/"inputSchema"/g) ?? []).length;
  assert.ok(tools >= 30, `tools/list lists every tool (${tools})`);
  assert.ok(
    text.length < budget,
    `tools/list is ${Math.round(text.length / 1024)} KB for ${tools} tools; keep it under ${budget / 1000} KB`,
  );
  t.diagnostic(`tools/list: ${Math.round(text.length / 1024)} KB for ${tools} tools`);
});
