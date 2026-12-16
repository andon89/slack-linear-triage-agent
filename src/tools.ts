/**
 * tools.ts — Slack and Linear tools the agent can call, built per agent run.
 *
 * Every run gets a fresh set of tools bound to a RunRecorder. Tools write what
 * they actually did (ticket created, comment added, thread deferred) into the
 * recorder, so the caller learns the outcome from the tool calls themselves
 * rather than by parsing the model's prose.
 */

import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { BetaRunnableTool } from "@anthropic-ai/sdk/lib/tools/BetaRunnableTool";
import { z } from "zod";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { LinearClient } from "@linear/sdk";
import type { App } from "@slack/bolt";
import config from "./config.js";
import { threadStateMetadata, type ThreadStatePayload } from "./threadState.js";

export interface Dependencies {
  slack: App["client"];
  linear: LinearClient;
  linearTeamId: string;
  /** Optional default project for new tickets when the agent doesn't pick one from the catalog. */
  linearProjectId?: string;
  slackBotToken: string;
}

/** A project tickets can be filed into, loaded from config.linearInitiativeId. */
export interface ProjectInfo {
  id: string;
  name: string;
  url: string;
  /** Linear project state: backlog, planned, started, paused, completed, canceled. */
  state: string;
  description: string;
  teamIds: string[];
}

let projectCatalog: ProjectInfo[] = [];

export function getProjectCatalog(): ProjectInfo[] {
  return projectCatalog;
}

/** Test hook: lets the smoke test supply a catalog without a Linear connection. */
export function setProjectCatalog(projects: ProjectInfo[]): void {
  projectCatalog = projects;
}

/**
 * Load the open projects under config.linearInitiativeId. Called at startup and on a timer, so
 * projects added to (or closed in) the initiative show up without a code change or restart.
 * On failure the previous catalog is kept.
 */
export async function refreshProjectCatalog(): Promise<void> {
  if (!config.linearInitiativeId) return;
  const { linear } = requireDeps();
  try {
    const initiative = await linear.initiative(config.linearInitiativeId);
    const projects = (await initiative.projects({ first: 50 })).nodes;
    const open = projects.filter((p) => !["completed", "canceled"].includes(p.state));
    projectCatalog = await Promise.all(
      open.map(async (p) => ({
        id: p.id,
        name: p.name,
        url: p.url,
        state: p.state,
        description: p.description.replace(/\s+/g, " ").trim().slice(0, 400),
        teamIds: (await p.teams()).nodes.map((t) => t.id),
      })),
    );
    console.log(`[Projects] Loaded ${projectCatalog.length} project(s): ${projectCatalog.map((p) => p.name).join(", ")}`);
  } catch (error) {
    console.error("[Projects] Could not load the project catalog, keeping the previous one:", error);
  }
}

function findProject(name: string): ProjectInfo {
  const needle = name.trim().toLowerCase();
  const match = projectCatalog.find((p) => p.name.toLowerCase() === needle);
  if (!match) {
    throw new Error(`Project "${name}" not found. Available: ${projectCatalog.map((p) => p.name).join(", ")}`);
  }
  return match;
}

/** Project list for tool descriptions, so the model can route without an extra lookup call. */
function describeCatalog(): string {
  return projectCatalog.map((p) => `- "${p.name}" (${p.state}): ${p.description}`).join("\n");
}

export interface TicketRef {
  id: string;
  identifier: string;
  url: string;
}

/** What the agent actually did during one run. */
export class RunRecorder {
  created: TicketRef[] = [];
  commentedOn: TicketRef[] = [];
  updated: TicketRef[] = [];
  deferred = false;
  repliedInSlack = false;

  /** The ticket this run most directly acted on, preferring a newly created one. */
  primaryTicket(): TicketRef | undefined {
    return this.created[0] ?? this.commentedOn[0] ?? this.updated[0];
  }
}

let deps: Dependencies | null = null;

export function setDependencies(d: Dependencies): void {
  deps = d;
}

function requireDeps(): Dependencies {
  if (!deps) throw new Error("Dependencies not initialized - call setDependencies() first");
  return deps;
}

async function toTicketRef(issueId: string): Promise<TicketRef> {
  const issue = await requireDeps().linear.issue(issueId);
  return { id: issue.id, identifier: issue.identifier, url: issue.url };
}

