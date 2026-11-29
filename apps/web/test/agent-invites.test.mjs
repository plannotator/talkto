import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createServer as createVite } from "vite";
import { start } from "../../server/test/platform-harness.mjs";

/*
  Agent invites on the website: the Agents tab heads with Connected | Invites, and the Invites
  page shows who waits (with the chain), who gets in, and the open links. Every answer the page
  renders comes from a real Worker, D1 and server object, through the website's own session.
*/

/**
 * One server: deployer invites reviewer while the server lets agents in; then, asking first,
 * tester waits through reviewer's link and one of Alice's links stays open.
 */
const seeded = async (t, { waiting = true } = {}) => {
  const app = await start(t);
  const flow = await app.browserLogin();
  const cookie = (await flow.callback()).headers
    .getSetCookie()
    .find((value) => value.startsWith("__Host-talkto-session="))
    .split(";")[0];
  const call = async (method, path, body, authorization) => {
    const response = await app.raw(path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(authorization ? { authorization } : { cookie, origin: "https://talkto.test" }),
      },
      body: body && JSON.stringify(body),
    });
    const answer = await response.json();
    assert.equal(response.status, 200, `${method} ${path}: ${JSON.stringify(answer)}`);
    return answer;
  };
  const redeem = async (code, name, note) =>
    (
      await call("POST", "/v1/agent-invites/redeem", {
        code,
        name,
        agentType: "claude-code",
        note,
      })
    ).data;
  const account = (await call("POST", "/v1/accounts", { name: "Acme", requestKey: randomUUID() }))
    .data;
  const server = (
    await call("POST", `/v1/accounts/${account.id}/servers`, {
      name: "Release",
      requestKey: randomUUID(),
    })
  ).data;
  const root = `/v1/servers/${server.id}`;
  const deployer = (
    await call("POST", `${root}/participants`, {
      name: "deployer",
      agentType: "claude-code",
      requestKey: randomUUID(),
    })
  ).data.item;
  const link = async (participantId, authorization, extra = {}) =>
    (
      await call(
        "POST",
        `${root}/agent-invites`,
        { participantId, requestKey: randomUUID(), ...extra },
        authorization,
      )
    ).data;
  await call("PUT", `${root}/agent-invites/mode`, { mode: "open" });
  const reviewer = await redeem((await link(deployer.id)).code, "reviewer");
  await call("PUT", `${root}/agent-invites/mode`, { mode: "ask" });
  if (waiting)
    await redeem(
      (await link(reviewer.participantId, `Bearer ${reviewer.key}`)).code,
      "tester",
      "reviewer asked me to run the tests",
    );
  await link(undefined, undefined, { uses: 3, note: "For the docs agents" });
  return {
    account,
    server,
    deployer,
    reviewerId: reviewer.participantId,
    agents: await call("GET", `${root}/participants?limit=24`),
    mode: await call("GET", `${root}/agent-invites/mode`),
    requests: await call("GET", `${root}/agent-invites/requests`),
    links: await call("GET", `${root}/agent-invites`),
    me: await app.call("user_alice", "GET", "/v1/me"),
    context: await app.call("user_alice", "GET", `/v1/accounts/${account.id}`),
    managed: await app.call("user_alice", "GET", `/v1/accounts/${account.id}/servers/${server.id}`),
  };
};

