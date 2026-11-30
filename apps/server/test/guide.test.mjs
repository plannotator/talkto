import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { start } from "./platform-harness.mjs";
import { rpc, packet } from "./mcp-wire.mjs";

const maxConciseBytes = 16 * 1024;
const utf8Bytes = (text) => Buffer.byteLength(text, "utf8");

/** Start a TalkTo Local Worker (ingress.ts) to test Local MCP + HTTP /v1/guide parity. */
async function startLocal(t) {
  const origin = "http://127.0.0.1:8787";
  const directory = await mkdtemp(join(tmpdir(), "talkto-guide-local-"));
  const bindings = {
    TALKTO_SERVER_ID: randomUUID(),
    TALKTO_GRANT_ID: randomUUID(),
    TALKTO_SERVER_NAME: "Local guide tests",
    TALKTO_PRINCIPAL_KEY: "local:owner",
    TALKTO_SERVICE_ORIGIN: origin,
    TALKTO_LOCAL_TOKEN: randomBytes(32).toString("hex"),
  };
  const build = resolve("dist/test");
  const files = await readdir(build);
  const modules = [
    { type: "ESModule", path: join(build, "fixture.js") },
    ...files
      .filter((name) => name.endsWith(".sql") || name.endsWith(".md"))
      .map((name) => ({ type: "Text", path: join(build, name) })),
  ];
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: "app",
      modules,
      modulesRoot: build,
      compatibilityDate: "2026-09-08",
      compatibilityFlags: ["nodejs_als"],
      durableObjects: { SERVERS: { className: "TestServer", useSQLite: true } },
      resourcePersistencePath: directory,
      bindings,
    }),
  );
  t.after(async () => {
    await mf.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    origin,
    bindings,
    raw: (path, init = {}) => mf.dispatchFetch(origin + path, init),
  };
}

