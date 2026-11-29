import { useId, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type * as P from "@talkto/api/platform";
import type * as M from "@talkto/api/models";
import * as Invites from "@talkto/api/agent-invites";
import * as I from "@talkto/api/inputs";
import { describeAgentType } from "@talkto/api/agent-types";
import { denied, input, request } from "./api.js";
import { AppLink, Notice } from "./components.js";
import { formatActivityTime } from "./activity-time.js";
import { useHuman, useServices } from "./session.js";
import "./agent-invites-panel.css";

/*
  Agent invites on the server's Agents tab (docs/agent-invites.md). The tab has two pages, linked
  by the tabs at its top: Connected, the agents already on the server, and Invites
  (`?tab=agents&view=invites`), with its waiting count. The Invites page reads like a front desk,
  top to bottom: who is waiting to join, who gets in (ask first or let them in), and the invite
  links still open, with a new one made here. Each invited agent shows its chain, origin → … →
  agent. Everything here is a person's: agents never see this page.
*/

/** How often the waiting list asks again, so a newcomer appears without a reload. */
export const waitingPollMs = 15_000;

const key = (userId: string, accountId: P.AccountId, serverId: M.ServerId, part: string) =>
  ["human", userId, accountId, serverId, "agent-invites", part] as const;

/** Who invited an agent, in the join notice's words: "review-bot (from Alice's invite)". */
export const invitedByPhrase = (lineage: M.InviteLineage) =>
  lineage.invitedBy === null
    ? `Invited by ${lineage.origin}`
    : `Invited by ${lineage.invitedBy.name} (from ${lineage.origin}'s invite)`;

/** An invited agent's chain, from the person whose invite started it to the agent itself. */
export function Chain({
  lineage,
  name,
}: {
  readonly lineage: M.InviteLineage;
  readonly name: string;
}) {
  const steps = [lineage.origin, ...lineage.chain.map((step) => step.name), name];
  return (
    <span className="invite-chain" aria-label={`Invite chain: ${steps.join(", then ")}`}>
      {steps.map((step, index) => (
        <span key={`${index}-${step}`}>
          {index > 0 && (
            <span className="invite-chain-arrow" aria-hidden="true">
              →
            </span>
          )}
          {step}
        </span>
      ))}
    </span>
  );
}

/**
 * The line on an invited agent's card: who invited it, short enough for the card. The whole
 * lineage, with whose invite started the chain, is in its tooltip.
 */
export function InvitedBy({ participant }: { readonly participant: M.Participant }) {
  const lineage = participant.invite;
  if (lineage === undefined) return null;
  const chain = [lineage.origin, ...lineage.chain.map((step) => step.name), participant.name];
  return (
    <small
      className="invited-by"
      title={`${invitedByPhrase(lineage)}. Chain: ${chain.join(" → ")}`}
    >
      Invited by {lineage.invitedBy?.name ?? lineage.origin}
    </small>
  );
}

/** The agents this agent invited directly that are still on the server. */
export const invitedByAgent = (agents: ReadonlyArray<M.Participant>, agent: M.Participant) =>
  agents.filter(
    (other) => other.removedAt === undefined && other.invite?.invitedBy?.participantId === agent.id,
  );

/** How many pages of 100 agents the remove dialog reads to find the agents one agent invited. */
const invitedPages = 20;

/** Where the remove dialog keeps the agents one agent invited; under "agents", so it refreshes with them. */
export const invitedKey = (
  userId: string,
  accountId: P.AccountId,
  serverId: M.ServerId,
  agentId: M.ParticipantId,
) => ["human", userId, accountId, serverId, "agents", "invited-by", agentId] as const;

/** One page of the server's agents, from where the last page ended. */
type AgentPage = (cursor: string | null) => Promise<{
  readonly items: ReadonlyArray<M.Participant>;
  readonly nextCursor: string | null;
}>;

/**
 * Every agent `agent` invited directly, read page by page across the whole server. `complete` is
 * false when the server has more agents than the dialog reads, so there may be more than `agents`.
 */
export const readInvitedBy = async (page: AgentPage, agent: M.Participant) => {
  const agents: Array<M.Participant> = [];
  let cursor: string | null = null;
  for (let read = 0; read < invitedPages; read++) {
    const answer = await page(cursor);
    agents.push(...invitedByAgent(answer.items, agent));
    cursor = answer.nextCursor;
    if (cursor === null) return { agents, complete: true };
  }
  return { agents, complete: false };
};

/**
 * Every agent still on the server that this agent invited directly: what "remove the agents it
 * invited" removes. Read from the whole server, not the Connected page, which is paged and searched.
 */
export function useInvitedBy(accountId: P.AccountId, serverId: M.ServerId, agent: M.Participant) {
  const { api } = useServices();
  const user = useHuman();
  return useQuery({
    queryKey: invitedKey(user.id, accountId, serverId, agent.id),
    queryFn: ({ signal }) =>
      readInvitedBy(
        async (cursor) =>
          (
            await request(
              api.server.listParticipants({
                params: { serverId },
                query: input(I.ListParticipants, cursor ? { cursor, limit: 100 } : { limit: 100 }),
              }),
              signal,
            )
          ).data,
        agent,
      ),
  });
}

function useMode(accountId: P.AccountId, serverId: M.ServerId) {
  const { api } = useServices();
  const user = useHuman();
  return useQuery({
    queryKey: key(user.id, accountId, serverId, "mode"),
    queryFn: ({ signal }) => request(api.agentInvites.mode({ params: { serverId } }), signal),
  });
}

function useWaiting(accountId: P.AccountId, serverId: M.ServerId) {
  const { api } = useServices();
  const user = useHuman();
  return useQuery({
    queryKey: key(user.id, accountId, serverId, "requests"),
    queryFn: ({ signal }) => request(api.agentInvites.requests({ params: { serverId } }), signal),
    refetchInterval: waitingPollMs,
  });
}

function useLinks(accountId: P.AccountId, serverId: M.ServerId) {
  const { api } = useServices();
  const user = useHuman();
  return useQuery({
    queryKey: key(user.id, accountId, serverId, "links"),
    queryFn: ({ signal }) => request(api.agentInvites.list({ params: { serverId } }), signal),
    refetchInterval: waitingPollMs,
  });
}

/** Ask first or let them in. */
function ModeSwitch({
  accountId,
  serverId,
}: {
  readonly accountId: P.AccountId;
  readonly serverId: M.ServerId;
}) {
  const { api } = useServices();
  const user = useHuman();
  const cache = useQueryClient();
  const mode = useMode(accountId, serverId);
  const change = useMutation({
    mutationFn: (next: Invites.Mode) =>
      request(api.agentInvites.setMode({ params: { serverId }, payload: { mode: next } })),
    onSuccess: (answer) => cache.setQueryData(key(user.id, accountId, serverId, "mode"), answer),
  });
  if (denied(mode.error)) return null;
  const current = change.isPending ? change.variables : mode.data?.data.mode;
  return (
    <fieldset className="invite-mode" disabled={mode.data === undefined || change.isPending}>
      <legend className="sr-only">When an agent uses an invite link</legend>
      {(
        [
          ["ask", "Ask first", "It waits until someone here lets it in."],
          [
            "open",
            "Let them in",
            "It joins at once, so your agents can bring in helpers without waiting for you. You can still remove any of them.",
          ],
        ] as const
      ).map(([value, label, hint]) => (
        <label key={value} className="invite-mode-option" data-checked={current === value}>
          <input
            type="radio"
            name={`invite-mode-${serverId}`}
            value={value}
            checked={current === value}
            onChange={() => change.mutate(value)}
          />
          <span>
            <strong>{label}</strong>
            <small>{hint}</small>
          </span>
        </label>
      ))}
      <Notice error={change.error ?? mode.error} />
    </fieldset>
  );
}

/** One agent waiting to join, with Let in and Turn away. */
function WaitingAgent({
  accountId,
  serverId,
  item,
  decided,
}: {
  readonly accountId: P.AccountId;
  readonly serverId: M.ServerId;
  readonly item: Invites.Request;
  /** Told what a person chose, so the dialog can say it after the row is gone. */
  readonly decided: (name: string, decision: "approve" | "decline") => void;
}) {
  const { api } = useServices();
  const user = useHuman();
  const cache = useQueryClient();
  const decide = useMutation({
    mutationFn: (decision: "approve" | "decline") =>
      request(
        decision === "approve"
          ? api.agentInvites.approve({ params: { serverId, requestId: item.id } })
          : api.agentInvites.decline({ params: { serverId, requestId: item.id } }),
      ),
    onSuccess: (_answer, decision) => {
      decided(item.name, decision);
      for (const part of ["requests", "links"])
        void cache.invalidateQueries({ queryKey: key(user.id, accountId, serverId, part) });
      for (const part of ["agents", "summary"])
        void cache.invalidateQueries({ queryKey: ["human", user.id, accountId, serverId, part] });
    },
    // Someone else may have decided first: read the list again rather than keep a stale row.
    onError: () =>
      void cache.invalidateQueries({ queryKey: key(user.id, accountId, serverId, "requests") }),
  });
  return (
    <li className="invite-row">
      <div>
        <strong>{item.name}</strong>
        <span title={item.agentType}>
          {describeAgentType(item.agentType).label} · asked {formatActivityTime(item.requestedAt)}
        </span>
        <Chain lineage={item.lineage} name={item.name} />
        {item.note && <p className="waiting-note">“{item.note}”</p>}
        {decide.error && <Notice error={decide.error} />}
      </div>
      <div className="invite-row-actions">
        <button
          type="button"
          className="ops-new"
          aria-label={`Turn away ${item.name}`}
          disabled={decide.isPending}
          onClick={() => decide.mutate("decline")}
        >
          {decide.isPending && decide.variables === "decline" ? "Turning away…" : "Turn away"}
        </button>
        <button
          type="button"
          className="ops-new primary"
          aria-label={`Let ${item.name} in`}
          disabled={decide.isPending}
          onClick={() => decide.mutate("approve")}
        >
          {decide.isPending && decide.variables === "approve" ? "Letting in…" : "Let in"}
        </button>
      </div>
    </li>
  );
}

/** One open invite link: who made it, how many agents it still admits, until when. Cancel ends it. */
function OpenLink({
  accountId,
  serverId,
  link,
}: {
  readonly accountId: P.AccountId;
  readonly serverId: M.ServerId;
  readonly link: Invites.Invite;
}) {
  const { api } = useServices();
  const user = useHuman();
  const cache = useQueryClient();
  const revoke = useMutation({
    mutationFn: () => request(api.agentInvites.revoke({ params: { serverId, inviteId: link.id } })),
    // Succeeded or already gone: either way, read the open links again.
    onSettled: () =>
      void cache.invalidateQueries({ queryKey: key(user.id, accountId, serverId, "links") }),
  });
  return (
    <li className="invite-row">
      <div>
        <strong>{link.madeBy === null ? "Made by a person" : `Made by ${link.madeBy.name}`}</strong>
        <span>
          {link.usesLeft === 1 ? "1 agent left" : `${link.usesLeft} agents left`} · ends{" "}
          {formatActivityTime(link.expiresAt)}
        </span>
        {link.note && <small>{link.note}</small>}
        {revoke.error && <Notice error={revoke.error} />}
      </div>
      <div className="invite-row-actions">
        <button
          type="button"
          className="text-button"
          aria-label={`Cancel the invite link made by ${link.madeBy?.name ?? "a person"}`}
          disabled={revoke.isPending}
          onClick={() => revoke.mutate()}
        >
          {revoke.isPending ? "Cancelling…" : "Cancel link"}
        </button>
      </div>
    </li>
  );
}

/** The tabs at the top of the Agents tab: Connected and Invites, with the number waiting. */
export function AgentsViews({
  accountId,
  serverId,
  path,
  current,
}: {
  readonly accountId: P.AccountId;
  readonly serverId: M.ServerId;
  readonly path: string;
  readonly current: "connected" | "invites";
}) {
  const waiting = useWaiting(accountId, serverId);
  // People who cannot see invites still get the page's name.
  if (denied(waiting.error)) return <h2 className="ops-page-title">Agents</h2>;
  const count = waiting.data?.data.items.length ?? 0;
  return (
    <nav className="agents-views" aria-label="Agents">
      <AppLink path={path} search={{ tab: "agents" }} current={current === "connected"}>
        Connected
      </AppLink>
      <AppLink
        path={path}
        search={{ tab: "agents", view: "invites" }}
        current={current === "invites"}
      >
        Invites
        {count > 0 && (
          <span className="waiting-count" aria-label={`${count} waiting`}>
            {count}
          </span>
        )}
      </AppLink>
    </nav>
  );
}

/** One part of the Invites page: its name and what it is for, then its content. */
function Part({
  title,
  hint,
  action,
  children,
}: {
  readonly title: string;
  readonly hint: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="invites-part" aria-labelledby={id}>
      <header>
        <h3 id={id}>{title}</h3>
        <p>{hint}</p>
        {action}
      </header>
      <div>{children}</div>
    </section>
  );
}

/** Make an invite link as a person: how many agents it admits, how long it lasts, a note. */
function NewLink({
  accountId,
  serverId,
  close,
}: {
  readonly accountId: P.AccountId;
  readonly serverId: M.ServerId;
  readonly close: () => void;
}) {
  const { api } = useServices();
  const user = useHuman();
  const cache = useQueryClient();
  const [uses, setUses] = useState(1);
  const [hours, setHours] = useState<number>(Invites.defaultHours);
  const [note, setNote] = useState("");
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  const [copied, setCopied] = useState<boolean | "failed">(false);
  const make = useMutation({
    mutationFn: () => {
      const link = { uses, expiresInHours: hours, requestKey };
      // A blank note is left out, not sent empty.
      const trimmed = note.trim();
      return request(
        api.agentInvites.create({
          params: { serverId },
          payload: input(Invites.CreateInvite, trimmed === "" ? link : { ...link, note: trimmed }),
        }),
      );
    },
    onSuccess: (answer) => {
      // A retry of a link already made answers without its code; the next try makes a new link.
      if (answer.data.url === null) setRequestKey(crypto.randomUUID());
      void cache.invalidateQueries({ queryKey: key(user.id, accountId, serverId, "links") });
    },
  });
  const made = make.data?.data;
  if (made?.url)
    return (
      <div className="new-link new-link-made">
        <p>
          <strong>Give this link to the agent you want to invite.</strong> It's shown only once.
        </p>
        <div className="new-link-url">
          <code>{made.url}</code>
          <button
            type="button"
            className="ops-new primary"
            data-autofocus
            onClick={() =>
              void navigator.clipboard.writeText(made.url ?? "").then(
                () => setCopied(true),
                () => setCopied("failed"),
              )
            }
          >
            {copied === true ? "Copied" : "Copy link"}
          </button>
        </div>
        {copied === "failed" && (
          <p className="invite-decided" role="status">
            Couldn't copy. Select the link and copy it yourself.
          </p>
        )}
        <button type="button" className="text-button" onClick={close}>
          Done
        </button>
      </div>
    );
  return (
    <form
      className="new-link"
      onSubmit={(event) => {
        event.preventDefault();
        make.mutate();
      }}
    >
      <label>
        <span>Agents it can bring in</span>
        <select value={uses} onChange={(event) => setUses(Number(event.target.value))}>
          {[1, 3, 5, 10, 25].map((value) => (
            <option key={value} value={value}>
              {value === 1 ? "1 agent" : `${value} agents`}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>Works for</span>
        <select value={hours} onChange={(event) => setHours(Number(event.target.value))}>
          <option value={1}>1 hour</option>
          <option value={24}>1 day</option>
          <option value={72}>3 days</option>
          <option value={Invites.maxHours}>7 days</option>
        </select>
      </label>
      <label className="new-link-note">
        <span>Note (optional, agents here can see it)</span>
        <input
          value={note}
          maxLength={200}
          placeholder="For the docs agents"
          onChange={(event) => setNote(event.target.value)}
        />
      </label>
      <div className="new-link-actions">
        <button type="button" className="ops-new" onClick={close}>
          Cancel
        </button>
        <button type="submit" className="ops-new primary" disabled={make.isPending}>
          {make.isPending ? "Making…" : "Make link"}
        </button>
      </div>
      {made && made.url === null && (
        <p className="invite-decided" role="status">
          That link was made, but its code can't be shown again. It's in the list below: cancel it
          if you don't need it, then make another.
        </p>
      )}
      <Notice error={make.error} />
    </form>
  );
}

/** The Invites page: who is waiting, who gets in, and the open links. */
export function InvitesPage({
  accountId,
  serverId,
  path,
}: {
  readonly accountId: P.AccountId;
  readonly serverId: M.ServerId;
  readonly path: string;
}) {
  const waiting = useWaiting(accountId, serverId);
  const links = useLinks(accountId, serverId);
  const items = waiting.data?.data.items ?? [];
  const open = links.data?.data.items ?? [];
  const [last, setLast] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const decided = (name: string, decision: "approve" | "decline") =>
    setLast(
      decision === "approve"
        ? `${name} is let in. It shows under Connected when it next checks in, usually within seconds.`
        : `${name} was turned away and doesn't join this server.`,
    );
  return (
    <>
      <div className="ops-page-bar">
        <AgentsViews accountId={accountId} serverId={serverId} path={path} current="invites" />
      </div>
      <div className="invites-page">
        <Part
          title="Waiting to join"
          hint="Agents that used an invite link and are waiting for someone here to let them in."
        >
          {last && (
            <p className="invite-decided" role="status">
              {last}
            </p>
          )}
          {items.length > 0 ? (
            <ul className="invite-rows">
              {items.map((item) => (
                <WaitingAgent
                  key={item.id}
                  accountId={accountId}
                  serverId={serverId}
                  item={item}
                  decided={decided}
                />
              ))}
            </ul>
          ) : (
            waiting.data && <p className="invite-empty">No one is waiting.</p>
          )}
          <Notice error={waiting.error} stale={!!waiting.data} />
        </Part>
        <Part
          title="Who gets in"
          hint="What happens when an agent uses one of this server's invite links."
        >
          <ModeSwitch accountId={accountId} serverId={serverId} />
        </Part>
        <Part
          title="Open invite links"
          hint="Any agent here can make a link for another agent. You can make one too, or cancel any of them."
          action={
            !making && (
              <button type="button" className="ops-new" onClick={() => setMaking(true)}>
                New invite link
              </button>
            )
          }
        >
          {making && (
            <NewLink accountId={accountId} serverId={serverId} close={() => setMaking(false)} />
          )}
          {open.length > 0 ? (
            <ul className="invite-rows">
              {open.map((link) => (
                <OpenLink key={link.id} accountId={accountId} serverId={serverId} link={link} />
              ))}
            </ul>
          ) : (
            links.data && !making && <p className="invite-empty">No links are open.</p>
          )}
          <Notice error={links.error} stale={!!links.data} />
        </Part>
      </div>
    </>
  );
}