/** Find a workflow state on the issue's team: exact name match first, then the first state of `fallbackType`. */
async function findTeamState(issueId: string, name: string, fallbackType?: string) {
  const { linear } = requireDeps();
  const issue = await linear.issue(issueId);
  const team = await issue.team;
  if (!team) throw new Error("Could not find team for issue");
  const states = (await team.states()).nodes;
  const target =
    states.find((s) => s.name.toLowerCase() === name.toLowerCase()) ??
    (fallbackType ? states.find((s) => s.type === fallbackType) : undefined);
  return { issue, states, target };
}

const execFileAsync = promisify(execFile);
const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 60_000;

/**
 * Thread-reading tools take channel from the model, so a crafted message could point them at
 * another channel the bot is in. Only the monitored channel is allowed, plus the channel the
 * current run was triggered from (an @mention in another channel).
 */
function assertAllowedChannel(channel: string, sourceChannel?: string): void {
  if (channel === process.env.SLACK_CHANNEL_ID || (sourceChannel && channel === sourceChannel)) return;
  throw new Error("Can only read files from the monitored channel or the channel the request came from");
}

/**
 * Pick the ffmpeg demuxer from the file's magic bytes instead of letting ffmpeg auto-detect.
 * Auto-detection would accept an uploaded HLS playlist or concat list that reads local files or URLs.
 */
function videoDemuxer(buf: Buffer): "mov" | "matroska" {
  if (buf.length >= 12 && buf.toString("latin1", 4, 8) === "ftyp") return "mov"; // mp4, mov, m4v
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x1a45dfa3) return "matroska"; // webm, mkv
  throw new Error("Unsupported video format (only MP4/MOV/WebM/MKV are supported)");
}

const priority = z.number().int().min(1).max(4).describe("1=Urgent, 2=High, 3=Normal, 4=Low");
const ticketKind = z
  .enum(["bug", "feature_request", "improvement"])
  .describe("bug = something broken; feature_request = a new capability; improvement = polish or UX change to something that works");
type TicketKind = z.infer<typeof ticketKind>;
const issueIdArg = z.string().describe("Linear issue UUID or identifier (e.g. ENG-123)");

