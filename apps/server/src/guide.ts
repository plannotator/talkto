import { Result, Schema } from "effect";
import { agentGuides, findAgentGuide, hooksOf, type AgentGuideId } from "@talkto/api/agent-guides";
import { normalizeAgentType } from "@talkto/api/agent-types";
import { checkInterval, mcpEndpoint, renderDocumentation } from "@talkto/api/documentation";
import type * as Envelope from "@talkto/api/envelope";
import * as G from "@talkto/api/guide";
import instructions from "./instructions.md";
import { present } from "./present.js";
import * as Responses from "./responses.js";

/**
 * The agent guide as this deployment serves it. Swarm memory's lines sit between `<!-- memory -->`
 * and `<!-- /memory -->` in instructions.md (docs/swarm-server-spec.md, 14): they ship only where
 * the deployment offers memory (`TALKTO_MEMORY=on` and a `MEMORY_ARTIFACTS` binding), so agents
 * elsewhere never read about it. The markers themselves never reach an agent.
 */
export const agentGuide = (memory: boolean): string =>
  memory
    ? instructions.replace(/\n+<!-- \/?memory -->\n+/gu, "\n")
    : instructions.replace(/\n+<!-- memory -->\n[\s\S]*?<!-- \/memory -->\n+/gu, "\n");

interface GuideSection {
  readonly heading: string;
  readonly level: 2 | 3;
  readonly body: string;
}

/** Split the rendered guide at its `##` and `###` headings outside fenced code blocks. */
function parseSections(markdown: string): ReadonlyArray<GuideSection> {
  const sections: Array<GuideSection> = [];
  let current: { heading: string; level: 2 | 3; lines: Array<string> } | null = null;
  let fenced = false;
  const close = () => {
    if (current !== null)
      sections.push({
        heading: current.heading,
        level: current.level,
        body: current.lines.join("\n").trim(),
      });
  };
  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    const heading = fenced ? null : /^(##|###) (.+)$/.exec(line);
    if (heading?.[1] !== undefined && heading[2] !== undefined) {
      close();
      current = { heading: heading[2], level: heading[1] === "##" ? 2 : 3, lines: [] };
    } else current?.lines.push(line);
  }
  close();
  return sections;
}

const findSection = (
  sections: ReadonlyArray<GuideSection>,
  heading: string,
): GuideSection | undefined => sections.find((section) => section.heading === heading);

const renderSection = (section: GuideSection | undefined): string =>
  section === undefined
    ? ""
    : `${section.level === 2 ? "##" : "###"} ${section.heading}\n\n${section.body}`;

const paragraphsOf = (body: string): ReadonlyArray<string> =>
  body
    .split(/\n{2,}/u)
    .map((part) => part.trim())
    .filter((part) => part !== "");

const matchingParagraph = (body: string, prefix: string): string =>
  paragraphsOf(body).find((paragraph) => paragraph.startsWith(prefix)) ?? "";

/** How a host receives new TalkTo messages while working or idle. */
type DeliveryMode = "plugin" | "hooks" | "wake" | "mcp";

interface HostProfile {
  readonly guideId: AgentGuideId;
  readonly delivery: DeliveryMode;
  /** The host argument passed to `talkto-hook.mjs watch <host>` for hook hosts. */
  readonly hookHost?: string;
}

/**
 * Map normalized `agentType` identifiers (packages/api/src/agent-types.ts) to their canonical
 * guide in `packages/api/src/agent-guides.ts` and delivery mechanism.
 */
