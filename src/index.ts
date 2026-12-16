import "./env.js";
import { App, LogLevel } from "@slack/bolt";
import { LinearClient } from "@linear/sdk";
import { resolveThreadState } from "./threadState.js";
import { refreshProjectCatalog } from "./tools.js";
import { triageMessage, setDependencies, type TriageImage, type TriageAction, type VideoRef, uploadImageToLinearCdn, handleThreadReply, triageOrphanThreadReply, handleDeferredFollowup, handleDirectCommand, handleMessageEdit, handleMessageDelete } from "./agent.js";
import appConfig from "./config.js";

type SlackFile = { name: string; mimetype: string; url_private: string };

/**
 * Re-host a message's screenshots on Linear's CDN (and keep the bytes so the agent can see them),
 * and list its videos. Videos are not downloaded here; the agent fetches frames on demand.
 */
async function prepareMedia(files: SlackFile[] | undefined, messageTs: string): Promise<{ images: TriageImage[]; videos: VideoRef[] }> {
  const images: TriageImage[] = [];
  const videos: VideoRef[] = [];
  for (const file of files ?? []) {
    if (file.mimetype?.startsWith("image/")) {
      const result = await uploadImageToLinearCdn(file.url_private, file.name, file.mimetype);
      if (result) images.push({ url: result.url, base64: result.buffer.toString("base64"), contentType: result.contentType });
    } else if (file.mimetype?.startsWith("video/")) {
      videos.push({ name: file.name, messageTs });
    }
  }
  if (images.length || videos.length) console.log(`Media: ${images.length} image(s) uploaded (with vision), ${videos.length} video(s) noted`);
  return { images, videos };
}


// Configuration
const config = {
  slackBotToken: process.env.SLACK_BOT_TOKEN!,
  slackAppToken: process.env.SLACK_APP_TOKEN!,
  slackSigningSecret: process.env.SLACK_SIGNING_SECRET!,
  slackChannelId: process.env.SLACK_CHANNEL_ID!,
  linearApiKey: process.env.LINEAR_API_KEY!,
  linearTeamId: process.env.LINEAR_TEAM_ID!,
  linearProjectId: process.env.LINEAR_PROJECT_ID || undefined,
  nodeEnv: process.env.NODE_ENV ?? "development",
};

// Validate required environment variables
const requiredEnvVars = [
  "ANTHROPIC_API_KEY",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "SLACK_SIGNING_SECRET",
  "SLACK_CHANNEL_ID",
  "LINEAR_API_KEY",
  "LINEAR_TEAM_ID",
];

for (const envVar of requiredEnvVars) {
  if (!process.env[envVar]) {
    console.error(`Missing required environment variable: ${envVar}`);
    process.exit(1);
  }
}

const processedMessages = new Set<string>();

// Sequential queue so a thread reply is never handled before its parent message's triage finishes
type QueuedMessage = {
  type: "new" | "thread_reply" | "orphan_thread" | "deferred_followup" | "direct_command" | "message_edited" | "message_deleted";
  data: Record<string, unknown>;
};
const messageQueue: QueuedMessage[] = [];
let isProcessing = false;

async function processQueue(
  slackApp: App,
  processNewMessage: (data: Record<string, unknown>) => Promise<void>,
  processThreadReply: (data: Record<string, unknown>) => Promise<void>,
  processOrphanThread: (data: Record<string, unknown>) => Promise<void>,
  processDeferredFollowup: (data: Record<string, unknown>) => Promise<void>,
  processDirectCommand: (data: Record<string, unknown>) => Promise<void>,
  processEditedMessage: (data: Record<string, unknown>) => Promise<void>,
  processDeletedMessage: (data: Record<string, unknown>) => Promise<void>
): Promise<void> {
  if (isProcessing || messageQueue.length === 0) {
    return;
  }

  isProcessing = true;
  try {
    while (messageQueue.length > 0) {
      const item = messageQueue.shift()!;
      try {
        if (item.type === "new") {
          await processNewMessage(item.data);
        } else if (item.type === "thread_reply") {
          await processThreadReply(item.data);
        } else if (item.type === "orphan_thread") {
          await processOrphanThread(item.data);
        } else if (item.type === "deferred_followup") {
          await processDeferredFollowup(item.data);
        } else if (item.type === "direct_command") {
          await processDirectCommand(item.data);
        } else if (item.type === "message_edited") {
          await processEditedMessage(item.data);
        } else if (item.type === "message_deleted") {
          await processDeletedMessage(item.data);
        }
      } catch (error) {
        console.error(`Error processing queued ${item.type} message:`, error);
      }
    }
  } finally {
    isProcessing = false;
    if (messageQueue.length > 0) {
      setImmediate(() => processQueue(slackApp, processNewMessage, processThreadReply, processOrphanThread, processDeferredFollowup, processDirectCommand, processEditedMessage, processDeletedMessage));
    }
  }
}

// Map thread_ts → ticket info for handling follow-up replies
const threadTicketMap = new Map<string, {
  ticketId: string;
  ticketIdentifier: string;
  createdAt: number;
  isDuplicate: boolean;
  isDeferred: boolean;
  originalContext?: string;
  originalReporterId?: string;
}>();

function cleanupOldThreadMappings(): void {
  const now = Date.now();
  const maxAge = 24 * 60 * 60 * 1000;
  for (const [threadTs, info] of threadTicketMap.entries()) {
    if (now - info.createdAt > maxAge) {
      threadTicketMap.delete(threadTs);
    }
  }
}

// Map message_ts → ticket info for handling edits and deletes
const messageTicketMap = new Map<string, {
  ticketId: string;
  ticketIdentifier: string;
  ticketUrl?: string;
  createdAt: number;
  wasTriaged: boolean;
  action: TriageAction;
}>();

