import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "vite";
import * as Sentry from "@sentry/react";

test("browser query and mutation failures reach Sentry once, with permission and cancellation excluded", async (t) => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: "custom" });
  t.after(() => vite.close());
  const privacy = await vite.ssrLoadModule("/../../packages/telemetry/src/privacy.ts");
  const { createServices } = await vite.ssrLoadModule("/src/session.tsx");
  const { ApiError } = await vite.ssrLoadModule("/src/api.ts");
  const events = [];
  Sentry.init({
    dsn: "https://test@sentry.test/1",
    environment: "test",
    tracesSampleRate: 0,
    defaultIntegrations: [],
    dataCollection: privacy.dataCollection,
    beforeSend: privacy.sanitizeError,
    transport: () => ({
      send: async (envelope) => {
        for (const [header, body] of envelope[1]) {
          if (header.type === "event") events.push(body);
        }
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
  });
  t.after(() => Sentry.close());
  const { queries } = createServices("http://localhost");
  t.after(() => queries.clear());
  let attempts = 0;
  await assert.rejects(
    queries.fetchQuery({
      queryKey: ["transient"],
      retry: 2,
      retryDelay: 0,
      queryFn: () => {
        attempts++;
        throw new ApiError("storage_unavailable", "PRIVATE_MESSAGE_SENTINEL", "request-123");
      },
    }),
  );
  await assert.rejects(
    queries.fetchQuery({
      queryKey: ["permission"],
      queryFn: () => {
        throw new ApiError("forbidden", "PRIVATE_NAME_SENTINEL");
      },
    }),
  );
  await assert.rejects(
    queries.fetchQuery({
      queryKey: ["cancelled"],
      retry: false,
      queryFn: () => {
        throw new DOMException("PRIVATE_QUERY_SENTINEL", "AbortError");
      },
    }),
  );
  const mutation = queries.getMutationCache().build(queries, {
    mutationFn: () => {
      throw new ApiError("connection_unavailable", "PRIVATE_BODY_SENTINEL");
    },
  });
  await assert.rejects(mutation.execute());
  const billing = queries.getMutationCache().build(queries, {
    mutationFn: () => {
      throw new ApiError("billing_unavailable", "PRIVATE_BILLING", "request-billing", {
        kind: "StatusCodeError",
        method: "POST",
        route: "/v1/accounts/PRIVATE_ACCOUNT/billing/renewal",
        status: 503,
      });
    },
  });
  await assert.rejects(billing.execute());
  await Sentry.flush();
  assert.equal(attempts, 3);
  assert.equal(events.length, 3);
  assert.equal(events[0].tags["talkto.request_id"], "request-123");
  assert.deepEqual(
    events.map((event) => event.tags["talkto.code"]),
    ["storage_unavailable", "connection_unavailable", "billing_unavailable"],
  );
  assert.equal(events[2].tags["talkto.route"], "/v1/accounts/:id/billing/renewal");
  assert.equal(events[2].tags["talkto.http_method"], "POST");
  assert.equal(events[2].tags["talkto.http_status"], "503");
  assert.ok(events.every((event) => event.exception.values[0].stacktrace.frames.length > 0));
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/);

  const { bootstrapFailure } = await vite.ssrLoadModule("/src/telemetry.ts");
  bootstrapFailure(new TypeError("PRIVATE_MODULE_URL"), "module_load");
  bootstrapFailure(new Error("PRIVATE_MOUNT_DETAILS"), "mount");
  await Sentry.flush();
  assert.equal(events.length, 5);
  assert.deepEqual(
    events.slice(3).map((event) => event.tags),
    [
      { "talkto.operation": "app.bootstrap", "talkto.stage": "module_load" },
      { "talkto.operation": "app.bootstrap", "talkto.stage": "mount" },
    ],
  );
  assert.equal(events[3].exception.values[0].type, "TypeError");
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/);
});