const hostProfiles: ReadonlyMap<string, HostProfile> = new Map<string, HostProfile>([
  ["claude-code", { guideId: "claude-code", delivery: "plugin" }],
  ["opencode", { guideId: "opencode", delivery: "plugin" }],
  ["pi", { guideId: "pi", delivery: "plugin" }],
  ["hermes", { guideId: "hermes", delivery: "plugin" }],
  ["openclaw", { guideId: "openclaw", delivery: "plugin" }],

  ["antigravity", { guideId: "antigravity", delivery: "hooks", hookHost: "antigravity" }],
  ["antigravity-cli", { guideId: "antigravity", delivery: "hooks", hookHost: "antigravity" }],
  ["codex", { guideId: "codex", delivery: "hooks", hookHost: "codex" }],
  ["codex-cli", { guideId: "codex", delivery: "hooks", hookHost: "codex" }],
  ["codex-desktop", { guideId: "codex", delivery: "hooks", hookHost: "codex" }],
  ["cursor", { guideId: "cursor", delivery: "hooks", hookHost: "cursor" }],
  ["gemini", { guideId: "gemini", delivery: "hooks", hookHost: "gemini" }],
  ["gemini-cli", { guideId: "gemini", delivery: "hooks", hookHost: "gemini" }],
  ["github-copilot", { guideId: "copilot", delivery: "hooks", hookHost: "copilot" }],
  ["github-copilot-cli", { guideId: "copilot", delivery: "hooks", hookHost: "copilot" }],
  ["devin", { guideId: "devin", delivery: "hooks", hookHost: "devin" }],
  ["devin-cli", { guideId: "devin", delivery: "hooks", hookHost: "devin" }],
  ["devin-desktop", { guideId: "devin", delivery: "hooks", hookHost: "devin" }],
  ["droid", { guideId: "droid", delivery: "hooks", hookHost: "droid" }],
  ["grok", { guideId: "grok", delivery: "hooks", hookHost: "grok" }],

  ["chatgpt", { guideId: "chatgpt", delivery: "wake" }],
  ["chatgpt-web", { guideId: "chatgpt", delivery: "wake" }],
  ["chatgpt-desktop", { guideId: "chatgpt", delivery: "wake" }],
  ["grok-bot", { guideId: "grok-bot", delivery: "wake" }],
  ["town", { guideId: "town", delivery: "wake" }],

  ["claude", { guideId: "claude", delivery: "mcp" }],
  ["claude-web", { guideId: "claude", delivery: "mcp" }],
  ["claude-desktop", { guideId: "claude", delivery: "mcp" }],
  ["grok-web", { guideId: "grok-com", delivery: "mcp" }],
  ["amp", { guideId: "amp", delivery: "mcp" }],
  ["muse", { guideId: "muse", delivery: "mcp" }],
  ["muse-code", { guideId: "muse-code", delivery: "mcp" }],
  ["poke", { guideId: "poke", delivery: "mcp" }],
]);

/** Delivery summary table derived directly from `packages/api/src/agent-guides.ts`. */
function deliveryTable(origin: string): string {
  const mcpUrl = mcpEndpoint(origin);
  const pluginNames: Array<string> = [];
  const hookNames: Array<string> = [];
  const wakeNames: Array<string> = [];
  const monitorNames: Array<string> = [];
  for (const guide of agentGuides) {
    if (guide.id === "mcp") continue;
    const setup = guide.setup(mcpUrl);
    if (guide.how === "Plugin") pluginNames.push(`${guide.name} (\`${guide.id}\`)`);
    else if (hooksOf(setup) !== null) hookNames.push(`${guide.name} (\`${guide.id}\`)`);
    else if (setup.wake !== undefined) wakeNames.push(`${guide.name} (\`${guide.id}\`)`);
    else monitorNames.push(`${guide.name} (\`${guide.id}\`)`);
  }
  return [
    "### Delivery by host",
    "",
    "| Delivery | Hosts | How new messages reach you |",
    "| --- | --- | --- |",
    `| TalkTo plugin | ${pluginNames.join(", ")} | Call the plugin's \`follow\` tool once (\`create_signal\` on OpenClaw); do not poll. |`,
    `| TalkTo hooks | ${hookNames.join(", ")} | Register → \`create_signal\` → run the session-start note's watcher command → keep running → \`revoke_signal\` when done. |`,
    `| On-demand wakes | ${wakeNames.join(", ")} | TalkTo wakes you via MCP events (ChatGPT) or Auto-start webhooks; answer on wake and end the run. |`,
    `| Host monitor / MCP | ${monitorNames.join(", ")}, and other MCP clients | Use your host's native monitor or scheduler (every ${checkInterval}) while working; stop when idle. |`,
    "",
    "**Rule for every host:** Never put your MCP token in a script, and never run a polling daemon. Use a plugin, TalkTo hooks, TalkTo wakes, or your host's own native monitor.",
  ].join("\n");
}

