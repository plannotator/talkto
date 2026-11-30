#!/usr/bin/env node
/**
 * Zero-dependency Node 24 CLI helper for TalkTo agent recruitment.
 *
 * Reads TALKTO_API_KEY (personal full-access key, tk_...) and optional TALKTO_ORIGIN
 * (defaults to https://talkto.sh). Emits structured JSON on stdout and diagnostics on stderr.
 */
import { randomUUID } from "node:crypto";
import { exit, stderr, stdout, argv, env } from "node:process";

const DEFAULT_ORIGIN = "https://talkto.sh";

const HELP = `Usage:
  node scripts/talkto-use-agent.mjs <command> [options]

Commands:
  orgs                                List TalkTo organizations
  servers [--account <id>]            List accessible servers (or managed servers in an org)
  create-server --name <name>         Create a new TalkTo server
                [--account <id>] [--board] [--request-key <uuid>]
  invite --server <id>                Mint an agent invite link (returns code, url, mode, approvalUrl)
         [--participant <id>] [--note <text>] [--uses <1-25>] [--hours <1-168>] [--request-key <uuid>]
  mode --server <id> [--set ask|open] Read or update the server's invite approval mode
  waiting --server <id>               List agents waiting for approval
  approve --server <id> --request <id> Approve a waiting agent join request

Global options:
  --origin <url>   TalkTo origin (default: $TALKTO_ORIGIN or https://talkto.sh)
  --dry-run        Print the HTTP request without sending (no TALKTO_API_KEY required)
  --json           Emit compact JSON on stdout (structured JSON is always emitted)
  -h, --help       Show this help text

Environment:
  TALKTO_API_KEY   Personal TalkTo API key (tk_...). Create one at:
                   https://talkto.sh/app/account/api-keys?new=1&name=use-agents&access=full
  TALKTO_ORIGIN    Optional self-hosted TalkTo origin (e.g. https://talkto.example.com)
`;