test("a cancelled request's abort, left unhandled by an outside fetch wrapper, is not reported", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  t.after(() => vite.close());
  const { createServices } = await vite.ssrLoadModule("/src/session.tsx");
  const { request } = await vite.ssrLoadModule("/src/api.ts");
  const { reportError } = await vite.ssrLoadModule("/src/telemetry.ts");
  const server = createHttpServer(() => undefined);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address?.port);
  // Some browser extensions wrap fetch and derive a promise they never handle. In a browser its
  // rejection reaches Sentry's unhandled-rejection handler; here the test reads that reason.
  const original = globalThis.fetch;
  const derived = [];
  globalThis.fetch = (...args) => {
    const response = original(...args);
    derived.push(
      response
        .then(() => undefined)
        .then(
          () => null,
          (reason) => reason,
        ),
    );
    return response;
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  const { api } = createServices(`http://127.0.0.1:${address.port}`);
  const controller = new AbortController();
  const pending = request(api.platform.currentUser(), controller.signal);
  const settled = pending.then(
    () => "resolved",
    () => "rejected",
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  controller.abort();
  assert.equal(await settled, "rejected");
  const unhandled = await Promise.all(derived);
  assert.equal(unhandled.length, 1);
  assert.equal(unhandled[0]?.name, "AbortError");
  const event = () => ({
    exception: {
      values: [
        {
          type: "AbortError",
          value: "PRIVATE_REASON",
          mechanism: { type: "auto.browser.global_handlers.onunhandledrejection", handled: false },
        },
      ],
    },
  });
  assert.equal(reportError(event(), { originalException: unhandled[0] }), null);
  // Any other AbortError is still reported, scrubbed.
  const other = reportError(event(), {
    originalException: new DOMException("PRIVATE_REASON", "AbortError"),
  });
  assert.equal(other?.exception?.values?.[0]?.type, "AbortError");
  assert.doesNotMatch(JSON.stringify(other), /PRIVATE_/);
});