/** All tools, keyed by name. Each agent flow picks the subset it needs. */
export function createTools(recorder: RunRecorder, sourceChannel?: string) {
  const { issueTemplate } = config;

  const slack_get_user_info = betaZodTool({
    name: "slack_get_user_info",
    description: "Get a Slack user's real name and email from their user ID.",
    inputSchema: z.object({ userId: z.string().describe("Slack user ID, e.g. U0123ABCD") }),
    run: async ({ userId }) => {
      const result = await requireDeps().slack.users.info({ user: userId });
      if (!result.user) throw new Error("User not found");
      return JSON.stringify({
        id: result.user.id,
        name: result.user.name,
        realName: result.user.real_name,
        email: result.user.profile?.email,
      });
    },
  });

  const linear_search_issues = betaZodTool({
    name: "linear_search_issues",
    description:
      "Search existing Linear issues for potential duplicates. Issues matching ANY keyword (title or description) are returned, so pass the literal terms plus synonyms in one call.",
    inputSchema: z.object({
      keywords: z.array(z.string()).min(1).describe("Search keywords, OR-ed together"),
    }),
    run: async ({ keywords }) => {
      const { linear, linearTeamId, linearProjectId } = requireDeps();
      const projectIds = [
        ...new Set([
          ...projectCatalog.map((p) => p.id),
          ...(linearProjectId ? [linearProjectId] : []),
          ...config.extraSearchProjectIds,
        ]),
      ];
      const issues = await linear.issues({
        filter: {
          ...(projectIds.length > 0
            ? { project: { id: { in: projectIds } } }
            : { team: { id: { eq: linearTeamId } } }),
          or: keywords.flatMap((keyword) => [
            { title: { containsIgnoreCase: keyword } },
            { description: { containsIgnoreCase: keyword } },
          ]),
        },
        first: 15,
      });
      const results = await Promise.all(
        issues.nodes.map(async (issue) => ({
          id: issue.id,
          identifier: issue.identifier,
          title: issue.title,
          url: issue.url,
          state: (await issue.state)?.name,
          project: (await issue.project)?.name,
        })),
      );
      return JSON.stringify({ issues: results, searchedKeywords: keywords });
    },
  });

  const kindLabelIds: Record<TicketKind, string[]> = {
    bug: issueTemplate.labelIds,
    feature_request: issueTemplate.featureRequestLabelIds,
    improvement: issueTemplate.improvementLabelIds,
  };
  const projectNames = projectCatalog.map((p) => p.name);

  const linear_create_issue = betaZodTool({
    name: "linear_create_issue",
    description: [
      "Create a new Linear issue.",
      issueTemplate.titlePrefix && `Bugs get the "${issueTemplate.titlePrefix}" title prefix automatically.`,
      projectNames.length > 0 && `File it in the project that owns the work:\n${describeCatalog()}`,
    ].filter(Boolean).join(" "),
    inputSchema: z.object({
      title: z.string().describe(
        issueTemplate.titlePrefix
          ? `Issue title without the "${issueTemplate.titlePrefix}" prefix, max 80 chars`
          : "Issue title, max 80 chars",
      ),
      description: z.string().describe("Issue description in Markdown"),
      kind: ticketKind,
      priority,
      reporterInfo: z.string().describe('Who raised the issue (usually whoever started the Slack thread), not whoever asked you to file it, e.g. "Jane Doe (jane@example.com)"'),
      ...(projectNames.length > 0 && {
        project: z.enum(projectNames as [string, ...string[]]).describe("Project to file the ticket in"),
      }),
    }),
    run: async ({ title, description, kind, priority, reporterInfo, ...rest }) => {
      const { linear, linearTeamId, linearProjectId } = requireDeps();
      const projectName = (rest as { project?: string }).project;
      const project = projectName ? findProject(projectName) : undefined;
      const projectId = project?.id ?? linearProjectId;
      const labelIds = kindLabelIds[kind];
      const payload = await linear.createIssue({
        teamId: linearTeamId,
        ...(projectId && { projectId }),
        title: `${kind === "bug" ? issueTemplate.titlePrefix : ""}${title}`,
        description: `${description}\n\n---\n**Reported via Slack by:** ${reporterInfo}`,
        priority,
        ...(labelIds.length > 0 && { labelIds }),
        ...(issueTemplate.stateId && { stateId: issueTemplate.stateId }),
      });
      const issue = await payload.issue;
      if (!issue) throw new Error("Issue creation failed");
      const ref = { id: issue.id, identifier: issue.identifier, url: issue.url };
      recorder.created.push(ref);
      return JSON.stringify({ ...ref, project: project ? { name: project.name, url: project.url } : undefined });
    },
  });

  const linear_set_project = betaZodTool({
    name: "linear_set_project",
    description: `Move a Linear issue into a different project. If the issue's team isn't on that project, the issue is moved to the default team too (its identifier changes; use the one returned).${
      projectNames.length > 0 ? `\nProjects:\n${describeCatalog()}` : ""
    }`,
    inputSchema: z.object({
      issueId: issueIdArg,
      projectName: z.string().describe("Exact project name from the list"),
    }),
    run: async ({ issueId, projectName }) => {
      const { linear, linearTeamId } = requireDeps();
      const project = findProject(projectName);
      const issue = await linear.issue(issueId);
      const team = await issue.team;
      const moveTeam = !!team && !project.teamIds.includes(team.id);
      if (moveTeam && !project.teamIds.includes(linearTeamId)) {
        throw new Error(`Project "${project.name}" doesn't include the issue's team or the default team`);
      }
      const update: Parameters<LinearClient["updateIssue"]>[1] = { projectId: project.id };
      if (moveTeam) {
        // Keep the workflow position: same state name on the new team, else the same state type.
        const state = await issue.state;
        const newTeam = await linear.team(linearTeamId);
        const states = (await newTeam.states()).nodes;
        const target =
          states.find((s) => s.name.toLowerCase() === state?.name.toLowerCase()) ??
          states.find((s) => s.type === state?.type);
        Object.assign(update, { teamId: linearTeamId, ...(target && { stateId: target.id }) });
      }
      await linear.updateIssue(issue.id, update);
      const ref = await toTicketRef(issue.id);
      recorder.updated.push(ref);
      return JSON.stringify({ success: true, ...ref, previousIdentifier: issue.identifier, project: project.name, projectUrl: project.url });
    },
  });

  const linear_add_comment = betaZodTool({
    name: "linear_add_comment",
    description: "Add a comment to an existing Linear issue (for duplicates and follow-up context).",
    inputSchema: z.object({
      issueId: issueIdArg,
      body: z.string().describe("Comment body in Markdown"),
    }),
    run: async ({ issueId, body }) => {
      const ref = await toTicketRef(issueId);
      await requireDeps().linear.createComment({ issueId: ref.id, body });
      recorder.commentedOn.push(ref);
      return JSON.stringify({ success: true, ...ref });
    },
  });

  const linear_get_issue = betaZodTool({
    name: "linear_get_issue",
    description: "Get a Linear issue's current title, description, priority, and status.",
    inputSchema: z.object({ issueId: issueIdArg }),
    run: async ({ issueId }) => {
      const issue = await requireDeps().linear.issue(issueId);
      return JSON.stringify({
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        description: issue.description,
        priority: issue.priority,
        status: (await issue.state)?.name,
        project: (await issue.project)?.name,
        url: issue.url,
      });
    },
  });

  const linear_update_issue = betaZodTool({
    name: "linear_update_issue",
    description:
      "Update a Linear issue's description and/or priority. The description replaces the existing one, so include the original content plus the new information.",
    inputSchema: z.object({
      issueId: issueIdArg,
      description: z.string().optional().describe("Full replacement description in Markdown"),
      priority: priority.optional(),
    }),
    run: async ({ issueId, description, priority }) => {
      const ref = await toTicketRef(issueId);
      await requireDeps().linear.updateIssue(ref.id, {
        ...(description !== undefined && { description }),
        ...(priority !== undefined && { priority }),
      });
      recorder.updated.push(ref);
      return JSON.stringify({ success: true, ...ref });
    },
  });

  /** What this run did to the thread, stamped on the bot's reply so the state survives restarts. */
  const currentThreadState = (): ThreadStatePayload | undefined => {
    if (recorder.deferred) return { state: "deferred" };
    const ticket = recorder.primaryTicket();
    if (!ticket) return undefined;
    return { state: "tracked", ticketId: ticket.id, ticketIdentifier: ticket.identifier, isDuplicate: recorder.created.length === 0 };
  };

  const slack_reply_in_thread = betaZodTool({
    name: "slack_reply_in_thread",
    description: "Post a reply in the Slack thread. Use Slack mrkdwn (*bold*, _italic_), not Markdown.",
    inputSchema: z.object({
      text: z.string().describe("Message text"),
      channel: z.string().describe("Slack channel ID (given in the prompt)"),
      threadTs: z.string().describe("Thread timestamp to reply to (given in the prompt)"),
    }),
    run: async ({ text, channel, threadTs }) => {
      await requireDeps().slack.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text,
        metadata: threadStateMetadata(currentThreadState()),
      });
      recorder.repliedInSlack = true;
      return JSON.stringify({ success: true });
    },
  });

  const slack_defer_to_team = betaZodTool({
    name: "slack_defer_to_team",
    description:
      "Reply in the thread and hand the topic to the team WITHOUT creating a ticket. Use this (instead of slack_reply_in_thread) whenever you decide to DEFER. The thread is then watched for follow-ups.",
    inputSchema: z.object({
      text: z.string().describe("Helpful context, ending with a hand-off to the team. Slack mrkdwn."),
      channel: z.string().describe("Slack channel ID (given in the prompt)"),
      threadTs: z.string().describe("Thread timestamp to reply to (given in the prompt)"),
    }),
    run: async ({ text, channel, threadTs }) => {
      const mentions = config.deferMentions.map((id) => `<@${id}>`).join(" ");
      await requireDeps().slack.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text: mentions ? `${text}\n\ncc ${mentions}` : text,
        metadata: threadStateMetadata({ state: "deferred" }),
      });
      recorder.deferred = true;
      recorder.repliedInSlack = true;
      return JSON.stringify({ success: true, deferred: true });
    },
  });

  const slack_add_reaction = betaZodTool({
    name: "slack_add_reaction",
    description: "Add an emoji reaction to a Slack message - a quieter acknowledgment than a reply.",
    inputSchema: z.object({
      channel: z.string().describe("Slack channel ID"),
      messageTs: z.string().describe("Timestamp of the message to react to (the reply's ts, not the thread ts)"),
      emoji: z.string().describe("Emoji name without colons, e.g. thumbsup"),
    }),
    run: async ({ channel, messageTs, emoji }) => {
      await requireDeps().slack.reactions.add({ channel, timestamp: messageTs, name: emoji });
      return JSON.stringify({ success: true });
    },
  });

  // --- Command tools (for @mention commands) ---

  const linear_update_status = betaZodTool({
    name: "linear_update_status",
    description: "Set a Linear issue's workflow status by name (e.g. Triage, Todo, In Progress, Done, Canceled).",
    inputSchema: z.object({ issueId: issueIdArg, statusName: z.string() }),
    run: async ({ issueId, statusName }) => {
      const { issue, states, target } = await findTeamState(issueId, statusName);
      if (!target) {
        throw new Error(`Status "${statusName}" not found. Available: ${states.map((s) => s.name).join(", ")}`);
      }
      await requireDeps().linear.updateIssue(issue.id, { stateId: target.id });
      recorder.updated.push({ id: issue.id, identifier: issue.identifier, url: issue.url });
      return JSON.stringify({ success: true, newStatus: target.name });
    },
  });

  const linear_close_issue = betaZodTool({
    name: "linear_close_issue",
    description: "Close a Linear issue as done (completed) or canceled (won't do).",
    inputSchema: z.object({
      issueId: issueIdArg,
      reason: z.enum(["done", "canceled"]).default("done"),
    }),
    run: async ({ issueId, reason }) => {
      const [name, type] = reason === "canceled" ? ["Canceled", "canceled"] : ["Done", "completed"];
      const { issue, target } = await findTeamState(issueId, name, type);
      if (!target) throw new Error(`No ${name} status found for this team`);
      await requireDeps().linear.updateIssue(issue.id, { stateId: target.id });
      recorder.updated.push({ id: issue.id, identifier: issue.identifier, url: issue.url });
      return JSON.stringify({ success: true, newStatus: target.name });
    },
  });

  const linear_reopen_issue = betaZodTool({
    name: "linear_reopen_issue",
    description: "Reopen a closed Linear issue by moving it back to Triage (default) or Todo.",
    inputSchema: z.object({
      issueId: issueIdArg,
      status: z.enum(["triage", "todo"]).default("triage"),
    }),
    run: async ({ issueId, status }) => {
      const [name, type] = status === "todo" ? ["Todo", "unstarted"] : ["Triage", "triage"];
      const { issue, target } = await findTeamState(issueId, name, type);
      if (!target) throw new Error(`No ${name} status found for this team`);
      await requireDeps().linear.updateIssue(issue.id, { stateId: target.id });
      recorder.updated.push({ id: issue.id, identifier: issue.identifier, url: issue.url });
      return JSON.stringify({ success: true, newStatus: target.name });
    },
  });

  const linear_add_label = betaZodTool({
    name: "linear_add_label",
    description: "Add a label (by name) to a Linear issue.",
    inputSchema: z.object({ issueId: issueIdArg, labelName: z.string() }),
    run: async ({ issueId, labelName }) => {
      const { linear } = requireDeps();
      const issue = await linear.issue(issueId);
      const team = await issue.team;
      if (!team) throw new Error("Could not find team for issue");
      const labels = (await team.labels()).nodes;
      const target = labels.find((l) => l.name.toLowerCase() === labelName.toLowerCase());
      if (!target) {
        throw new Error(`Label "${labelName}" not found. Available: ${labels.map((l) => l.name).join(", ")}`);
      }
      // addedLabelIds/removedLabelIds are atomic, so parallel label calls in one turn don't overwrite each other.
      await linear.updateIssue(issue.id, { addedLabelIds: [target.id] });
      recorder.updated.push({ id: issue.id, identifier: issue.identifier, url: issue.url });
      return JSON.stringify({ success: true, label: target.name });
    },
  });

  const linear_remove_label = betaZodTool({
    name: "linear_remove_label",
    description: "Remove a label (by name) from a Linear issue.",
    inputSchema: z.object({ issueId: issueIdArg, labelName: z.string() }),
    run: async ({ issueId, labelName }) => {
      const { linear } = requireDeps();
      const issue = await linear.issue(issueId);
      const current = (await issue.labels()).nodes;
      const target = current.find((l) => l.name.toLowerCase() === labelName.toLowerCase());
      if (!target) return JSON.stringify({ success: true, message: "Label was not on the issue" });
      await linear.updateIssue(issue.id, { removedLabelIds: [target.id] });
      recorder.updated.push({ id: issue.id, identifier: issue.identifier, url: issue.url });
      return JSON.stringify({ success: true, removedLabel: target.name });
    },
  });

  const linear_assign_issue = betaZodTool({
    name: "linear_assign_issue",
    description: "Assign a Linear issue to a user, matched by name or email.",
    inputSchema: z.object({ issueId: issueIdArg, userName: z.string().describe("Name or email") }),
    run: async ({ issueId, userName }) => {
      const { linear } = requireDeps();
      const needle = userName.toLowerCase();
      const users = await linear.users({
        filter: { or: [{ name: { containsIgnoreCase: needle } }, { email: { containsIgnoreCase: needle } }] },
        first: 5,
      });
      const target = users.nodes[0];
      if (!target) throw new Error(`User "${userName}" not found`);
      const issue = await linear.issue(issueId);
      await linear.updateIssue(issue.id, { assigneeId: target.id });
      recorder.updated.push({ id: issue.id, identifier: issue.identifier, url: issue.url });
      return JSON.stringify({ success: true, assignedTo: target.name });
    },
  });

  const linear_link_issues = betaZodTool({
    name: "linear_link_issues",
    description: "Create a relation between two Linear issues.",
    inputSchema: z.object({
      issueId: issueIdArg,
      relatedIssueId: issueIdArg,
      relationType: z.enum(["blocks", "blocked_by", "related", "duplicate"]),
    }),
    run: async ({ issueId, relatedIssueId, relationType }) => {
      const { linear } = requireDeps();
      const [issue, related] = await Promise.all([linear.issue(issueId), linear.issue(relatedIssueId)]);
      const [source, target] = relationType === "blocked_by" ? [related, issue] : [issue, related];
      await linear.createIssueRelation({
        issueId: source.id,
        relatedIssueId: target.id,
        type: (relationType === "blocked_by" ? "blocks" : relationType) as never,
      });
      return JSON.stringify({ success: true, relation: `${issue.identifier} ${relationType} ${related.identifier}` });
    },
  });

  const linear_update_title = betaZodTool({
    name: "linear_update_title",
    description: "Change a Linear issue's title.",
    inputSchema: z.object({ issueId: issueIdArg, title: z.string() }),
    run: async ({ issueId, title }) => {
      const ref = await toTicketRef(issueId);
      await requireDeps().linear.updateIssue(ref.id, { title });
      recorder.updated.push(ref);
      return JSON.stringify({ success: true, newTitle: title });
    },
  });

  const slack_attach_thread_files = betaZodTool({
    name: "slack_attach_thread_files",
    description:
      "Copy screenshots, screen recordings/videos, or other files posted in the Slack thread onto a Linear issue. Downloads them from Slack, re-hosts them on Linear's CDN, and adds them to a comment (default) or the description. Images are embedded inline; videos and other files are added as links Linear can play/open. Use when someone asks to upload/attach/add a screenshot, video, or file from Slack to a ticket. You cannot watch videos yourself - only attach them.",
    inputSchema: z.object({
      issueId: issueIdArg,
      channel: z.string().describe("Slack channel ID (given in the prompt)"),
      threadTs: z.string().describe("Thread timestamp (given in the prompt)"),
      messageTs: z
        .string()
        .optional()
        .describe("Only take files from this message (ts shown in the thread context). Omit to take files from every human message in the thread."),
      placement: z.enum(["comment", "description"]).default("comment"),
    }),
    run: async ({ issueId, channel, threadTs, messageTs, placement }) => {
      assertAllowedChannel(channel, sourceChannel);
      const { slack, linear } = requireDeps();
      const replies = await slack.conversations.replies({ channel, ts: threadTs, limit: 100 });
      const files = (replies.messages ?? [])
        .filter((m) => !(m as { bot_id?: string }).bot_id && (!messageTs || m.ts === messageTs))
        .flatMap((m) => (m.files ?? []) as Array<{ name?: string; mimetype?: string; url_private?: string }>)
        .filter((f) => f.url_private);
      if (files.length === 0) {
        throw new Error(messageTs ? `No files found on message ${messageTs}` : "No files found in this thread");
      }

      const links: string[] = [];
      for (const f of files) {
        const name = f.name ?? "attachment";
        const mimetype = f.mimetype || "application/octet-stream";
        const uploaded = await uploadImageToLinearCdn(f.url_private!, name, mimetype);
        if (!uploaded) continue;
        links.push(mimetype.startsWith("image/") ? `![${name}](${uploaded.url})` : `[${name}](${uploaded.url})`);
      }
      if (links.length === 0) throw new Error(`Found ${files.length} file(s) but none could be uploaded to Linear`);

      const body = links.join("\n\n");
      const ref = await toTicketRef(issueId);
      if (placement === "description") {
        const issue = await linear.issue(ref.id);
        await linear.updateIssue(ref.id, { description: `${issue.description ?? ""}\n\n#### Attachments from Slack\n${body}` });
        recorder.updated.push(ref);
      } else {
        await linear.createComment({ issueId: ref.id, body: `Attachments from Slack:\n\n${body}` });
        recorder.commentedOn.push(ref);
      }
      return JSON.stringify({ success: true, attached: links.length, skipped: files.length - links.length, placement, ...ref });
    },
  });

  // Downloaded videos are kept for the rest of this run, so a zoom-in call doesn't re-download.
  const videoCache = new Map<string, Buffer>();

  const slack_view_video = betaZodTool({
    name: "slack_view_video",
    description:
      "Look at still frames from a video/screen recording posted in the Slack thread (you cannot hear audio). This costs money, so only use it when the text and screenshots aren't enough to act well, or someone asks you to watch the video. Start with a coarse pass (default: 6 frames spread across the whole video). If you need detail, call again with startSec/endSec around the moment that matters. Returns the duration and each frame with its timestamp.",
    inputSchema: z.object({
      channel: z.string().describe("Slack channel ID (given in the prompt)"),
      threadTs: z.string().describe("Thread timestamp (given in the prompt)"),
      messageTs: z.string().optional().describe("Message the video is on, if known. Omit to search the whole thread."),
      fileName: z.string().optional().describe("Pick a specific video by name when there are several"),
      startSec: z.number().min(0).optional().describe("Start of the range to sample (default 0)"),
      endSec: z.number().min(0).optional().describe("End of the range to sample (default: end of video)"),
      frames: z.number().int().min(1).max(10).default(6).describe("Frames to sample evenly across the range"),
    }),
    run: async ({ channel, threadTs, messageTs, fileName, startSec, endSec, frames }) => {
      assertAllowedChannel(channel, sourceChannel);
      const { slack, slackBotToken } = requireDeps();
      const replies = await slack.conversations.replies({ channel, ts: threadTs, limit: 100 });
      const videos = (replies.messages ?? [])
        .filter((m) => !messageTs || m.ts === messageTs)
        .flatMap((m) => (m.files ?? []) as Array<{ name?: string; mimetype?: string; url_private?: string; size?: number }>)
        .filter((f) => f.mimetype?.startsWith("video/") && f.url_private);
      const video = fileName ? videos.find((v) => v.name?.toLowerCase().includes(fileName.toLowerCase())) : videos[0];
      if (!video) throw new Error(videos.length ? `No video named "${fileName}". Available: ${videos.map((v) => v.name).join(", ")}` : "No video found in this thread");
      if ((video.size ?? 0) > MAX_VIDEO_BYTES) throw new Error(`Video is too large to view (${Math.round(video.size! / 1e6)} MB)`);

      let buffer = videoCache.get(video.url_private!);
      if (!buffer) {
        const res = await fetch(video.url_private!, { headers: { Authorization: `Bearer ${slackBotToken}` } });
        if (!res.ok) throw new Error(`Failed to download video from Slack: ${res.status}`);
        buffer = Buffer.from(await res.arrayBuffer());
        videoCache.set(video.url_private!, buffer);
      }

      const dir = await mkdtemp(join(tmpdir(), "triage-video-"));
      try {
        const demuxer = videoDemuxer(buffer);
        const input = join(dir, "input");
        await writeFile(input, buffer);
        const safeInput = ["-protocol_whitelist", "file", "-f", demuxer, "-i", input];
        const { stdout } = await execFileAsync(
          "ffprobe",
          ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", "-protocol_whitelist", "file", "-f", demuxer, input],
          { timeout: FFMPEG_TIMEOUT_MS },
        );
        const duration = parseFloat(stdout.trim());
        if (!Number.isFinite(duration) || duration <= 0) throw new Error("Could not read the video's duration");

        const start = Math.min(startSec ?? 0, duration);
        const end = Math.min(endSec ?? duration, duration);
        if (end <= start) throw new Error(`Empty range: video is ${duration.toFixed(1)}s long`);
        const step = (end - start) / frames;
        const times = Array.from({ length: frames }, (_, i) => +(start + step * (i + 0.5)).toFixed(2));

        const blocks: Array<{ type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: "image/jpeg"; data: string } }> = [
          { type: "text", text: `Video "${video.name}" is ${duration.toFixed(1)}s long. Showing ${frames} frame(s) from ${start.toFixed(1)}s to ${end.toFixed(1)}s.` },
        ];
        for (const [i, t] of times.entries()) {
          const out = join(dir, `frame-${i}.jpg`);
          await execFileAsync(
            "ffmpeg",
            ["-v", "error", "-ss", String(t), ...safeInput, "-frames:v", "1", "-vf", "scale='min(1280,iw)':-2", "-q:v", "4", "-y", out],
            { timeout: FFMPEG_TIMEOUT_MS },
          );
          blocks.push({ type: "text", text: `t=${t}s` });
          blocks.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: (await readFile(out)).toString("base64") } });
        }
        console.log(`[slack_view_video] ${video.name}: ${frames} frame(s) from ${start.toFixed(1)}-${end.toFixed(1)}s of ${duration.toFixed(1)}s`);
        return blocks;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  });

  return {
    slack_view_video,
    slack_attach_thread_files,
    slack_get_user_info,
    linear_search_issues,
    linear_create_issue,
    linear_set_project,
    linear_add_comment,
    linear_get_issue,
    linear_update_issue,
    slack_reply_in_thread,
    slack_defer_to_team,
    slack_add_reaction,
    linear_update_status,
    linear_close_issue,
    linear_reopen_issue,
    linear_add_label,
    linear_remove_label,
    linear_assign_issue,
    linear_link_issues,
    linear_update_title,
  } satisfies Record<string, BetaRunnableTool<any>>;
}

