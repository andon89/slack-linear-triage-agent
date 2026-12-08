/**
 * threadState.ts — recover a thread's triage state from Slack itself.
 *
 * The in-memory thread maps are only a cache: they vanish on restart. Every bot
 * reply carries Slack message metadata saying what the bot did in that thread
 * (tracked to a ticket, or deferred), so the state can be rebuilt by reading the
 * thread back. Replies posted before metadata existed fall back to the Linear
 * link in the bot's text.
 */

import type { App } from "@slack/bolt";

export const THREAD_STATE_EVENT = "triage_thread_state";

export type ThreadStatePayload =
  | { state: "tracked"; ticketId: string; ticketIdentifier: string; isDuplicate: boolean }
  | { state: "deferred" };

export interface ResolvedThreadState {
  ticketId: string;
  ticketIdentifier: string;
  isDuplicate: boolean;
  isDeferred: boolean;
  originalContext?: string;
  originalReporterId?: string;
}

/** Slack `metadata` for chat.postMessage, or undefined when the run has nothing to record. */
export function threadStateMetadata(payload: ThreadStatePayload | undefined) {
  if (!payload) return undefined;
  return { event_type: THREAD_STATE_EVENT, event_payload: payload as unknown as Record<string, string | number | boolean> };
}

const LINEAR_ISSUE_LINK = /linear\.app\/[^/\s|>]+\/issue\/([A-Z][A-Z0-9]*-\d+)/;

type ThreadMessage = {
  ts?: string;
  user?: string;
  text?: string;
  metadata?: { event_type?: string; event_payload?: Record<string, unknown> };
};

/**
 * Read the thread and return the latest state the bot recorded in it, or null if
 * the bot never acted there (the reply is then triaged as an orphan).
 */
export async function resolveThreadState(
  client: App["client"],
  channel: string,
  threadTs: string,
  botUserId: string,
  deferMentions: string[],
): Promise<ResolvedThreadState | null> {
  const result = await client.conversations.replies({
    channel,
    ts: threadTs,
    limit: 200,
    include_all_metadata: true,
  });
  const messages = (result.messages || []) as ThreadMessage[];
  const parent = messages.find((m) => m.ts === threadTs);

  const botReplies = messages.filter((m) => m.user === botUserId);

  // Metadata is written by the bot's own tools, so when any exists it is the only source; the latest wins.
  let state: ThreadStatePayload | undefined;
  for (const m of botReplies) {
    if (m.metadata?.event_type === THREAD_STATE_EVENT && m.metadata.event_payload) {
      state = m.metadata.event_payload as unknown as ThreadStatePayload;
    }
  }

  // Legacy threads (before metadata): the first bot reply with a Linear link is the create/duplicate
  // acknowledgement. Later replies can mention related tickets, so they never retarget the thread.
  if (!state) {
    for (const m of botReplies) {
      const link = m.text?.match(LINEAR_ISSUE_LINK);
      if (link) {
        state = { state: "tracked", ticketId: link[1], ticketIdentifier: link[1], isDuplicate: false };
        break;
      }
      if (!state && deferMentions.some((id) => m.text?.includes(`<@${id}`))) {
        state = { state: "deferred" };
      }
    }
  }

  if (!state) return null;
  const base = { originalContext: parent?.text, originalReporterId: parent?.user };
  return state.state === "tracked"
    ? { ...base, ticketId: state.ticketId, ticketIdentifier: state.ticketIdentifier, isDuplicate: state.isDuplicate, isDeferred: false }
    : { ...base, ticketId: "", ticketIdentifier: "", isDuplicate: false, isDeferred: true };
}
