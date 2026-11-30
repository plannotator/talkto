import type * as A from "@talkto/api/agent";

/**
 * Readers that keep asking `get_updates` from one checkpoint while messages wait there. A client
 * that can read a page moves on to the page's checkpoint, so asking again and again from the same
 * one means it cannot take the page: on November 16, 2026 a Claude Code session whose MCP client
 * refused an added reply field polled one checkpoint for three and a half hours, and nothing on
 * the server showed it (docs/incidents/2026-11-16-follow-stopped.md).
 *
 * Kept in the server object's memory only: entries exist while messages wait for a reader, a
 * restart forgets them, and each participant and checkpoint is reported at most once.
 */

/** Answers from one checkpoint, each with messages waiting, after which the reader is reported. */
export const stuckPolls = 5;

/**
 * Calls closer together than this count as one client check: a transient read retried on a fresh
 * stub, and a plugin asking again after its own timeout, are the same check, not a new one. A
 * reader that is really stuck keeps asking for minutes or hours, so it is still reported.
 */
export const checkSpacingMs = 30_000;

interface Reader {
  readonly checkpoint: string;
  polls: number;
  counted: number;
  reported: boolean;
}

/** One reader to report: who, and the plugin its calls named, if any. */
export interface Stuck {
  readonly serverId: string;
  readonly participantId: string;
  readonly plugin: string | null;
  readonly polls: number;
}

/** `TALKTO_STUCK_READER_SPACING_SECONDS` as milliseconds; unset or invalid keeps the default. */
export const spacingFromEnv = (value: string | undefined): number => {
  const seconds = value === undefined ? Number.NaN : Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : checkSpacingMs;
};

export class StuckReaders {
  private readonly readers = new Map<string, Reader>();

  private readonly spacingMs: number;

  constructor(spacingMs: number = checkSpacingMs) {
    this.spacingMs = spacingMs;
  }

  /** Records one `get_updates` call and its answer; the reader to report, or null. */
  observe(input: typeof A.GetUpdates.Type, reply: A.Reply, now = Date.now()): Stuck | null {
    if (input.mode === "start") {
      this.readers.delete(input.participantId);
      return null;
    }
    if (input.mode !== "poll") return null;
    const waiting = "data" in reply && "messages" in reply.data && reply.data.messages.length > 0;
    if (!waiting) {
      this.readers.delete(input.participantId);
      return null;
    }
    const seen = this.readers.get(input.participantId);
    if (seen === undefined || seen.checkpoint !== input.checkpoint) {
      this.readers.set(input.participantId, {
        checkpoint: input.checkpoint,
        polls: 1,
        counted: now,
        reported: false,
      });
      return null;
    }
    if (now - seen.counted < this.spacingMs) return null;
    seen.polls += 1;
    seen.counted = now;
    if (seen.reported || seen.polls < stuckPolls) return null;
    seen.reported = true;
    return {
      serverId: input.serverId,
      participantId: input.participantId,
      plugin: input.plugin ?? null,
      polls: seen.polls,
    };
  }
}