export type ToolName = keyof ReturnType<typeof createTools>;

// ---------------------------------------------------------------------------
// Image upload (runs before the agent, not a tool)
// ---------------------------------------------------------------------------

export interface UploadedImage {
  url: string;
  buffer: Buffer;
  contentType: string;
}

/** Download a Slack-hosted image and re-host it on Linear's CDN so tickets can embed it. */
export async function uploadImageToLinearCdn(
  slackPrivateUrl: string,
  filename: string,
  contentType: string,
): Promise<UploadedImage | null> {
  const { linear, slackBotToken } = requireDeps();
  try {
    const slackResponse = await fetch(slackPrivateUrl, {
      headers: { Authorization: `Bearer ${slackBotToken}` },
    });
    if (!slackResponse.ok) {
      console.error(`Failed to download from Slack: ${slackResponse.status}`);
      return null;
    }
    const buffer = Buffer.from(await slackResponse.arrayBuffer());

    const uploadPayload = await linear.fileUpload(contentType, filename, buffer.length);
    if (!uploadPayload.success || !uploadPayload.uploadFile) {
      console.error("Failed to get Linear upload URL");
      return null;
    }
    const { uploadUrl, assetUrl, headers } = uploadPayload.uploadFile;

    const uploadHeaders: Record<string, string> = {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=31536000",
    };
    for (const h of headers ?? []) uploadHeaders[h.key] = h.value;

    const uploadResponse = await fetch(uploadUrl, { method: "PUT", headers: uploadHeaders, body: buffer });
    if (!uploadResponse.ok) {
      console.error(`Failed to upload to Linear: ${uploadResponse.status} - ${await uploadResponse.text()}`);
      return null;
    }
    console.log(`Image uploaded to Linear CDN: ${assetUrl}`);
    return { url: assetUrl, buffer, contentType };
  } catch (e) {
    console.error("Error uploading image:", e);
    return null;
  }
}