test("the public session check keeps the latest answer, and its aborts left unhandled by an outside fetch wrapper are not reported", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  t.after(() => vite.close());
  const { watchAccount } = await vite.ssrLoadModule("/src/account-hint.ts");
  const { reportError } = await vite.ssrLoadModule("/src/telemetry.ts");
  // The first two checks wait without an answer; the next ones answer 401, then 200 with a body
  // that never ends, then 503.
  const answers = new Map([
    ["3", 401],
    ["4", 200],
    ["5", 503],
  ]);
  const server = createHttpServer((req, res) => {
    assert.equal(req.url, "/v1/me");
    const status = answers.get(String(req.headers["x-check"]));
    if (status === undefined) return;
    res.writeHead(status, { "content-type": "application/json" });
    if (status === 200) res.write("{");
    else res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address?.port);
  // An extension-style wrapper that derives promises from the fetch and its body, never handling
  // them. In a browser their rejections reach Sentry's unhandled-rejection handler.
  const original = globalThis.fetch;
  const derived = [];
  const signals = [];
  globalThis.fetch = (path, options) => {
    signals.push(options.signal);
    const response = original(`http://127.0.0.1:${address.port}${path}`, {
      ...options,
      headers: { "x-check": String(signals.length) },
    });
    derived.push(
      response
        .then((answer) => answer.clone().text())
        .then(
          () => null,
          (reason) => reason,
        ),
    );
    return response;
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
  const page = new EventTarget();
  const states = [];
  const stop = watchAccount(page, (state) => states.push(state));
  await settle();
  // focus and pageshow arrive together: each check aborts the one before it.
  page.dispatchEvent(new Event("pageshow"));
  page.dispatchEvent(new Event("focus"));
  await settle();
  assert.deepEqual(states, ["signed-out"]);
  const superseded = await Promise.all(derived.slice(0, 2));
  assert.deepEqual(
    superseded.map((reason) => reason?.name),
    ["AbortError", "AbortError"],
  );
  const event = {
    exception: {
      values: [
        {
          type: "AbortError",
          value: "PRIVATE_REASON",
          mechanism: { type: "auto.browser.global_handlers.onunhandledrejection", handled: false },
        },
      ],
    },
  };
  for (const reason of superseded) {
    assert.equal(reportError(structuredClone(event), { originalException: reason }), null);
  }
  // An answered check is not aborted later, by a new check or by the cleanup, even while its body
  // is still arriving.
  page.dispatchEvent(new Event("focus"));
  await settle();
  assert.deepEqual(states, ["signed-out", "signed-in"]);
  // Any other status keeps the remembered state.
  page.dispatchEvent(new Event("focus"));
  await settle();
  assert.deepEqual(states, ["signed-out", "signed-in"]);
  stop();
  assert.equal(signals.length, 5);
  assert.deepEqual(
    signals.map((signal) => signal.aborted),
    [true, true, false, false, false],
  );
  // A removed listener starts no check.
  page.dispatchEvent(new Event("focus"));
  assert.equal(signals.length, 5);
});

test("a query cancelled when the session expires is not reported", async (t) => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: "custom" });
  t.after(() => vite.close());
  const privacy = await vite.ssrLoadModule("/../../packages/telemetry/src/privacy.ts");
  const { createServices } = await vite.ssrLoadModule("/src/session.tsx");
  const { requestFailure } = await vite.ssrLoadModule("/src/telemetry.ts");
  const { CancelledError } = await vite.ssrLoadModule("@tanstack/react-query");
  const events = [];
  Sentry.init({
    dsn: "https://test@sentry.test/1",
    environment: "test",
    tracesSampleRate: 0,
    defaultIntegrations: [],
    dataCollection: privacy.dataCollection,
    beforeSend: privacy.sanitizeError,
    transport: () => ({
      send: async (envelope) => {
        for (const [header, body] of envelope[1]) {
          if (header.type === "event") events.push(body);
        }
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
  });
  t.after(() => Sentry.close());
  const { queries } = createServices("http://localhost");
  t.after(() => queries.clear());
  // The session-expiry handler cancels in-flight reads this way; each fails with CancelledError.
  const pending = queries.fetchQuery({
    queryKey: ["human", "PRIVATE_ID", "accounts"],
    retry: false,
    queryFn: () => new Promise(() => undefined),
  });
  await queries.cancelQueries({ queryKey: ["human"] }, { revert: false });
  const error = await pending.then(
    () => assert.fail("the cancelled query resolved"),
    (reason) => reason,
  );
  assert.ok(error instanceof CancelledError);
  requestFailure(error, ["human", "PRIVATE_ID", "accounts"]);
  await Sentry.flush();
  assert.deepEqual(events, []);
});

test("a request that never reached TalkTo while the browser is offline is not reported; one that did is", async (t) => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: "custom" });
  t.after(() => vite.close());
  const privacy = await vite.ssrLoadModule("/../../packages/telemetry/src/privacy.ts");
  const { requestFailure } = await vite.ssrLoadModule("/src/telemetry.ts");
  const { ApiError } = await vite.ssrLoadModule("/src/api.ts");
  const events = [];
  Sentry.init({
    dsn: "https://test@sentry.test/1",
    environment: "test",
    tracesSampleRate: 0,
    defaultIntegrations: [],
    dataCollection: privacy.dataCollection,
    beforeSend: privacy.sanitizeError,
    transport: () => ({
      send: async (envelope) => {
        for (const [header, body] of envelope[1]) {
          if (header.type === "event") events.push(body);
        }
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
  });
  t.after(() => Sentry.close());
  const online = Object.getOwnPropertyDescriptor(globalThis.navigator, "onLine");
  Object.defineProperty(globalThis.navigator, "onLine", { value: false, configurable: true });
  t.after(() => {
    if (online) Object.defineProperty(globalThis.navigator, "onLine", online);
    else delete globalThis.navigator.onLine;
  });
  requestFailure(new ApiError("connection_unavailable", "PRIVATE_OFFLINE"), ["session"]);
  requestFailure(new ApiError("storage_unavailable", "PRIVATE_STORAGE", "request-1"), ["session"]);
  requestFailure(new ApiError("connection_unavailable", "PRIVATE_ANSWERED", "request-2"), [
    "session",
  ]);
  await Sentry.flush();
  assert.deepEqual(
    events.map((event) => [event.tags["talkto.code"], event.tags["talkto.request_id"]]),
    [
      ["storage_unavailable", "request-1"],
      ["connection_unavailable", "request-2"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/);
});

test("a request cut off by a reload or a closed tab is not reported; one that TalkTo answered is", async (t) => {
  // The listeners are registered when telemetry.ts loads, so the page must exist first.
  const page = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.window = page;
  globalThis.document = doc;
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  t.after(() => vite.close());
  const privacy = await vite.ssrLoadModule("/../../packages/telemetry/src/privacy.ts");
  const { requestFailure } = await vite.ssrLoadModule("/src/telemetry.ts");
  const { ApiError } = await vite.ssrLoadModule("/src/api.ts");
  const events = [];
  Sentry.init({
    dsn: "https://test@sentry.test/1",
    environment: "test",
    tracesSampleRate: 0,
    defaultIntegrations: [],
    dataCollection: privacy.dataCollection,
    beforeSend: privacy.sanitizeError,
    transport: () => ({
      send: async (envelope) => {
        for (const [header, body] of envelope[1]) {
          if (header.type === "event") events.push(body);
        }
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
  });
  t.after(() => Sentry.close());
  // A visible page that is staying open still reports, so an outage is not hidden.
  requestFailure(new ApiError("connection_unavailable", "PRIVATE_OPEN"), ["session"]);
  page.dispatchEvent(new Event("beforeunload"));
  requestFailure(new ApiError("connection_unavailable", "PRIVATE_RELOAD"), ["session"]);
  page.dispatchEvent(new Event("pagehide"));
  requestFailure(new ApiError("connection_unavailable", "PRIVATE_CLOSED"), ["session"]);
  requestFailure(new ApiError("storage_unavailable", "PRIVATE_STORAGE", "request-1"), ["session"]);
  await Sentry.flush();
  assert.deepEqual(
    events.map((event) => [event.tags["talkto.code"], event.tags["talkto.request_id"]]),
    [
      ["connection_unavailable", undefined],
      ["storage_unavailable", "request-1"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/);
});