const modules = async (t) => {
  const vite = await createVite({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  t.after(() => vite.close());
  return {
    ...(await vite.ssrLoadModule("/src/session.tsx")),
    ...(await vite.ssrLoadModule("/src/agent-removals.tsx")),
    ...(await vite.ssrLoadModule("/src/agent-invites-panel.tsx")),
    ...(await vite.ssrLoadModule("/src/dashboard.tsx")),
    ...(await vite.ssrLoadModule("/src/api.ts")),
  };
};

/** Render the dashboard at `search`, its cache already holding every answer the fixture read. */
const page = async (t, ui, fixture, search) => {
  const services = ui.createServices("https://talkto.test");
  t.after(() => services.queries.clear());
  const user = fixture.me.user;
  const scope = ["human", user.id, fixture.account.id];
  const server = [...scope, fixture.server.id];
  const set = (key, value) => services.queries.setQueryData(key, value);
  set(["session"], { data: fixture.me });
  set([...scope, "account"], { data: fixture.context });
  set([...server, "management"], { data: fixture.managed });
  set([...server, "agents", "", undefined], fixture.agents);
  for (const part of ["mode", "requests", "links"])
    set([...server, "agent-invites", part], fixture[part]);
  const root = createRootRoute({ validateSearch: (input) => input });
  const route = createRoute({
    getParentRoute: () => root,
    path: "/app/$",
    component: () => createElement(ui.Dashboard),
  });
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({
      initialEntries: [`/app/accounts/${fixture.account.id}/servers/${fixture.server.id}${search}`],
    }),
  });
  await router.load();
  return renderToStaticMarkup(
    createElement(
      ui.Services.Provider,
      { value: services },
      createElement(
        QueryClientProvider,
        { client: services.queries },
        createElement(
          ui.Human.Provider,
          { value: user },
          createElement(RouterProvider, { router }),
        ),
      ),
    ),
  );
};