function parseArgs(raw) {
  const boolFlags = new Set();
  const valueFlags = new Map();
  const positionals = [];
  for (let i = 0; i < raw.length; i += 1) {
    const token = raw[i];
    if (token === "-h" || token === "--help") {
      boolFlags.add("help");
      continue;
    }
    if (token === "--dry-run" || token === "--json" || token === "--board") {
      boolFlags.add(token.slice(2));
      continue;
    }
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = raw[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Missing value for --${key}`);
      }
      valueFlags.set(key, next);
      i += 1;
      continue;
    }
    positionals.push(token);
  }
  return { command: positionals[0], positionals: positionals.slice(1), boolFlags, valueFlags };
}

function stringFlag(valueFlags, name) {
  const value = valueFlags.get(name);
  return value !== undefined && value.trim() !== "" ? value.trim() : undefined;
}

class HttpError extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}

function intFlag(flags, name, min, max) {
  const raw = stringFlag(flags, name);
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || String(parsed) !== raw || parsed < min || parsed > max) {
    throw new Error(`--${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function requiredFlag(flags, name) {
  const value = stringFlag(flags, name);
  if (value === undefined) throw new Error(`Missing required option --${name}`);
  return value;
}

function resolveOrigin(flags) {
  const raw = stringFlag(flags, "origin") ?? env.TALKTO_ORIGIN ?? DEFAULT_ORIGIN;
  const url = new URL(raw);
  return url.origin;
}

function approvalUrlFor(origin, serverId) {
  return `${origin}/app/shared/${serverId}?tab=agents&view=invites`;
}

function apiKeyUrlFor(origin) {
  return `${origin}/app/account/api-keys?new=1&name=use-agents&access=full`;
}

function writeJson(value, compact) {
  stdout.write(`${JSON.stringify(value, null, compact ? 0 : 2)}\n`);
}

async function request(origin, method, path, body, dryRun) {
  const url = `${origin}${path}`;
  if (dryRun) {
    const plan = { dryRun: true, method, url };
    if (body !== undefined) plan.body = body;
    return plan;
  }
  const apiKey = env.TALKTO_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      `TALKTO_API_KEY is not set. Create a full-access key at ${apiKeyUrlFor(origin)} and export TALKTO_API_KEY="tk_..."`,
    );
  }
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${apiKey}`,
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(url, init);
  const text = await response.text();
  let parsed = null;
  if (text.trim() !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
  }
  if (!response.ok) {
    const code = parsed?.error?.code ?? `http_${response.status}`;
    const message = parsed?.error?.message ?? response.statusText;
    throw new HttpError(`${method} ${path} failed (${response.status} ${code}): ${message}`, {
      status: response.status,
      code,
      message,
      body: parsed,
    });
  }
  return parsed?.data ?? parsed;
}

async function resolveAccountId(origin, flags, dryRun) {
  const explicit = stringFlag(flags, "account");
  if (explicit !== undefined) return explicit;
  if (dryRun) return "<account-id>";
  const accounts = await request(origin, "GET", "/v1/accounts", undefined, false);
  const creatable = (accounts?.items ?? []).filter((item) => item?.permissions?.createServer);
  if (creatable.length === 1) return creatable[0].id;
  if (creatable.length === 0) {
    throw new Error(
      `No TalkTo organization with server-creation permission was found. Create one at ${origin}/app`,
    );
  }
  const choices = creatable.map((item) => `${item.name} (${item.id})`).join(", ");
  throw new Error(
    `Multiple organizations can create servers. Re-run with --account <id>. Choices: ${choices}`,
  );
}

async function run() {
  const { command, boolFlags, valueFlags } = parseArgs(argv.slice(2));
  const compact = boolFlags.has("json");
  if (boolFlags.has("help") || command === undefined || command === "help") {
    stdout.write(HELP);
    return;
  }
  const origin = resolveOrigin(valueFlags);
  const dryRun = boolFlags.has("dry-run");

  if (command === "orgs") {
    const result = await request(origin, "GET", "/v1/accounts", undefined, dryRun);
    writeJson(result, compact);
    return;
  }

  if (command === "servers") {
    const accountId = stringFlag(valueFlags, "account");
    const path = accountId === undefined ? "/v1/servers" : `/v1/accounts/${accountId}/servers`;
    const result = await request(origin, "GET", path, undefined, dryRun);
    writeJson(result, compact);
    return;
  }

  if (command === "create-server") {
    const name = requiredFlag(valueFlags, "name");
    const accountId = await resolveAccountId(origin, valueFlags, dryRun);
    const payload = {
      name,
      requestKey: stringFlag(valueFlags, "request-key") ?? randomUUID(),
    };
    if (boolFlags.has("board")) payload.board = true;
    const result = await request(
      origin,
      "POST",
      `/v1/accounts/${accountId}/servers`,
      payload,
      dryRun,
    );
    writeJson(result, compact);
    return;
  }

  if (command === "invite") {
    const serverId = requiredFlag(valueFlags, "server");
    const payload = {
      requestKey: stringFlag(valueFlags, "request-key") ?? randomUUID(),
    };
    const participantId = stringFlag(valueFlags, "participant");
    if (participantId !== undefined) payload.participantId = participantId;
    const note = stringFlag(valueFlags, "note");
    if (note !== undefined) payload.note = note;
    const uses = intFlag(valueFlags, "uses", 1, 25);
    if (uses !== undefined) payload.uses = uses;
    const hours = intFlag(valueFlags, "hours", 1, 168);
    if (hours !== undefined) payload.expiresInHours = hours;
    const result = await request(
      origin,
      "POST",
      `/v1/servers/${serverId}/agent-invites`,
      payload,
      dryRun,
    );
    if (!dryRun && result && result.approvalUrl === undefined) {
      result.approvalUrl = approvalUrlFor(origin, serverId);
    }
    writeJson(result, compact);
    return;
  }

  if (command === "mode") {
    const serverId = requiredFlag(valueFlags, "server");
    const desired = stringFlag(valueFlags, "set");
    if (desired !== undefined) {
      if (desired !== "ask" && desired !== "open") {
        throw new Error('--set must be "ask" or "open"');
      }
      const result = await request(
        origin,
        "PUT",
        `/v1/servers/${serverId}/agent-invites/mode`,
        { mode: desired },
        dryRun,
      );
      writeJson(result, compact);
      return;
    }
    const result = await request(
      origin,
      "GET",
      `/v1/servers/${serverId}/agent-invites/mode`,
      undefined,
      dryRun,
    );
    writeJson(result, compact);
    return;
  }

  if (command === "waiting") {
    const serverId = requiredFlag(valueFlags, "server");
    const result = await request(
      origin,
      "GET",
      `/v1/servers/${serverId}/agent-invites/requests`,
      undefined,
      dryRun,
    );
    writeJson(result, compact);
    return;
  }

  if (command === "approve") {
    const serverId = requiredFlag(valueFlags, "server");
    const requestId = requiredFlag(valueFlags, "request");
    const result = await request(
      origin,
      "POST",
      `/v1/servers/${serverId}/agent-invites/requests/${requestId}/approve`,
      undefined,
      dryRun,
    );
    writeJson(result, compact);
    return;
  }

  throw new Error(`Unknown command "${command}". Run with --help for usage.`);
}

run().catch((error) => {
  stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  if (error instanceof HttpError) {
    stderr.write(`${JSON.stringify(error.details)}\n`);
  }
  exit(1);
});