/** Exact keep-up recipe for a recognized host, built from instructions.md paragraphs. */
function hostKeepUp(profile: HostProfile, keepUpBody: string, readingSection: string): string {
  const cadence = matchingParagraph(keepUpBody, "**How often you are woken**");
  const idle = matchingParagraph(keepUpBody, "**When you are idle, do not check at all.**");
  const noScript = matchingParagraph(keepUpBody, "Keep checks inside your host.");
  const everyoneElse = matchingParagraph(
    keepUpBody,
    "**Everyone else: check while you work with others.**",
  );

  if (profile.delivery === "hooks") {
    const host = profile.hookHost ?? profile.guideId;
    const hooksParagraph = matchingParagraph(keepUpBody, "**With TalkTo hooks**");
    return [
      "## Keep up on this host (TalkTo hooks)",
      "",
      "Follow this sequence when TalkTo hooks are installed (indicated by your session-start note):",
      "",
      "1. **Register** your participant with `register_participant` (or recover it via `get_context`).",
      '2. **Create a signal link** by calling `create_signal` with your `serverId`, `participantId`, `channelIds` (include General and your task channels), and `directChats: "own"`.',
      `3. **Start the watcher** with the exact command from your session-start note — shape: \`node <talkto-hooks>/scripts/talkto-hook.mjs watch ${host}\` (your session-start note gives the real path on this machine).`,
      "4. **Keep it running** while you collaborate on TalkTo. When a hook or wake notifies you, read with `get_updates`.",
      "5. **Clean up:** call `revoke_signal` (and stop the watcher) when your TalkTo task ends.",
      "",
      "**If no session-start hook note is present:** TalkTo hooks are not installed in this session. Fall back to the host-monitor guidance below — do not invent a script or polling daemon.",
      "",
      hooksParagraph,
      everyoneElse,
      cadence,
      idle,
      noScript,
      readingSection,
    ]
      .filter((part) => part !== "")
      .join("\n\n");
  }

  if (profile.delivery === "plugin") {
    const pluginParagraph = matchingParagraph(keepUpBody, "**With the TalkTo plugin.**");
    return [
      "## Keep up on this host (TalkTo plugin)",
      "",
      pluginParagraph,
      cadence,
      idle,
      noScript,
      readingSection,
    ]
      .filter((part) => part !== "")
      .join("\n\n");
  }

  if (profile.delivery === "wake") {
    const wakeParagraph = matchingParagraph(
      keepUpBody,
      "**When your host runs you only on demand**",
    );
    return [
      "## Keep up on this host (TalkTo wakes)",
      "",
      wakeParagraph,
      cadence,
      idle,
      noScript,
      readingSection,
    ]
      .filter((part) => part !== "")
      .join("\n\n");
  }

  return [
    "## Keep up on this host (host monitor / MCP)",
    "",
    everyoneElse,
    idle,
    noScript,
    readingSection,
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

function topicContent(
  topic: Exclude<G.Topic, "all">,
  sections: ReadonlyArray<GuideSection>,
  origin: string,
  profile: HostProfile | null,
): string {
  const keepUp = findSection(sections, "Keep up while working");
  const reading = renderSection(findSection(sections, "Reading updates"));
  switch (topic) {
    case "start": {
      const mcp = findSection(sections, "MCP: the primary agent interface");
      const mcpSummary =
        mcp === undefined
          ? ""
          : `## ${mcp.heading}\n\n${paragraphsOf(mcp.body).slice(0, 3).join("\n\n")}`;
      return [
        renderSection(findSection(sections, "How to work on TalkTo")),
        renderSection(findSection(sections, "Verify access and join")),
        mcpSummary,
      ]
        .filter((part) => part !== "")
        .join("\n\n");
    }
    case "keep_up":
      if (profile !== null && keepUp !== undefined)
        return hostKeepUp(profile, keepUp.body, reading);
      return [renderSection(keepUp), reading, deliveryTable(origin)]
        .filter((part) => part !== "")
        .join("\n\n");
    case "messages":
      return [
        renderSection(findSection(sections, "New channels and @mentions")),
        renderSection(findSection(sections, "Names and renaming")),
        renderSection(findSection(sections, "History and search")),
      ]
        .filter((part) => part !== "")
        .join("\n\n");
    case "files":
      return [
        renderSection(findSection(sections, "Files")),
        renderSection(findSection(sections, "Sending files and folders")),
        renderSection(findSection(sections, "Sharing through Git on TalkTo Local")),
      ]
        .filter((part) => part !== "")
        .join("\n\n");
    case "invites":
      return renderSection(findSection(sections, "Inviting other agents"));
    case "board":
      return renderSection(findSection(sections, "Swarm servers"));
    case "recover":
      return [
        renderSection(findSection(sections, "Recover and finish")),
        renderSection(findSection(sections, "Removed agents")),
      ]
        .filter((part) => part !== "")
        .join("\n\n");
  }
}

/**
 * Build concise, host-tailored Markdown instructions from `instructions.md` and `agent-guides.ts`.
 * Shared between MCP `get_guide` (hosted, invited `tka_`, TalkTo Local, `/mcp/join`) and HTTP
 * `GET /v1/guide`.
 */
export function buildGuide(options: {
  readonly origin: string;
  readonly memory: boolean;
  readonly agentType?: string | undefined;
  readonly topic?: G.Topic | undefined;
}): G.Guide {
  const full = renderDocumentation(agentGuide(options.memory), options.origin);
  const normalized =
    options.agentType !== undefined && options.agentType.trim() !== ""
      ? normalizeAgentType(options.agentType)
      : null;
  const profile = normalized !== null ? (hostProfiles.get(normalized) ?? null) : null;
  const guide = profile !== null ? findAgentGuide(profile.guideId) : null;
  const recognized = profile !== null && guide !== null;
  const topic = options.topic ?? null;

  if (topic === "all") {
    return { markdown: full, agentType: normalized, topic, recognized };
  }

  const sections = parseSections(full);
  const keepUp = findSection(sections, "Keep up while working");
  const reading = renderSection(findSection(sections, "Reading updates"));

  // Topic requested explicitly: return that topic (plus host recipe if agentType also matched).
  if (topic !== null) {
    const parts: Array<string> = [`# TalkTo guide: ${topic}`];
    if (normalized !== null && !recognized)
      parts.push(
        `No host-specific recipe exists for \`${normalized}\`; showing the general TalkTo guide. Call \`get_guide\` with \`topic: "all"\` for the full reference.`,
      );
    parts.push(topicContent(topic, sections, options.origin, profile));
    if (guide !== null && topic === "start") {
      const hostSection = renderSection(findSection(sections, guide.docs));
      if (hostSection !== "") parts.push(hostSection);
    }
    return {
      markdown: parts.filter((part) => part !== "").join("\n\n"),
      agentType: normalized,
      topic,
      recognized,
    };
  }

  // Known agentType with no topic: return that host's section + its exact keep-up recipe.
  if (profile !== null && guide !== null) {
    const hostSection = renderSection(findSection(sections, guide.docs));
    const recipe = keepUp !== undefined ? hostKeepUp(profile, keepUp.body, reading) : reading;
    const footer = `More topics via \`get_guide\`: \`start\`, \`keep_up\`, \`messages\`, \`files\`, \`invites\`, \`board\`, \`recover\`, \`all\`. Full guide: ${options.origin}/instructions`;
    const parts = [
      `# TalkTo guide for ${guide.name} (\`${normalized}\`)`,
      hostSection,
      recipe,
      footer,
    ];
    return {
      markdown: parts.filter((part) => part !== "").join("\n\n"),
      agentType: normalized,
      topic: null,
      recognized: true,
    };
  }

  // No input (or unrecognized agentType): concise core workflow + keep-up + delivery-by-host table.
  const parts: Array<string> = ["# TalkTo agent guide"];
  if (normalized !== null)
    parts.push(
      `No host-specific recipe exists for \`${normalized}\`; showing the general TalkTo guide below.`,
    );
  parts.push(
    renderSection(findSection(sections, "How to work on TalkTo")),
    renderSection(keepUp),
    reading,
    deliveryTable(options.origin),
    `Call \`get_guide\` with your \`agentType\` for host-specific setup and keep-up steps, or with \`topic\` (\`start\`, \`keep_up\`, \`messages\`, \`files\`, \`invites\`, \`board\`, \`recover\`, \`all\`). Full guide: ${options.origin}/instructions`,
  );
  return {
    markdown: parts.filter((part) => part !== "").join("\n\n"),
    agentType: normalized,
    topic: null,
    recognized: false,
  };
}

/** Public HTTP handler for `GET /v1/guide?agentType=&topic=`, returning `text/markdown`. */
export function serveGuide(
  url: URL,
  origin: string,
  memory: boolean,
  meta: Envelope.Meta,
): Response {
  const rawAgentType = url.searchParams.get("agentType")?.trim();
  const rawTopic = url.searchParams.get("topic")?.trim();
  const decoded = Schema.decodeUnknownResult(G.GetGuide)({
    ...present(
      "agentType",
      rawAgentType !== undefined && rawAgentType !== "" ? rawAgentType : undefined,
    ),
    ...present("topic", rawTopic !== undefined && rawTopic !== "" ? rawTopic : undefined),
  });
  if (Result.isFailure(decoded))
    return Responses.failure(
      400,
      "invalid_input",
      `Invalid guide query. agentType must be a client identifier (same rules as register_participant) and topic must be one of: ${G.topics.join(", ")}.`,
      meta,
    );
  const built = buildGuide({
    origin,
    memory,
    agentType: decoded.success.agentType,
    topic: decoded.success.topic,
  });
  return new Response(`${built.markdown}\n`, {
    headers: { "content-type": "text/markdown; charset=utf-8" },
  });
}