function cleanupOldMessageMappings(): void {
  const now = Date.now();
  const maxAge = 24 * 60 * 60 * 1000;
  for (const [msgTs, info] of messageTicketMap.entries()) {
    if (now - info.createdAt > maxAge) {
      messageTicketMap.delete(msgTs);
    }
  }
}

// Parse a Slack message URL to extract channel ID and thread timestamp
function parseSlackUrl(url: string): { channelId: string; messageTs: string; threadTs?: string } | null {
  try {
    const match = url.match(/\/archives\/([A-Z0-9]+)\/p(\d+)/i);
    if (!match) return null;

    const channelId = match[1];
    const rawTs = match[2];
    const messageTs = rawTs.length > 6
      ? `${rawTs.slice(0, -6)}.${rawTs.slice(-6)}`
      : rawTs;

    const urlObj = new URL(url);
    const threadTs = urlObj.searchParams.get("thread_ts") || undefined;

    return { channelId, messageTs, threadTs };
  } catch {
    return null;
  }
}

// Fetch thread messages from a channel (for forwarded message context)
async function fetchThreadContext(
  app: App,
  channelId: string,
  threadTs: string,
  limit = 30
): Promise<{ messages: string[]; success: boolean; error?: string }> {
  try {
    const result = await app.client.conversations.replies({
      channel: channelId,
      ts: threadTs,
      limit,
    });

    if (!result.messages || result.messages.length === 0) {
      return { messages: [], success: true };
    }

    const messages = result.messages.map((m) => {
      const isBot = !!(m as { bot_id?: string }).bot_id;
      const user = isBot ? "Bot" : (m as { user?: string }).user || "Unknown";
      return `[${user}]: ${m.text || "(no text)"}`;
    });

    return { messages, success: true };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : "Unknown error";
    console.log(`Could not fetch thread context from ${channelId}: ${errorMsg}`);
    return { messages: [], success: false, error: errorMsg };
  }
}

type ThreadMessage = { user?: string; text?: string; ts?: string; bot_id?: string; files?: unknown[] };

// One line per message, tagged with the author's Slack ID so the agent can credit whoever
// raised the issue rather than whoever asked it to file the ticket.
function formatThreadMessages(messages: ThreadMessage[] = []): string {
  return messages
    .map((m) => {
      const author = m.bot_id ? "Bot" : m.user ? `<@${m.user}>` : "Unknown";
      const fileCount = (m.files ?? []).length;
      return `[${author}]${fileCount > 0 ? ` [${fileCount} file(s), ts=${m.ts}]` : ""}: ${m.text || "(no text)"}`;
    })
    .join("\n");
}

// Extract Linear ticket info from thread messages (look for bot messages with ticket links)
function extractTicketFromThread(messages: Array<{ text?: string; bot_id?: string }>): {
  ticketId?: string;
  ticketIdentifier?: string;
  ticketUrl?: string;
} | null {
  // Build regex dynamically from config's Linear organization
  const linearOrgPattern = appConfig.linearOrganization.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const urlRegex = new RegExp(`https:\\/\\/linear\\.app\\/${linearOrgPattern}\\/issue\\/([A-Z]+-\\d+)(?:\\/[^\\s|>)]+)?`);

  for (const msg of messages) {
    if (!msg.text) continue;

    const urlMatch = msg.text.match(urlRegex);
    if (urlMatch) {
      const ticketIdentifier = urlMatch[1];
      const ticketUrl = urlMatch[0].replace(/[|>]+$/, '');
      return {
        ticketIdentifier,
        ticketUrl,
      };
    }
  }
  return null;
}

// Check if the bot itself reacted with robot_face (from history response data). Anyone can add
// the emoji, so only the bot's own reaction counts as the catch-up marker.
function hasBotRobotReaction(msg: { reactions?: Array<{ name?: string; users?: string[] }> }, botUserId: string): boolean {
  return (msg.reactions || []).some((r) => r.name === "robot_face" && (r.users || []).includes(botUserId));
}

// Check if a message should be processed (filters out bots, thread replies, system messages)
function isProcessableMessage(msg: {
  text?: string;
  bot_id?: string;
  subtype?: string;
  thread_ts?: string;
  ts?: string;
  files?: unknown[];
  attachments?: unknown[];
}): boolean {
  if (msg.bot_id || msg.subtype === "bot_message") return false;
  if (msg.thread_ts && msg.thread_ts !== msg.ts) return false;

  const hasContent = msg.text || (msg.files && msg.files.length > 0) || (msg.attachments && (msg.attachments as unknown[]).length > 0);
  if (!hasContent) return false;

  const skipSubtypes = ["channel_join", "channel_leave", "channel_topic", "channel_purpose"];
  if (msg.subtype && skipSubtypes.includes(msg.subtype)) return false;
  if (msg.subtype && msg.subtype !== "file_share") return false;

  return true;
}

// Global state for connection management
let slackApp: App | null = null;
let isShuttingDown = false;
let signalHandlersRegistered = false;

process.on("uncaughtException", (error) => {
  if (error.message?.includes("server explicit disconnect") ||
      error.message?.includes("too_many_websockets")) {
    console.error("[Recoverable] Slack websocket error - will retry in 30s:", error.message);
  } else {
    console.error("Uncaught exception:", error);
    process.exit(1);
  }
});

