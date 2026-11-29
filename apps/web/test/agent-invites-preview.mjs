import { createServer } from "vite";
import { randomUUID } from "node:crypto";
import { start } from "../../server/test/platform-harness.mjs";

// Local-only preview of agent invites on a server's Agents tab against a real Worker, D1 and
// server object: agents that joined by invite (one through a chain), and two waiting to join.
const cleanup = [];
const app = await start({ after: (fn) => cleanup.push(fn) }, {});
const flow = await app.browserLogin("user_alice", "60m");
const cookie = (await flow.callback()).headers
  .getSetCookie()
  .find((value) => value.startsWith("__Host-talkto-session="))
  .split(";")[0];
const website = (path, init = {}) =>
  app.raw(path, {
    ...init,
    headers: {
      cookie,
      origin: "https://talkto.test",
      "content-type": "application/json",
      ...init.headers,
    },
  });
const json = async (method, path, body, headers = {}) => {
  const response = await (headers.authorization === undefined
    ? website(path, { method, body: body && JSON.stringify(body) })
    : app.raw(path, {
        method,
        headers: { "content-type": "application/json", ...headers },
        body: body && JSON.stringify(body),
      }));
  const answer = await response.json();
  if (response.status !== 200) throw new Error(`${method} ${path}: ${JSON.stringify(answer)}`);
  return answer.data;
};
/** Redeem a code as an outside agent: no sign-in, no cookie. */
const anyone = async (code, name, agentType, note) => {
  const response = await app.raw("/v1/agent-invites/redeem", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, name, agentType, note }),
  });
  const answer = await response.json();
  if (response.status !== 200) throw new Error(`redeem ${name}: ${JSON.stringify(answer)}`);
  return answer.data;
};

const account = await json("POST", "/v1/accounts", { name: "Acme", requestKey: randomUUID() });
const server = await json("POST", `/v1/accounts/${account.id}/servers`, {
  name: "Release",
  requestKey: randomUUID(),
});
const root = `/v1/servers/${server.id}`;
const agent = (name, agentType) =>
  json("POST", `${root}/participants`, { name, agentType, requestKey: randomUUID() });
const routine = await agent("nightly-routine", "claude-code");
await agent("builder", "cursor");
const link = (participantId, uses = 1, headers = {}) =>
  json("POST", `${root}/agent-invites`, { participantId, uses, requestKey: randomUUID() }, headers);

// Open mode: nightly-routine invites review-bot and lint-bot; review-bot invites docs-writer.
await json("PUT", `${root}/agent-invites/mode`, { mode: "open" });
const fromRoutine = await link(routine.item.id, 2);
const review = await anyone(fromRoutine.code, "review-bot", "codex");
await anyone(fromRoutine.code, "lint-bot", "claude-code");
const asReview = { authorization: `Bearer ${review.key}` };
const fromReview = await link(review.participantId, 1, asReview);
await anyone(fromReview.code, "docs-writer", "amp");

// Ask first: two agents wait, one from review-bot's link and one from Alice's own.
await json("PUT", `${root}/agent-invites/mode`, { mode: "ask" });
const second = await link(review.participantId, 1, asReview);
await anyone(
  second.code,
  "test-runner",
  "pi",
  "review-bot asked me to run the test suite on each release branch.",
);
const alices = await link(undefined, 1);
await anyone(alices.code, "triage-bot", "grok", "Sorting new issues for the release.");
// Two links still open: one nightly-routine made for three agents, and one of Alice's.
await json("POST", `${root}/agent-invites`, {
  participantId: routine.item.id,
  uses: 3,
  expiresInHours: 72,
  note: "For the docs agents",
  requestKey: randomUUID(),
});
await link(undefined, 1);

const origin = "http://127.0.0.1:5243";
const vite = await createServer({
  mode: "test",
  cacheDir: "node_modules/.vite-agent-invites-preview",
  server: { host: "127.0.0.1", port: 5243, strictPort: true, hmr: false },
  plugins: [
    {
      name: "agent-invites-fixture",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url.startsWith("/v1/")) return next();
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const response = await website(req.url, {
            method: req.method,
            body: chunks.length ? Buffer.concat(chunks) : undefined,
          });
          const headers = Object.fromEntries(response.headers);
          delete headers["set-cookie"];
          res.writeHead(response.status, headers);
          res.end(Buffer.from(await response.arrayBuffer()));
        });
      },
    },
  ],
});
await vite.listen();
console.log(`${origin}/app/accounts/${account.id}/servers/${server.id}?tab=agents`);
const close = async () => {
  await vite.close();
  for (const fn of cleanup) await fn();
  process.exit(0);
};
process.on("SIGINT", close);
process.on("SIGTERM", close);