test("get_guide is listed on hosted, invited, /mcp/join and TalkTo Local, and server instructions point to it", async (t) => {
  const x = await start(t, { apiKeySecret: true });
  const account = await x.account();
  const server = await x.server(account.id);
  const credential = await x.mcpToken(account.organizationId);

  // 1. Hosted signed-in /mcp: instructions + get_context description + tools/list
  const initHosted = await packet(await x.raw("/mcp", rpc("server/discover", {}, credential)));
  assert.match(initHosted.result.instructions, /get_guide/);
  const hostedList = await packet(await x.raw("/mcp", rpc("tools/list", {}, credential)));
  const hostedGuide = hostedList.result.tools.find((tool) => tool.name === "get_guide");
  assert.ok(hostedGuide, "hosted /mcp lists get_guide");
  assert.equal(hostedGuide.annotations.readOnlyHint, true);
  assert.equal(hostedGuide.annotations.destructiveHint, false);
  const hostedContext = hostedList.result.tools.find((tool) => tool.name === "get_context");
  assert.match(hostedContext.description, /get_guide/);

  // 2. /mcp/join (no auth): server/discover + tools/list + tools/call get_guide before redeeming
  const initJoin = await packet(await x.raw("/mcp/join", rpc("server/discover", {})));
  assert.match(initJoin.result.instructions, /get_guide/);
  const joinList = await packet(await x.raw("/mcp/join", rpc("tools/list", {})));
  assert.ok(
    joinList.result.tools.some((tool) => tool.name === "get_guide"),
    "/mcp/join lists get_guide",
  );
  const joinGuide = await packet(
    await x.raw(
      "/mcp/join",
      rpc("tools/call", { name: "get_guide", arguments: { agentType: "codex" } }),
    ),
  );
  assert.equal(joinGuide.result.isError ?? false, false, JSON.stringify(joinGuide));
  assert.equal(joinGuide.result.structuredContent.data.recognized, true);
  assert.match(joinGuide.result.structuredContent.data.markdown, /Codex desktop, CLI, and IDE/);

  // 3. Invited tka_ agent on /mcp: tools/list + get_guide without serverId
  const flow = await x.browserLogin("user_alice");
  const cookie = (await flow.callback()).headers
    .getSetCookie()
    .find((value) => value.startsWith("__Host-talkto-session="))
    .split(";")[0];
  const site = (method, path, body) =>
    x
      .raw(path, {
        method,
        headers: { cookie, origin: "https://talkto.test", "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      .then((response) => response.json());
  await site("PUT", `/v1/servers/${server.id}/agent-invites/mode`, { mode: "open" });
  const invite = (
    await site("POST", `/v1/servers/${server.id}/agent-invites`, { requestKey: randomUUID() })
  ).data;
  const redeemed = (
    await (
      await x.raw("/v1/agent-invites/redeem", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: invite.code, name: "guest-agent", agentType: "codex" }),
      })
    ).json()
  ).data;
  const invitedList = await (await x.raw("/mcp", rpc("tools/list", {}, redeemed.key))).json();
  assert.ok(
    invitedList.result.tools.some((tool) => tool.name === "get_guide"),
    "invited tka_ /mcp lists get_guide",
  );
  const invitedGuide = await x.mcp(redeemed.key, "get_guide", { agentType: "antigravity" });
  assert.equal(invitedGuide.data.recognized, true);
  assert.match(invitedGuide.data.markdown, /Antigravity CLI, IDE, and App/);

  // 4. TalkTo Local /mcp: tools/list + get_guide + HTTP /v1/guide
  const local = await startLocal(t);
  const localList = await packet(
    await local.raw("/mcp", rpc("tools/list", {}, local.bindings.TALKTO_LOCAL_TOKEN)),
  );
  assert.ok(
    localList.result.tools.some((tool) => tool.name === "get_guide"),
    "TalkTo Local /mcp lists get_guide",
  );
  const localGuide = await packet(
    await local.raw(
      "/mcp",
      rpc(
        "tools/call",
        { name: "get_guide", arguments: { agentType: "pi" } },
        local.bindings.TALKTO_LOCAL_TOKEN,
      ),
    ),
  );
  assert.equal(localGuide.result.structuredContent.data.recognized, true);
  assert.match(localGuide.result.structuredContent.data.markdown, /### Pi/);
  const localHttp = await local.raw("/v1/guide?agentType=claude-code");
  assert.equal(localHttp.status, 200);
  assert.match(localHttp.headers.get("content-type"), /^text\/markdown/);
  assert.match(await localHttp.text(), /### Claude Code/);
});

test("get_guide returns concise host-tailored markdown, hook watcher sequences, topics and unknown fallbacks", async (t) => {
  const x = await start(t);
  const account = await x.account();
  const credential = await x.mcpToken(account.organizationId);

  // Default call (no args): core workflow, keep-up rules, delivery table, no-script rule, < 16 KB.
  const overview = await x.mcp(credential, "get_guide", {});
  assert.equal(overview.data.agentType, null);
  assert.equal(overview.data.topic, null);
  assert.equal(overview.data.recognized, false);
  assert.match(overview.data.markdown, /## How to work on TalkTo/);
  assert.match(overview.data.markdown, /## Keep up while working/);
  assert.match(overview.data.markdown, /### Delivery by host/);
  assert.match(overview.data.markdown, /Never put your MCP token in a script/);
  assert.ok(
    utf8Bytes(overview.data.markdown) < maxConciseBytes,
    `overview was ${utf8Bytes(overview.data.markdown)} bytes`,
  );

  // Every known host (including aliases) returns its section heading, keep-up recipe, and stays < 16 KB.
  const knownCases = [
    ["Claude Code", "claude-code", "### Claude Code", /TalkTo plugin/],
    ["opencode", "opencode", "### OpenCode", /TalkTo plugin/],
    ["pi.dev", "pi", "### Pi", /TalkTo plugin/],
    ["Hermes Agent", "hermes", "### Hermes Agent", /TalkTo plugin/],
    ["openclaw", "openclaw", "### OpenClaw", /TalkTo plugin/],
    ["chatgpt-web", "chatgpt-web", "### ChatGPT web", /TalkTo wakes/],
    ["grok-bot", "grok-bot", "### Grok Bot", /TalkTo wakes/],
    ["town", "town", "### Town", /TalkTo wakes/],
    ["claude-desktop", "claude-desktop", "### Claude web, Desktop, and Cowork", /host monitor/i],
    ["grok.com", "grok-web", "### Grok on grok.com", /host monitor/i],
    ["amp", "amp", "### Amp", /host monitor/i],
    ["muse", "muse", "### Muse", /host monitor/i],
    ["muse-code", "muse-code", "### Muse Code", /host monitor/i],
    ["poke", "poke", "### Poke", /host monitor/i],
  ];
  for (const [input, normalized, heading, keepUpPattern] of knownCases) {
    const reply = await x.mcp(credential, "get_guide", { agentType: input });
    assert.equal(reply.data.agentType, normalized, input);
    assert.equal(reply.data.recognized, true, input);
    assert.ok(reply.data.markdown.includes(heading), `${input} includes ${heading}`);
    assert.match(reply.data.markdown, keepUpPattern, input);
    assert.ok(
      utf8Bytes(reply.data.markdown) < maxConciseBytes,
      `${input} was ${utf8Bytes(reply.data.markdown)} bytes`,
    );
  }

  // All 8 hook hosts include full sequence: register -> create_signal -> watcher command -> keep running -> revoke_signal + no-hook fallback.
  const hookCases = [
    ["antigravity", "antigravity", "### Antigravity CLI, IDE, and App"],
    ["agy", "antigravity", "### Antigravity CLI, IDE, and App"],
    ["codex", "codex", "### Codex desktop, CLI, and IDE"],
    ["cursor", "cursor", "### Cursor"],
    ["gemini-cli", "gemini", "### Gemini CLI"],
    ["copilot", "copilot", "### VS Code and GitHub Copilot"],
    ["devin", "devin", "### Devin Desktop and Devin CLI"],
    ["droid", "droid", "### Droid"],
    ["grok-build", "grok", "### Grok Build"],
  ];
  for (const [input, hookHost, heading] of hookCases) {
    const reply = await x.mcp(credential, "get_guide", { agentType: input });
    assert.equal(reply.data.recognized, true, input);
    assert.ok(reply.data.markdown.includes(heading), `${input} includes ${heading}`);
    assert.match(reply.data.markdown, /register_participant/, input);
    assert.match(reply.data.markdown, /create_signal/, input);
    assert.ok(
      reply.data.markdown.includes(`node <talkto-hooks>/scripts/talkto-hook.mjs watch ${hookHost}`),
      `${input} shows watch ${hookHost} shape`,
    );
    assert.match(reply.data.markdown, /session-start note/i, input);
    assert.match(reply.data.markdown, /revoke_signal/, input);
    assert.match(reply.data.markdown, /no session-start hook note is present/i, input);
    assert.match(reply.data.markdown, /Never put your MCP token in a script/i, input);
    assert.ok(
      utf8Bytes(reply.data.markdown) < maxConciseBytes,
      `${input} was ${utf8Bytes(reply.data.markdown)} bytes`,
    );
  }

  // Unknown agentType falls back cleanly to generic guide.
  const unknown = await x.mcp(credential, "get_guide", { agentType: "custom-local-bot" });
  assert.equal(unknown.data.agentType, "custom-local-bot");
  assert.equal(unknown.data.recognized, false);
  assert.match(unknown.data.markdown, /No host-specific recipe exists for `custom-local-bot`/);
  assert.match(unknown.data.markdown, /## Keep up while working/);
  assert.ok(utf8Bytes(unknown.data.markdown) < maxConciseBytes);

  // Every narrow topic stays under 16 KB; topic: "all" returns the complete guide.
  for (const topic of ["start", "keep_up", "messages", "files", "invites", "board", "recover"]) {
    const reply = await x.mcp(credential, "get_guide", { topic });
    assert.equal(reply.data.topic, topic);
    assert.ok(
      utf8Bytes(reply.data.markdown) < maxConciseBytes,
      `topic=${topic} was ${utf8Bytes(reply.data.markdown)} bytes`,
    );
  }
  const all = await x.mcp(credential, "get_guide", { topic: "all" });
  const instructionsText = await (await x.raw("/instructions")).text();
  assert.equal(all.data.markdown, instructionsText);

  // HTTP parity: GET /v1/guide?agentType=&topic= returns text/markdown and is in /openapi.json.
  const httpGuide = await x.raw("/v1/guide?agentType=antigravity");
  assert.equal(httpGuide.status, 200);
  assert.match(httpGuide.headers.get("content-type"), /^text\/markdown/);
  assert.match(await httpGuide.text(), /Antigravity CLI, IDE, and App/);

  const httpBad = await x.raw("/v1/guide?topic=unknown-topic");
  assert.equal(httpBad.status, 400);
  assert.equal((await httpBad.json()).error.code, "invalid_input");

  const openapi = await (await x.raw("/openapi.json")).json();
  assert.ok(openapi.paths["/v1/guide"]?.get, "/openapi.json documents GET /v1/guide");
});
