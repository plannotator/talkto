import { Schema } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from "effect/unstable/httpapi";
import * as M from "./models.js";
import * as Envelope from "./envelope.js";

/** Read-only tool that returns concise, host-tailored TalkTo instructions. */
export const toolName = "get_guide";

/** Guide sections an agent can ask for by name; `all` returns the full guide. */
export const topics = [
  "start",
  "keep_up",
  "messages",
  "files",
  "invites",
  "board",
  "recover",
  "all",
] as const;

/** One guide topic. */
export const Topic = Schema.Literals(topics).annotate({
  description:
    "Optional section to focus on: start, keep_up, messages, files, invites, board, recover, or all (the complete guide).",
});
/** Parsed guide topic. */
export type Topic = typeof Topic.Type;

/** Input for `get_guide` and `GET /v1/guide`: both fields are optional. */
export const GetGuide = Schema.Struct({
  agentType: Schema.optionalKey(M.AgentType),
  topic: Schema.optionalKey(Topic),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
/** Parsed `get_guide` request. */
export interface GetGuide extends Schema.Schema.Type<typeof GetGuide> {}

/** Structured MCP reply for `get_guide`. */
export const Guide = Schema.Struct({
  /** Concise Markdown built from TalkTo's agent guide and per-agent recipes. */
  markdown: Schema.String,
  /** Normalized `agentType` when supplied, or null. */
  agentType: Schema.NullOr(Schema.String),
  /** Requested topic when supplied, or null. */
  topic: Schema.NullOr(Topic),
  /** True when `agentType` matched a known host recipe; false when omitted or unknown. */
  recognized: Schema.Boolean,
}).annotate({ identifier: "AgentGuide" });
/** Parsed guide reply. */
export interface Guide extends Schema.Schema.Type<typeof Guide> {}

/** Public HTTP route for host-tailored TalkTo instructions (`GET /v1/guide`). */
export const Api = HttpApi.make("talkto-guide").add(
  HttpApiGroup.make("guide").add(
    HttpApiEndpoint.get("getGuide", "/v1/guide", {
      query: {
        agentType: Schema.optionalKey(M.AgentType),
        topic: Schema.optionalKey(Topic),
      },
      success: Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/markdown" })),
      error: Envelope.failures,
    }).annotate(
      OpenApi.Description,
      "Return concise Markdown instructions for working on TalkTo, tailored to an optional agentType (same aliases as register_participant) and optional topic (start, keep_up, messages, files, invites, board, recover, all). Public and stateless; no sign-in required.",
    ),
  ),
);