async function main(): Promise<void> {
  if (isShuttingDown) {
    console.log("Shutdown in progress, not starting new instance");
    return;
  }

  console.log(`Starting ${appConfig.productName} Triage Agent...`);

  slackApp = new App({
    token: config.slackBotToken,
    appToken: config.slackAppToken,
    signingSecret: config.slackSigningSecret,
    socketMode: true,
    logLevel: config.nodeEnv === "production" ? LogLevel.INFO : LogLevel.DEBUG,
  });

  const app = slackApp;

  app.error(async (error) => {
    console.error("[Slack Error]:", error);
  });

  const linearClient = new LinearClient({ apiKey: config.linearApiKey });

  const authResult = await app.client.auth.test();
  const botUserId = authResult.user_id;
  console.log(`Bot user ID: ${botUserId}`);

  type ThreadInfo = NonNullable<ReturnType<typeof threadTicketMap.get>>;

  /** Cached thread state, or rebuilt from the bot's own replies in Slack (e.g. after a restart). */
  async function getThreadInfo(channel: string, threadTs: string): Promise<ThreadInfo | null> {
    const cached = threadTicketMap.get(threadTs);
    if (cached) return cached;
    try {
      const resolved = await resolveThreadState(app.client, channel, threadTs, botUserId!, appConfig.deferMentions);
      if (!resolved) return null;
      const info: ThreadInfo = { ...resolved, createdAt: Date.now() };
      threadTicketMap.set(threadTs, info);
      console.log(`Recovered thread ${threadTs} from Slack: ${info.isDeferred ? "DEFERRED" : `TRACKED (${info.ticketIdentifier})`}`);
      return info;
    } catch (error) {
      console.error(`[Thread State] Could not read thread ${threadTs}:`, error);
      return null;
    }
  }

  /** True when the Slack user's email is on the internal domain. Fails closed if the lookup fails. */
  async function isInternalUser(userId: string): Promise<boolean> {
    const domain = appConfig.internalEmailDomain;
    if (!domain) return false;
    try {
      const info = await app.client.users.info({ user: userId });
      const user = info.user;
      if (!user || user.deleted || user.is_restricted || user.is_ultra_restricted) return false; // guests
      const email = user.profile?.email?.toLowerCase();
      return !!email && email.endsWith(`@${domain.toLowerCase()}`);
    } catch (error) {
      console.error(`[Auth] Could not look up user ${userId}:`, error);
      return false;
    }
  }

  /** Edit/delete lookup: falls back to the thread state when the message was triaged before a restart. */
  async function getMessageTicketInfo(channel: string, messageTs: string, threadTs: string | undefined) {
    const cached = messageTicketMap.get(messageTs);
    if (cached) return cached;
    // Only a thread root is a triaged report. Slack resolves a reply's ts to its whole thread,
    // so without this an edited reply would be treated as an edit to the original report.
    if (threadTs && threadTs !== messageTs) return undefined;
    const thread = await getThreadInfo(channel, messageTs);
    if (!thread) return undefined;
    return {
      ticketId: thread.ticketId,
      ticketIdentifier: thread.ticketIdentifier,
      createdAt: thread.createdAt,
      wasTriaged: !thread.isDeferred,
      action: (thread.isDeferred ? "deferred" : thread.isDuplicate ? "duplicate" : "created") as TriageAction,
    };
  }

  setDependencies({
    slack: app.client,
    linear: linearClient,
    linearTeamId: config.linearTeamId,
    linearProjectId: config.linearProjectId,
    slackBotToken: config.slackBotToken,
  });

  async function connectToLinearWithRetry(maxRetries = 5, initialDelayMs = 2000): Promise<void> {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const viewer = await linearClient.viewer;
        console.log(`Linear connected as: ${viewer.name}`);
        return;
      } catch (error) {
        const isNetworkError = error instanceof Error &&
          (error.message.includes("fetch failed") ||
           error.message.includes("ETIMEDOUT") ||
           error.message.includes("ECONNREFUSED") ||
           error.message.includes("ENOTFOUND"));

        if (isNetworkError && attempt < maxRetries) {
          const delay = initialDelayMs * Math.pow(2, attempt - 1);
          console.log(`Linear connection failed (attempt ${attempt}/${maxRetries}), retrying in ${delay / 1000}s...`);
          await new Promise((r) => setTimeout(r, delay));
        } else {
          console.error(`Failed to connect to Linear after ${attempt} attempts:`, error);
          process.exit(1);
        }
      }
    }
  }

  await connectToLinearWithRetry();

  // Ticket routing targets come from the Linear initiative; refresh so new projects are picked up.
  await refreshProjectCatalog();
  setInterval(() => void refreshProjectCatalog(), 30 * 60 * 1000).unref();

  // Catch-up limits: how far back to look, and how many missed messages to triage at most.
  const RECOVERY_LOOKBACK_DAYS = 14;
  const RECOVERY_MAX_MESSAGES = 10;

  // Recover missed messages from downtime. Stateless: the bot reacts with robot_face to every
  // message it picks up, so the newest message carrying the bot's own reaction marks where it left off.
  // Everything newer without the emoji is queued, limited by the lookback window and the cap.
  async function recoverMissedMessages(): Promise<void> {
    console.log("Checking for missed messages...");

    const lookbackStart = (Date.now() / 1000) - (RECOVERY_LOOKBACK_DAYS * 24 * 60 * 60);
    const missedMessages: Array<{
      text?: string;
      user?: string;
      ts?: string;
      channel?: string;
      files?: unknown[];
      attachments?: unknown[];
    }> = [];
    let cursor: string | undefined;
    let foundLastProcessed = false;

    // History comes newest first: collect until the first message the bot already reacted to.
    outer: do {
      const result = await app.client.conversations.history({
        channel: config.slackChannelId,
        oldest: lookbackStart.toString(),
        limit: 100,
        cursor,
      });

      for (const msg of result.messages || []) {
        if (hasBotRobotReaction(msg as { reactions?: Array<{ name?: string; users?: string[] }> }, botUserId!)) {
          foundLastProcessed = true;
          break outer;
        }
        if (!isProcessableMessage(msg as Parameters<typeof isProcessableMessage>[0])) continue;
        missedMessages.push(msg as typeof missedMessages[0]);
      }

      cursor = result.response_metadata?.next_cursor;
      if (cursor) await new Promise((r) => setTimeout(r, 200));
    } while (cursor);

    if (missedMessages.length === 0) {
      console.log("No missed messages to recover");
      return;
    }

    if (!foundLastProcessed) {
      console.log(`No robot_face marker in the last ${RECOVERY_LOOKBACK_DAYS} days - catching up on that window only`);
    }

    if (missedMessages.length > RECOVERY_MAX_MESSAGES) {
      const dropped = missedMessages.splice(RECOVERY_MAX_MESSAGES);
      console.log(`Skipping ${dropped.length} older missed message(s) beyond the cap of ${RECOVERY_MAX_MESSAGES}: ${dropped.map((m) => m.ts).join(", ")}`);
    }

    missedMessages.reverse();
    for (const msg of missedMessages) {
      // Slack can also deliver the same message live after reconnecting; mark it so that copy is skipped
      if (msg.ts) processedMessages.add(msg.ts);
      messageQueue.push({
        type: "new",
        data: {
          text: msg.text,
          user: msg.user,
          ts: msg.ts,
          channel: msg.channel || config.slackChannelId,
          files: msg.files,
          attachments: msg.attachments,
          recovered: true,
        },
      });
    }

    console.log(`Recovered ${missedMessages.length} missed messages - queued for processing`);
  }

  // Handler for processing new messages (called from queue)
  async function processNewMessage(data: Record<string, unknown>): Promise<void> {
    const msg = data as {
      text: string;
      user: string;
      ts: string;
      channel: string;
      files?: Array<{
        id: string;
        name: string;
        mimetype: string;
        url_private: string;
        permalink: string;
      }>;
      attachments?: Array<{
        text?: string;
        author_name?: string;
        author_id?: string;
        from_url?: string;
        footer?: string;
        ts?: string;
      }>;
      /** Set when picked up by recoverMissedMessages: people may have replied while the bot was down. */
      recovered?: boolean;
    };

    app.client.reactions.add({
      channel: msg.channel,
      timestamp: msg.ts,
      name: "robot_face",
    }).catch((e) => {
      if (!e.message?.includes("already_reacted")) {
        console.log("Could not add reaction:", e.message);
      }
    });

    const slackMessageUrl = `https://slack.com/archives/${msg.channel}/p${msg.ts.replace(".", "")}`;

    let forwardedMessage: {
      text: string;
      originalAuthorId?: string;
      originalAuthorName?: string;
      sourceUrl?: string;
      threadContext?: string[];
      threadContextError?: string;
    } | undefined;

    if (msg.attachments && msg.attachments.length > 0) {
      const firstAttachment = msg.attachments[0];
      if (firstAttachment.text) {
        forwardedMessage = {
          text: firstAttachment.text,
          originalAuthorId: firstAttachment.author_id,
          originalAuthorName: firstAttachment.author_name,
          sourceUrl: firstAttachment.from_url,
        };
        console.log(`Detected forwarded message from ${firstAttachment.author_name || firstAttachment.author_id || "unknown"}`);

        if (firstAttachment.from_url) {
          const parsed = parseSlackUrl(firstAttachment.from_url);
          if (parsed) {
            const threadTs = parsed.threadTs || parsed.messageTs;
            console.log(`Attempting to fetch thread context from channel ${parsed.channelId}, thread ${threadTs}`);

            const threadResult = await fetchThreadContext(app, parsed.channelId, threadTs);
            if (threadResult.success && threadResult.messages.length > 0) {
              forwardedMessage.threadContext = threadResult.messages;
              console.log(`Fetched ${threadResult.messages.length} messages from source thread`);
            } else if (!threadResult.success) {
              forwardedMessage.threadContextError = threadResult.error;
              console.log(`Could not fetch thread context: ${threadResult.error}`);
            }
          }
        }
      }
    }

    const { images, videos } = await prepareMedia(msg.files, msg.ts);

    console.log(`\n${"=".repeat(60)}`);
    console.log(`Processing message from ${msg.user}: ${msg.text ? msg.text.substring(0, 100) : "(no text - forwarded message)"}`);
    console.log(`Link: ${slackMessageUrl}`);
    if (forwardedMessage) {
      console.log(`Forwarded message from: ${forwardedMessage.originalAuthorName || forwardedMessage.originalAuthorId || "unknown"}`);
      console.log(`Forwarded content: ${forwardedMessage.text.substring(0, 100)}`);
      if (forwardedMessage.threadContext) {
        console.log(`Thread context: ${forwardedMessage.threadContext.length} messages from source thread`);
      } else if (forwardedMessage.threadContextError) {
        console.log(`Thread context unavailable: ${forwardedMessage.threadContextError}`);
      }
    }
    if (images.length > 0) {
      console.log(`Images uploaded to Linear CDN (with vision): ${images.length}`);
    }
    console.log("=".repeat(60));

    // A message caught up after downtime may already have answers in its thread. Read them at
    // processing time (not recovery time) so replies posted while the queue drained count too.
    let existingReplies: string | undefined;
    if (msg.recovered) {
      try {
        const threadResult = await app.client.conversations.replies({ channel: msg.channel, ts: msg.ts, limit: 50 });
        const replies = (threadResult.messages || []).filter((m) => m.ts !== msg.ts);
        if (replies.length > 0) {
          existingReplies = formatThreadMessages(replies as ThreadMessage[]);
          console.log(`Recovered message already has ${replies.length} thread repl(ies) - passing them to triage`);
        }
      } catch (error) {
        console.error(`[Recovery] Could not read replies for ${msg.ts}:`, error);
      }
    }

    const result = await triageMessage({
      messageText: msg.text,
      userId: msg.user,
      channel: msg.channel,
      threadTs: msg.ts,
      slackMessageUrl,
      images,
      videos,
      forwardedMessage,
      existingReplies,
    });

    console.log(`\nTriage result: ${result.action}`);
    if (result.ticketIdentifier) {
      console.log(`Ticket: ${result.ticketIdentifier} - ${result.ticketUrl}`);
    }
    console.log(`Message: ${result.message.substring(0, 200)}`);

    if ((result.action === "created" || result.action === "duplicate") && (result.ticketId || result.ticketIdentifier)) {
      threadTicketMap.set(msg.ts, {
        ticketId: result.ticketId || result.ticketIdentifier!,
        ticketIdentifier: result.ticketIdentifier || result.ticketId!,
        createdAt: Date.now(),
        isDuplicate: result.action === "duplicate",
        isDeferred: false,
        originalReporterId: msg.user,
      });
      console.log(`Tracking thread ${msg.ts} for ticket ${result.ticketIdentifier || result.ticketId} (${result.action}, isDuplicate: ${result.action === "duplicate"}, reporter: ${msg.user})`);
      cleanupOldThreadMappings();
    } else if (result.action === "deferred") {
      threadTicketMap.set(msg.ts, {
        ticketId: "",
        ticketIdentifier: "",
        createdAt: Date.now(),
        isDuplicate: false,
        isDeferred: true,
        originalContext: msg.text,
        originalReporterId: msg.user,
      });
      console.log(`Tracking DEFERRED thread ${msg.ts} for later follow-up`);
      cleanupOldThreadMappings();
    }

    messageTicketMap.set(msg.ts, {
      ticketId: result.ticketId || "",
      ticketIdentifier: result.ticketIdentifier || "",
      ticketUrl: result.ticketUrl,
      createdAt: Date.now(),
      wasTriaged: result.action === "created" || result.action === "duplicate",
      action: result.action,
    });
    cleanupOldMessageMappings();
  }

  // Handler for processing thread replies (called from queue)
  async function processThreadReplyHandler(data: Record<string, unknown>): Promise<void> {
    const { replyText, userId, channel, threadTs, messageTs, ticketId, ticketIdentifier, isDuplicate, isSameReporter, files } = data as {
      replyText: string;
      userId: string;
      channel: string;
      threadTs: string;
      messageTs: string;
      ticketId: string;
      ticketIdentifier: string;
      isDuplicate: boolean;
      isSameReporter: boolean;
      files?: Array<{
        id: string;
        name: string;
        mimetype: string;
        url_private: string;
        permalink: string;
      }>;
    };

    console.log(`\n${"=".repeat(60)}`);
    console.log(`Processing thread reply (cached ticket: ${ticketIdentifier}, isDuplicate: ${isDuplicate}, sameReporter: ${isSameReporter})`);
    console.log(`From: ${userId}`);
    console.log(`Reply: ${replyText?.substring(0, 100) || "(no text)"}`);
    console.log("=".repeat(60));

    const media = await prepareMedia(files, messageTs);

    const threadResult = await app.client.conversations.replies({
      channel,
      ts: threadTs,
      limit: 20,
    });

    const extractedTicket = extractTicketFromThread(
      (threadResult.messages || []) as Array<{ text?: string; bot_id?: string }>
    );

    const effectiveTicketId = extractedTicket?.ticketIdentifier || ticketId;
    const effectiveTicketIdentifier = extractedTicket?.ticketIdentifier || ticketIdentifier;

    if (extractedTicket && extractedTicket.ticketIdentifier !== ticketIdentifier) {
      console.log(`[Thread] Found ticket in thread (${extractedTicket.ticketIdentifier}) differs from cached (${ticketIdentifier}) - using thread ticket`);
    }
    console.log(`[Thread] Using ticket: ${effectiveTicketIdentifier}`);

    const threadContext = (threadResult.messages || [])
      .map((m) => {
        const isBot = !!(m as { bot_id?: string }).bot_id;
        const fileCount = (m.files ?? []).length;
        return `[${isBot ? "Bot" : "User"}]${fileCount > 0 ? ` [${fileCount} file(s), ts=${m.ts}]` : ""}: ${m.text || "(no text)"}`;
      })
      .join("\n");

    await handleThreadReply({
      replyText: replyText || "",
      userId,
      channel,
      threadTs,
      messageTs,
      ticketId: effectiveTicketId,
      ticketIdentifier: effectiveTicketIdentifier,
      threadContext,
      isDuplicate,
      isSameReporter,
      ...media,
    });
  }

  // Handler for orphan thread replies (no tracked ticket - let agent decide)
  async function processOrphanThreadHandler(data: Record<string, unknown>): Promise<void> {
    const { replyText, userId, channel, threadTs, messageTs, files } = data as {
      replyText: string;
      userId: string;
      channel: string;
      threadTs: string;
      messageTs: string;
      files?: Array<{
        id: string;
        name: string;
        mimetype: string;
        url_private: string;
        permalink: string;
      }>;
    };

    console.log(`\n${"=".repeat(60)}`);
    console.log(`Processing orphan thread reply (no tracked ticket)`);
    console.log(`From: ${userId}`);
    console.log(`Reply: ${replyText?.substring(0, 100) || "(no text)"}`);
    console.log("=".repeat(60));

    const media = await prepareMedia(files, messageTs);

    const threadResult = await app.client.conversations.replies({
      channel,
      ts: threadTs,
      limit: 20,
    });

    const threadContext = formatThreadMessages(threadResult.messages);

    const slackMessageUrl = `https://slack.com/archives/${channel}/p${messageTs.replace(".", "")}?thread_ts=${threadTs}&cid=${channel}`;

    const result = await triageOrphanThreadReply({
      replyText: replyText || "",
      userId,
      channel,
      threadTs,
      messageTs,
      slackMessageUrl,
      threadContext,
      originalReporterId: threadResult.messages?.[0]?.user,
      ...media,
    });

    console.log(`\nOrphan thread triage result: ${result.action}`);
    if (result.ticketIdentifier) {
      console.log(`Ticket: ${result.ticketIdentifier}`);
    }

    if ((result.action === "created" || result.action === "updated") && result.ticketId) {
      threadTicketMap.set(threadTs, {
        ticketId: result.ticketId,
        ticketIdentifier: result.ticketIdentifier || result.ticketId,
        createdAt: Date.now(),
        isDuplicate: result.action === "updated",
        isDeferred: false,
        originalReporterId: userId,
      });
      console.log(`Now tracking thread ${threadTs} for ticket ${result.ticketIdentifier}`);
    }
  }

  // Handler for deferred thread follow-ups
  async function processDeferredFollowupHandler(data: Record<string, unknown>): Promise<void> {
    const { replyText, userId, channel, threadTs, messageTs, files, originalContext } = data as {
      replyText: string;
      userId: string;
      channel: string;
      threadTs: string;
      messageTs: string;
      files?: Array<{
        id: string;
        name: string;
        mimetype: string;
        url_private: string;
        permalink: string;
      }>;
      originalContext?: string;
    };

    console.log(`\n${"=".repeat(60)}`);
    console.log(`Processing deferred thread follow-up`);
    console.log(`From: ${userId}`);
    console.log(`Reply: ${replyText?.substring(0, 100) || "(no text)"}`);
    console.log("=".repeat(60));

    const media = await prepareMedia(files, messageTs);

    const threadResult = await app.client.conversations.replies({
      channel,
      ts: threadTs,
      limit: 30,
    });

    const threadContext = formatThreadMessages(threadResult.messages);

    const result = await handleDeferredFollowup({
      replyText: replyText || "",
      userId,
      channel,
      threadTs,
      messageTs,
      threadContext,
      originalReporterId: threadResult.messages?.[0]?.user,
      originalContext,
      ...media,
    });

    console.log(`\nDeferred follow-up result: ${result.action}`);

    if (result.action === "created" && result.ticketId) {
      const existing = threadTicketMap.get(threadTs);
      if (existing) {
        threadTicketMap.set(threadTs, {
          ...existing,
          ticketId: result.ticketId,
          ticketIdentifier: result.ticketIdentifier || result.ticketId,
          isDeferred: false,
        });
        console.log(`Thread ${threadTs} upgraded from DEFERRED to TRACKED (ticket: ${result.ticketIdentifier})`);
      }
    }
  }

  // Handler for direct commands (@mention)
  async function processDirectCommandHandler(data: Record<string, unknown>): Promise<void> {
    const { commandText, userId, channel, threadTs, messageTs, ticketContext, files } = data as {
      commandText: string;
      userId: string;
      channel: string;
      threadTs: string;
      messageTs: string;
      ticketContext: string | null;
      files?: Array<{
        id: string;
        name: string;
        mimetype: string;
        url_private: string;
        permalink: string;
      }>;
    };

    console.log(`\n${"=".repeat(60)}`);
    console.log(`Processing direct command (@mention)`);
    console.log(`From: ${userId}`);
    console.log(`Command: ${commandText?.substring(0, 100) || "(no text)"}`);
    console.log(`Ticket context: ${ticketContext || "none"}`);
    console.log("=".repeat(60));

    const media = await prepareMedia(files, messageTs);

    let threadContext = "";
    let originalReporterId: string | undefined;
    if (threadTs && threadTs !== messageTs) {
      const threadResult = await app.client.conversations.replies({
        channel,
        ts: threadTs,
        limit: 30,
      });
      threadContext = formatThreadMessages(threadResult.messages);
      originalReporterId = threadResult.messages?.[0]?.user;
    }

    const result = await handleDirectCommand({
      commandText: commandText || "",
      userId,
      channel,
      threadTs,
      messageTs,
      ticketContext,
      threadContext,
      originalReporterId,
      ...media,
    });

    // A ticket created by command must be tracked right away, or later untagged replies in the
    // thread are routed as deferred/orphan replies instead of follow-ups on this ticket.
    if (result.ticketId && threadTs) {
      const existing = threadTicketMap.get(threadTs);
      threadTicketMap.set(threadTs, {
        ...existing,
        ticketId: result.ticketId,
        ticketIdentifier: result.ticketIdentifier || result.ticketId,
        createdAt: existing?.createdAt ?? Date.now(),
        isDuplicate: false,
        isDeferred: false,
      });
      console.log(`Thread ${threadTs} now TRACKED to ${result.ticketIdentifier} (created by command)`);
    }

    console.log(`\nDirect command result: ${result.action}`);
    if (result.message) {
      console.log(`Response: ${result.message.substring(0, 200)}`);
    }
  }

  // Handler for processing edited messages (called from queue)
  async function processEditedMessageHandler(data: Record<string, unknown>): Promise<void> {
    const { messageTs, newText, previousText, userId, channel, threadTs } = data as {
      messageTs: string;
      newText: string;
      previousText: string;
      userId: string;
      channel: string;
      threadTs?: string;
    };

    console.log(`\n${"=".repeat(60)}`);
    console.log(`[Edit Handler] Processing edit for message ${messageTs}`);
    console.log(`From: ${userId}`);
    console.log(`Previous: ${previousText.substring(0, 100)}`);
    console.log(`New: ${newText.substring(0, 100)}`);
    console.log("=".repeat(60));

    const ticketInfo = await getMessageTicketInfo(channel, messageTs, threadTs);

    if (!ticketInfo) {
      console.log(`[Edit] Message not tracked (expired or never triaged) - skipping`);
      return;
    }

    if (!ticketInfo.wasTriaged) {
      console.log(`[Edit] Message was skipped/deferred originally - not re-triaging`);
      return;
    }

    const normalizedOld = previousText.trim().replace(/\s+/g, " ");
    const normalizedNew = newText.trim().replace(/\s+/g, " ");
    if (normalizedOld === normalizedNew) {
      console.log(`[Edit] No meaningful text change (whitespace only) - skipping`);
      return;
    }

    console.log(`[Edit] Message tracked: ticketId=${ticketInfo.ticketId}, action=${ticketInfo.action}`);

    await handleMessageEdit({
      ticketId: ticketInfo.ticketId,
      ticketIdentifier: ticketInfo.ticketIdentifier,
      originalText: previousText,
      editedText: newText,
      userId,
      action: ticketInfo.action,
    });
  }

  // Handler for processing deleted messages (called from queue)
  async function processDeletedMessageHandler(data: Record<string, unknown>): Promise<void> {
    const { messageTs, channel, threadTs } = data as {
      messageTs: string;
      channel: string;
      threadTs?: string;
    };

    console.log(`\n${"=".repeat(60)}`);
    console.log(`[Delete Handler] Processing deletion for message ${messageTs}`);
    console.log("=".repeat(60));

    const ticketInfo = await getMessageTicketInfo(channel, messageTs, threadTs);

    if (!ticketInfo) {
      console.log(`[Delete] Message not tracked (expired or never triaged) - skipping`);
      return;
    }

    if (!ticketInfo.wasTriaged) {
      console.log(`[Delete] Message was skipped/deferred originally - no ticket to update`);
      return;
    }

    console.log(`[Delete] Message was linked to ticket ${ticketInfo.ticketIdentifier}`);

    await handleMessageDelete({
      ticketId: ticketInfo.ticketId,
      ticketIdentifier: ticketInfo.ticketIdentifier,
      messageTs,
      action: ticketInfo.action,
    });

    messageTicketMap.delete(messageTs);
    if (threadTs) {
      threadTicketMap.delete(threadTs);
    }
    console.log(`[Delete] Cleaned up tracking for message ${messageTs}`);
  }

  // Listen for messages - queue them for sequential processing
  app.message(async ({ message }) => {
    try {
      const msg = message as {
        text?: string;
        user?: string;
        ts?: string;
        channel?: string;
        thread_ts?: string;
        bot_id?: string;
        subtype?: string;
        files?: Array<{
          id: string;
          name: string;
          mimetype: string;
          url_private: string;
          permalink: string;
        }>;
        attachments?: Array<{
          text?: string;
          author_name?: string;
          author_id?: string;
          from_url?: string;
          footer?: string;
          ts?: string;
        }>;
      };

      const hasContent = msg.text || (msg.attachments && msg.attachments.length > 0) || (msg.files && msg.files.length > 0);
      if (!hasContent || !msg.user || !msg.ts || !msg.channel) return;
      if (msg.bot_id) return;
      if (msg.subtype && msg.subtype !== "file_share") return;

      const isBotMentioned = msg.text?.includes(`<@${botUserId}>`);
      // The monitored channel gets full triage. In any other channel the bot was added to,
      // it acts only when @mentioned, and only for internal users: other channels can include
      // people outside the company (e.g. Slack Connect), and commands can change tickets.
      if (msg.channel !== config.slackChannelId) {
        if (!isBotMentioned) return;
        if (!(await isInternalUser(msg.user))) {
          console.log(`Ignoring @mention from non-internal user ${msg.user} in ${msg.channel}`);
          return;
        }
      }

      if (isBotMentioned) {
        const ticketInfo = msg.thread_ts ? await getThreadInfo(msg.channel, msg.thread_ts) : null;

        console.log(`Bot @mentioned - queuing direct command (queue size: ${messageQueue.length + 1})`);
        messageQueue.push({
          type: "direct_command",
          data: {
            commandText: msg.text,
            userId: msg.user,
            channel: msg.channel,
            threadTs: msg.thread_ts || msg.ts,
            messageTs: msg.ts,
            ticketContext: ticketInfo?.ticketIdentifier || null,
            files: msg.files,
          },
        });
        processQueue(app, processNewMessage, processThreadReplyHandler, processOrphanThreadHandler, processDeferredFollowupHandler, processDirectCommandHandler, processEditedMessageHandler, processDeletedMessageHandler);
        return;
      }

      if (msg.thread_ts && msg.thread_ts !== msg.ts) {
        const ticketInfo = await getThreadInfo(msg.channel, msg.thread_ts);

        if (ticketInfo) {
          if (ticketInfo.isDeferred) {
            console.log(`Queuing deferred thread reply for smart handling (queue size: ${messageQueue.length + 1})`);
            messageQueue.push({
              type: "deferred_followup",
              data: {
                replyText: msg.text,
                userId: msg.user,
                channel: msg.channel,
                threadTs: msg.thread_ts,
                messageTs: msg.ts,
                files: msg.files,
                originalContext: ticketInfo.originalContext,
              },
            });
          } else {
            const isSameReporter = ticketInfo.originalReporterId === msg.user;
            console.log(`Queuing thread reply for ticket ${ticketInfo.ticketIdentifier} (isDuplicate: ${ticketInfo.isDuplicate}, sameReporter: ${isSameReporter}, queue size: ${messageQueue.length + 1})`);
            messageQueue.push({
              type: "thread_reply",
              data: {
                replyText: msg.text,
                userId: msg.user,
                channel: msg.channel,
                threadTs: msg.thread_ts,
                messageTs: msg.ts,
                ticketId: ticketInfo.ticketId,
                ticketIdentifier: ticketInfo.ticketIdentifier,
                isDuplicate: ticketInfo.isDuplicate,
                isSameReporter,
                files: msg.files,
              },
            });
          }
        } else {
          console.log(`Queuing orphan thread reply for triage (queue size: ${messageQueue.length + 1})`);
          messageQueue.push({
            type: "orphan_thread",
            data: {
              replyText: msg.text,
              userId: msg.user,
              channel: msg.channel,
              threadTs: msg.thread_ts,
              messageTs: msg.ts,
              files: msg.files,
            },
          });
        }
        processQueue(app, processNewMessage, processThreadReplyHandler, processOrphanThreadHandler, processDeferredFollowupHandler, processDirectCommandHandler, processEditedMessageHandler, processDeletedMessageHandler);
        return;
      }

      if (processedMessages.has(msg.ts)) {
        console.log("Skipping already processed message");
        return;
      }

      processedMessages.add(msg.ts);
      if (processedMessages.size > 1000) {
        const entries = Array.from(processedMessages);
        entries.slice(0, 500).forEach((ts) => processedMessages.delete(ts));
      }

      messageQueue.push({
        type: "new",
        data: {
          text: msg.text,
          user: msg.user,
          ts: msg.ts,
          channel: msg.channel,
          files: msg.files,
          attachments: msg.attachments,
        },
      });
      processQueue(app, processNewMessage, processThreadReplyHandler, processOrphanThreadHandler, processDeferredFollowupHandler, processDirectCommandHandler, processEditedMessageHandler, processDeletedMessageHandler);

    } catch (error) {
      console.error("Error queuing message:", error);
    }
  });

  // Listen for message edits
  app.event("message", async ({ event }) => {
    try {
      const msg = event as {
        subtype?: string;
        channel?: string;
        message?: {
          ts?: string;
          text?: string;
          user?: string;
          bot_id?: string;
          thread_ts?: string;
        };
        previous_message?: {
          ts?: string;
          text?: string;
          thread_ts?: string;
        };
      };

      if (msg.subtype !== "message_changed") return;
      if (!msg.message || !msg.previous_message) return;
      if (!msg.message.user || !msg.message.ts) return;
      if (!msg.channel || msg.channel !== config.slackChannelId) return;
      if (msg.message.bot_id) return;

      console.log(`[Edit Event] Detected edit for message ${msg.message.ts}`);
      messageQueue.push({
        type: "message_edited",
        data: {
          messageTs: msg.message.ts,
          newText: msg.message.text || "",
          previousText: msg.previous_message.text || "",
          userId: msg.message.user,
          channel: msg.channel,
          threadTs: msg.message.thread_ts,
        },
      });
      processQueue(app, processNewMessage, processThreadReplyHandler, processOrphanThreadHandler, processDeferredFollowupHandler, processDirectCommandHandler, processEditedMessageHandler, processDeletedMessageHandler);
    } catch (error) {
      console.error("Error queuing message edit:", error);
    }
  });

  // Listen for message deletes
  app.event("message", async ({ event }) => {
    try {
      const msg = event as {
        subtype?: string;
        channel?: string;
        deleted_ts?: string;
        previous_message?: {
          ts?: string;
          thread_ts?: string;
        };
      };

      if (msg.subtype !== "message_deleted") return;
      if (!msg.deleted_ts || !msg.channel) return;
      if (msg.channel !== config.slackChannelId) return;

      console.log(`[Delete Event] Detected deletion of message ${msg.deleted_ts}`);
      messageQueue.push({
        type: "message_deleted",
        data: {
          messageTs: msg.deleted_ts,
          channel: msg.channel,
          threadTs: msg.previous_message?.thread_ts,
        },
      });
      processQueue(app, processNewMessage, processThreadReplyHandler, processOrphanThreadHandler, processDeferredFollowupHandler, processDirectCommandHandler, processEditedMessageHandler, processDeletedMessageHandler);
    } catch (error) {
      console.error("Error queuing message delete:", error);
    }
  });

  await recoverMissedMessages();

  if (messageQueue.length > 0) {
    console.log(`Processing ${messageQueue.length} recovered messages...`);
    await processQueue(app, processNewMessage, processThreadReplyHandler, processOrphanThreadHandler, processDeferredFollowupHandler, processDirectCommandHandler, processEditedMessageHandler, processDeletedMessageHandler);
  }

  await app.start();
  console.log(`\n${appConfig.productName} Triage Agent is running!`);
  console.log(`Listening for messages in channel: ${config.slackChannelId} (and @mentions in other channels the bot is in)`);

  if (!signalHandlersRegistered) {
    signalHandlersRegistered = true;
    const shutdown = async (signal: string): Promise<void> => {
      if (isShuttingDown) return;
      isShuttingDown = true;
      console.log(`\nReceived ${signal}, shutting down...`);
      if (slackApp) {
        await slackApp.stop();
      }
      process.exit(0);
    };

    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  }
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
