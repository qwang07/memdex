/**
 * Recent progress in one project, for picking up work that another tool or session left unfinished.
 * Reads stored conversations only; callers sync first so the latest replies are present.
 */

import os from "node:os";

import { computeStaleness, DEFAULT_SOURCE, STALE_WARNING_DAYS } from "./db.mjs";
import { DEFAULT_WORKSPACE, normalizeWorkspace, resolveProjectScope } from "./paths.mjs";

export const MAX_PROGRESS_PER_SOURCE = 5;
const ACTIVE_MINUTES = 10;
const MAX_ACTIVE_PER_SOURCE = 2;
const NEWEST_REPLY_CHARS = 4000;
const OTHER_REPLY_CHARS = 1200;
const REQUEST_CHARS = 600;

// Runs that no person started or steers. They would push real work out of the short list.
const AUTOMATED_PROMPT =
  /^(?:<scheduled-task\b|The following is the Codex agent history\b|Review this change for security vulnerabilities\b|You previously flagged these candidate vulnerabilities\b)/;
const HUMAN_MESSAGE = /<message\b(?=[^>]*\btrigger="true")(?=[^>]*\bfrom="human")[^>]*>([\s\S]*?)<\/message>/;
const HOST_EVENT = /^(?:<(?:wake|relay|coordinator-relay|task-notification|side-sessions-event|system-reminder)\b|\[auto-continue\])/;
const USAGE_LIMIT = /^.{0,40}\b(?:hit|reached) your\b.{0,40}\blimit\b/i;

/** The person's own words in a USER message, or "" when a host generated it. */
function personText(content) {
  const text = content.trim();
  const wrapped = HUMAN_MESSAGE.exec(text)?.[1].trim();
  if (wrapped) return wrapped;
  return HOST_EVENT.test(text) ? "" : text;
}

/** Shorten long text from the middle: replies open with the outcome and close with the next step. */
function shorten(text, max) {
  if (text.length <= max) return text;
  const tail = Math.floor(max / 3);
  return `${text.slice(0, max - tail)}\n...[${text.length - max} characters omitted]...\n${text.slice(-tail)}`;
}

function describeConversation(messages, replyChars) {
  let request = "";
  let reply = null;
  let hitLimit = false;
  let unanswered = false;
  for (const { role, content, timestamp } of messages) {
    if (role === "USER") {
      const text = personText(content);
      if (!text) continue;
      request = text;
      unanswered = true;
    } else if (content.length < 300 && USAGE_LIMIT.test(content.trim())) {
      hitLimit = true;
    } else {
      reply = { text: content.trim(), timestamp };
      unanswered = false;
      hitLimit = false;
    }
  }
  return {
    lastRequest: shorten(request, REQUEST_CHARS),
    lastReply: reply ? shorten(reply.text, replyChars) : "",
    lastReplyAt: reply?.timestamp ?? null,
    unanswered,
    hitLimit,
  };
}

/**
 * Return the newest conversations of each source in a project and the folders below it, newest first.
 * Leaves out tools whose last work is much older than the project's newest, and sub-agents with no stored request.
 * Conversations updated in the last minutes are flagged and take no slot, because one is often the caller's.
 */
export function getProjectProgress(
  db,
  { project = "", perSource = 2, excludeConversationId = "", now = new Date() } = {}
) {
  const scope = resolveProjectScope(db, project);
  if (scope === null) return null;
  const workspace = scope.workspace ?? DEFAULT_WORKSPACE;
  // The home folder and the filesystem root contain unrelated projects.
  const withChildren = ![DEFAULT_WORKSPACE, "/", normalizeWorkspace(os.homedir())].includes(workspace);
  const prefix = `${workspace}/`;

  const rows = db.prepare(`
    SELECT c.id, c.source, c.workspace, c.last_updated, c.message_count, COALESCE(c.is_subsession, 0) AS is_subsession,
           (SELECT substr(ltrim(m.content, ' ' || char(9, 10, 13)), 1, 200) FROM messages m
            WHERE m.conversation_id = c.id AND m.role = 'USER'
            ORDER BY m.step_index ASC, m.id ASC LIMIT 1) AS opening
    FROM conversations c
    WHERE (c.workspace = ? OR (? = 1 AND substr(c.workspace, 1, length(?)) = ?)) AND c.message_count > 0 AND c.id <> ?
    ORDER BY c.last_updated DESC, c.id ASC
  `).all(workspace, withChildren ? 1 : 0, prefix, prefix, excludeConversationId);

  const counts = new Map();
  const selected = [];
  let oldestUseful = null;
  for (const row of rows) {
    if (!row.opening || AUTOMATED_PROMPT.test(row.opening)) continue;
    const updatedMs = Date.parse(row.last_updated);
    oldestUseful ??= updatedMs - STALE_WARNING_DAYS * 86_400_000;
    if (updatedMs < oldestUseful) break;
    const source = row.source || DEFAULT_SOURCE;
    const count = counts.get(source) ?? { settled: 0, active: 0 };
    counts.set(source, count);
    const ageMs = now.getTime() - updatedMs;
    const possiblyActive = ageMs <= ACTIVE_MINUTES * 60_000;
    if (possiblyActive ? count.active >= MAX_ACTIVE_PER_SOURCE : count.settled >= perSource) continue;
    count[possiblyActive ? "active" : "settled"] += 1;
    selected.push({ row, source, possiblyActive });
  }

  const readMessages = db.prepare(
    "SELECT role, content, timestamp FROM messages WHERE conversation_id = ? ORDER BY step_index ASC, id ASC"
  );
  const newest = selected.find((item) => !item.possiblyActive) ?? selected[0];
  const conversations = selected.map((item) => ({
    conversationId: item.row.id,
    source: item.source,
    workspace: item.row.workspace,
    lastUpdated: item.row.last_updated,
    ageLabel: computeStaleness(item.row.last_updated, { now }).ageLabel,
    messageCount: item.row.message_count,
    isSubsession: Boolean(item.row.is_subsession),
    possiblyActive: item.possiblyActive,
    ...describeConversation(
      readMessages.all(item.row.id),
      item === newest || item.possiblyActive ? NEWEST_REPLY_CHARS : OTHER_REPLY_CHARS
    ),
  }));

  const notes = db.prepare(
    "SELECT id, name, updated FROM notes WHERE scope = 'project' AND workspace = ? ORDER BY updated DESC, id ASC LIMIT 3"
  ).all(workspace).map((row) => ({ ...row }));
  return { workspace: workspace === DEFAULT_WORKSPACE ? "" : workspace, conversations, notes };
}