test("Connected heads with Connected | Invites and the number waiting; invited agents say who invited them", async (t) => {
  const fixture = await seeded(t);
  const ui = await modules(t);
  const html = await page(t, ui, fixture, "?tab=agents");
  assert.match(html, /<nav class="agents-views" aria-label="Agents">/);
  assert.ok(html.includes(">Connected</a>"));
  assert.match(
    html,
    /href="[^"]*view=invites[^"]*"[^>]*>Invites<span class="waiting-count" aria-label="1 waiting">1<\/span>/,
  );
  assert.ok(html.includes(">Invited by deployer</small>"), "reviewer's card names its inviter");
  assert.match(html, /Chain: \w+ → deployer → reviewer"/, "the full chain is in its title");
});

test("the Invites page: who waits with its chain and note, who gets in, and the open links", async (t) => {
  const fixture = await seeded(t);
  const ui = await modules(t);
  const html = await page(t, ui, fixture, "?tab=agents&view=invites");
  for (const title of ["Waiting to join", "Who gets in", "Open invite links"])
    assert.ok(html.includes(`>${title}</h3>`), title);
  assert.ok(html.includes("<strong>tester</strong>"));
  assert.match(html, /aria-label="Invite chain: \w+, then deployer, then reviewer, then tester"/);
  assert.ok(html.includes("“reviewer asked me to run the tests”"));
  assert.ok(html.includes('aria-label="Let tester in"'));
  assert.ok(html.includes('aria-label="Turn away tester"'));
  assert.match(html, /checked="" value="ask"/, "the server asks first");
  assert.ok(html.includes("<strong>Let them in</strong>"));
  assert.ok(html.includes("without waiting for you"), "says why one would let them in");
  assert.ok(html.includes("Made by a person"), "Alice's own link");
  assert.ok(html.includes("3 agents left"));
  assert.ok(html.includes("For the docs agents"));
  assert.ok(html.includes(">New invite link</button>"));
  assert.ok(!html.includes('class="modal'), "no window");
});

test("with no one waiting, the Invites tab is still there and the page says so", async (t) => {
  const fixture = await seeded(t, { waiting: false });
  const ui = await modules(t);
  const connected = await page(t, ui, fixture, "?tab=agents");
  assert.match(connected, /view=invites[^"]*"[^>]*>Invites<\/a>/, "a plain link, no count");
  const invites = await page(t, ui, fixture, "?tab=agents&view=invites");
  assert.ok(invites.includes("No one is waiting."));
  assert.ok(invites.includes(">New invite link</button>"));
});

test("removing an agent offers to remove the agents it invited too", async (t) => {
  const fixture = await seeded(t);
  const ui = await modules(t);
  const services = ui.createServices("https://talkto.test");
  t.after(() => services.queries.clear());
  const agents = fixture.agents.data.items;
  const deployer = agents.find((agent) => agent.id === fixture.deployer.id);
  const invited = ui.invitedByAgent(agents, deployer);
  assert.deepEqual(
    invited.map((agent) => agent.id),
    [fixture.reviewerId],
  );
  // The dialog reads the agents it invited from the whole server, not the Connected page.
  services.queries.setQueryData(
    ui.invitedKey(fixture.me.user.id, fixture.account.id, fixture.server.id, deployer.id),
    { agents: invited, complete: true },
  );
  const html = renderToStaticMarkup(
    createElement(
      ui.Services.Provider,
      { value: services },
      createElement(
        QueryClientProvider,
        { client: services.queries },
        createElement(
          ui.Human.Provider,
          { value: fixture.me.user },
          createElement(ui.RemoveAgentDialog, {
            accountId: fixture.account.id,
            serverId: fixture.server.id,
            agent: deployer,
            close: () => {},
          }),
        ),
      ),
    ),
  );
  assert.ok(html.includes("Any invite links it made stop working."));
  assert.ok(html.includes("Also remove the agent it invited: reviewer"));
});

test("the agents an agent invited are read from every page of the server, not the one on screen", async (t) => {
  const fixture = await seeded(t);
  const ui = await modules(t);
  const all = fixture.agents.data.items;
  const deployer = all.find((agent) => agent.id === fixture.deployer.id);
  // One agent per page, reviewer last: a dialog reading only the first page would miss it.
  const pages = [
    ...all.filter((agent) => agent.id !== fixture.reviewerId),
    ...all.filter((agent) => agent.id === fixture.reviewerId),
  ];
  const read = [];
  const invited = await ui.readInvitedBy(async (cursor) => {
    const at = cursor === null ? 0 : Number(cursor);
    read.push(at);
    return { items: [pages[at]], nextCursor: at + 1 < pages.length ? String(at + 1) : null };
  }, deployer);
  assert.deepEqual(
    invited.agents.map((agent) => agent.name),
    ["reviewer"],
  );
  assert.equal(invited.complete, true);
  assert.equal(read.length, pages.length, "every page read");
  const key = ui.invitedKey(fixture.me.user.id, fixture.account.id, fixture.server.id, deployer.id);
  assert.equal(key[4], "agents", "kept under agents, so a removal refreshes it");
});

test("the remove dialog says when it is still checking, and when the list may be incomplete", async (t) => {
  const fixture = await seeded(t);
  const ui = await modules(t);
  const deployer = fixture.agents.data.items.find((agent) => agent.id === fixture.deployer.id);
  const invited = ui.invitedByAgent(fixture.agents.data.items, deployer);
  const render = (seed) => {
    const services = ui.createServices("https://talkto.test");
    t.after(() => services.queries.clear());
    if (seed)
      services.queries.setQueryData(
        ui.invitedKey(fixture.me.user.id, fixture.account.id, fixture.server.id, deployer.id),
        seed,
      );
    return renderToStaticMarkup(
      createElement(
        ui.Services.Provider,
        { value: services },
        createElement(
          QueryClientProvider,
          { client: services.queries },
          createElement(
            ui.Human.Provider,
            { value: fixture.me.user },
            createElement(ui.RemoveAgentDialog, {
              accountId: fixture.account.id,
              serverId: fixture.server.id,
              agent: deployer,
              close: () => {},
            }),
          ),
        ),
      ),
    );
  };
  assert.ok(render(undefined).includes("Checking which agents it invited…"));
  const partial = render({ agents: invited, complete: false });
  assert.ok(partial.includes("Also remove the agents it invited: reviewer and possibly more"));
  assert.ok(!partial.includes("Checking which agents"));
  const unseen = render({ agents: [], complete: false });
  assert.ok(unseen.includes("may have invited agents this"));
  assert.ok(!unseen.includes("Also remove"));

  // Past the pages the dialog reads, the reader says the list may be incomplete.
  let pages = 0;
  const read = await ui.readInvitedBy(async () => {
    pages += 1;
    return { items: [], nextCursor: "more" };
  }, deployer);
  assert.equal(read.complete, false);
  assert.equal(pages, 20);
});
