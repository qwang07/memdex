/**
 * Memdex MCP stdio server exposing local cross-tool L2 distilled memory & L3 conversation memory tools.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getProjectProgress, MAX_PROGRESS_PER_SOURCE } from "./progress.mjs";
import { getDreamCandidates, getDreamOverview, listScopeNotes, markDreamed, MAX_DREAM_CANDIDATES, MAX_DREAM_MESSAGES } from "./dream.mjs";
import {
  countHiddenSubsessions,
  deleteMemory,
  getConversationMessages,
  getMemoryIndex,
  initDb,
  listConversations,
  NOTE_SCOPES,
  NOTE_TYPES,
  readMemory,
  resolveDbPath,
  resolveNotesDir,
  searchHybrid,
  syncLocalConversations,
  syncNotesFromDisk,
  upsertMemory,
} from "../scripts/harness.mjs";

export function createMcpServer() {
  const server = new McpServer({
    name: "memdex",
    version: "0.4.0",
  });

  server.tool(
    "get_memory_index",
    "Retrieve the scoped L2 MEMORY.md index (global <=50 lines + optional current project <=100 lines, capped at <=150 lines / 8KB). Use at session start in hosts without SessionStart hooks or to check what distilled notes exist.",
    {
      workspace: z
        .string()
        .optional()
        .default("")
        .describe("Optional absolute path of the current project workspace. Omit for global-only index."),
    },
    async ({ workspace }) => {
      const result = getMemoryIndex({ workspace });
      if (result.empty) {
        return {
          content: [
            {
              type: "text",
              text: "No distilled L2 memory notes indexed for this scope yet.",
            },
          ],
        };
      }

      const meta = [
        `Scope: global (${result.globalCount})` +
          (result.workspaceSlug !== "global" ? ` + project \`${result.workspaceSlug}\` (${result.projectCount})` : ""),
        `Budget: ${result.lines} lines / ${result.bytes} bytes` + (result.truncated ? " [truncated]" : ""),
      ].join(" | ");

      return {
        content: [{ type: "text", text: `${result.text}\n\n---\n${meta}` }],
      };
    }
  );

  server.tool(
    "read_memory",
    "Read the full content of a distilled L2 memory note by canonical ID (e.g. `global/<slug>` or `projects/<workspace-slug>/<slug>`), including provenance sources and staleness warnings.",
    {
      id: z
        .string()
        .min(1)
        .describe("Canonical note ID returned by get_memory_index or search_past_memory."),
    },
    async ({ id }) => {
      const db = initDb();
      let note;
      try {
        note = readMemory(db, id);
      } finally {
        db.close();
      }

      if (!note) {
        return { content: [{ type: "text", text: `Memory note '${id}' not found.` }] };
      }

      const staleBanner = note.stalenessNote ? `\n> [Stale Warning] ${note.stalenessNote}\n` : "";
      const sourcesLine =
        note.sources.length > 0 ? `- Sources: ${note.sources.map((s) => `\`${s}\``).join(", ")}\n` : "";
      const projectLine =
        note.scope === "project" ? `- Project: \`${note.workspace}\` (\`${note.workspaceSlug}\`)\n` : "";

      const text =
        `# ${note.name}\n` +
        `- ID: \`${note.id}\`\n` +
        `- Type: \`${note.type}\` | Scope: \`${note.scope}\`\n` +
        `${projectLine}` +
        `- Updated: ${note.updated} (${note.ageLabel})\n` +
        `${sourcesLine}` +
        `- Description: ${note.description}\n` +
        `${staleBanner}\n` +
        `${note.content}`;

      return { content: [{ type: "text", text }] };
    }
  );

  server.tool(
    "upsert_memory",
    "Create or update a distilled L2 Markdown memory note (global or project-scoped), sync SQLite FTS5 notes_fts, and automatically rebuild the scope's MEMORY.md index. Reuse an existing slug to update a note instead of adding a duplicate. The result reports index budget use and warns when notes must be merged.",
    {
      scope: z.enum(NOTE_SCOPES).describe("Memory scope: 'global' or 'project'."),
      type: z.enum(NOTE_TYPES).describe("Memory category: 'user', 'feedback', 'project', or 'reference'."),
      slug: z.string().min(1).describe("Short stable identifier slug for the note filename (e.g. 'v2-architecture')."),
      name: z.string().min(1).describe("Concise human-readable title of the memory note."),
      description: z.string().min(1).describe("One-line summary shown in MEMORY.md index."),
      content: z.string().min(1).describe("Full Markdown body of the distilled memory note."),
      workspace: z
        .string()
        .optional()
        .default("")
        .describe("Absolute project workspace path (required when scope='project')."),
      sources: z
        .array(z.string())
        .optional()
        .default([])
        .describe("Optional list of source conversation IDs supporting this note."),
      updated: z
        .string()
        .optional()
        .default("")
        .describe("Optional ISO-8601 timestamp override (defaults to current UTC time)."),
    },
    async ({ scope, type, slug, name, description, content, workspace, sources, updated }) => {
      const db = initDb();
      let result;
      try {
        result = upsertMemory(db, {
          scope,
          type,
          slug,
          name,
          description,
          content,
          workspace,
          sources,
          updated,
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to upsert memory note: ${err.message}` }],
        };
      } finally {
        db.close();
      }

      const { note, index, budget } = result;
      const budgetText = !budget
        ? ""
        : budget.level === "ok"
          ? `\n- Budget: ${budget.usage}`
          : `\n\n> [Budget Warning] ${budget.warning}`;
      const text =
        `Saved L2 memory note \`${note.id}\`.\n` +
        `- Type: \`${note.type}\` | Scope: \`${note.scope}\`` +
        (note.scope === "project" ? ` (\`${note.workspace}\`)` : "") +
        `\n- File: ${note.filePath}\n` +
        `- Index rebuilt: ${index.indexPath} (${index.lineCount} lines, ${index.includedNotes}/${index.totalNotes} notes` +
        `${index.truncated ? ", truncated to line budget" : ""})` +
        budgetText;
      return { content: [{ type: "text", text }] };
    }
  );

  server.tool(
    "delete_memory",
    "Delete an obsolete or contradicted L2 memory note from disk and SQLite, and rebuild its scope's MEMORY.md index. The result gives the path of a backup copy; to restore the note, move that file back and call sync_memory_now.",
    {
      id: z.string().min(1).describe("Canonical note ID to delete (e.g. `global/<slug>` or `projects/<wsSlug>/<slug>`)."),
    },
    async ({ id }) => {
      const db = initDb();
      let result;
      try {
        result = deleteMemory(db, id);
      } finally {
        db.close();
      }

      if (!result.deleted) {
        return { content: [{ type: "text", text: `Memory note '${id}' not found (nothing deleted).` }] };
      }

      const idxInfo =
        result.index && result.index.totalNotes > 0
          ? `Index rebuilt: ${result.index.indexPath} (${result.index.lineCount} lines, ${result.index.totalNotes} note(s)).`
          : "Scope is now empty; MEMORY.md removed.";
      const backupInfo = result.backupPath ? `\nBackup: ${result.backupPath}` : "";
      return { content: [{ type: "text", text: `Deleted L2 memory note \`${result.id}\`.\n${idxInfo}${backupInfo}` }] };
    }
  );

  server.tool(
    "search_past_memory",
    "L2-first hybrid search across distilled memory notes (L2) and past conversations across projects and hosts (L3). Supports Chinese and English. Pass `exclude_conversation_id` whenever you know the active conversation ID to avoid matching your own recent replies.",
    {
      query: z.string().min(1).describe("Keywords or phrase to search for (Chinese or English)."),
      project: z.string().optional().default("").describe("Exact workspace path, full project slug, or unique project directory name."),
      source: z
        .string()
        .optional()
        .default("")
        .describe("Optional host source filter for L3 conversations (e.g. antigravity, codex, claude-code, gemini-cli)."),
      layer: z
        .enum(["all", "notes", "conversations"])
        .optional()
        .default("all")
        .describe("Memory layer to search: 'all' (L2 first then L3, default), 'notes' (L2 only), or 'conversations' (L3 only)."),
      exclude_conversation_id: z
        .string()
        .optional()
        .default("")
        .describe("Current conversation ID to exclude from L3 search results. Pass whenever the active session ID is known to avoid self-matching recent replies."),
      demote_recent_minutes: z
        .number()
        .int()
        .min(0)
        .max(1440)
        .optional()
        .describe("Soft-demote L3 conversations updated within this many minutes behind older matches when exclude_conversation_id is omitted (default 10; set 0 to rank recent sessions equally, e.g. when querying another active window)."),
      limit: z.number().int().min(1).max(50).optional().default(5).describe("Maximum matches per layer (default 5)."),
    },
    async ({ query, project, source, layer, exclude_conversation_id, demote_recent_minutes, limit }) => {
      const db = initDb();
      let hybrid;
      try {
        hybrid = searchHybrid(db, query, {
          project,
          source,
          layer,
          excludeConversationId: exclude_conversation_id,
          demoteRecentMinutes: demote_recent_minutes,
          limit,
        });
      } finally {
        db.close();
      }

      const { notes, messages, demotedRecentCount, demoteRecentMinutes } = hybrid;
      if (notes.length === 0 && messages.length === 0) {
        const filters = [
          project ? `project '${project}'` : "",
          source ? `source '${source}'` : "",
        ].filter(Boolean);
        const scope = filters.length > 0 ? ` in ${filters.join(", ")}` : "";
        return { content: [{ type: "text", text: `No past memory found for '${query}'${scope}.` }] };
      }

      const lines = [
        `Found ${notes.length} distilled note(s) (L2) and ${messages.length} conversation match(es) (L3) for '${query}':\n`,
      ];

      if (notes.length > 0) {
        lines.push("## Distilled Notes (L2)\n");
        notes.forEach((note, idx) => {
          const freshnessLine = note.stalenessNote
            ? `- Updated: ${note.updated} (${note.ageLabel}) — [Stale Warning] ${note.stalenessNote}`
            : `- Updated: ${note.updated} (${note.ageLabel})`;
          lines.push(
            `### Note ${idx + 1}: ${note.name}\n` +
              `- ID: \`${note.id}\`\n` +
              `- Type: \`${note.type}\` | Scope: \`${note.scope}\`\n` +
              (note.scope === "project" ? `- Project: \`${note.workspace}\` (\`${note.workspaceSlug}\`)\n` : "") +
              `${freshnessLine}\n` +
              `- Description: ${note.description}\n\n` +
              `${note.snippet}\n` +
              `${"-".repeat(40)}`
          );
        });
      }

      if (messages.length > 0) {
        lines.push("## Conversation Matches (L3)\n");
        messages.forEach((item, idx) => {
          const date = item.timestamp === null ? "时间未知" : `${item.timestamp} (${item.ageLabel})`;
          const dateBadges = [
            item.stalenessNote ? `[Stale Warning] ${item.stalenessNote}` : "",
            item.possiblyActive ? "[Recent / Possibly Current Session]" : "",
          ].filter(Boolean);
          const freshnessLine =
            dateBadges.length > 0 ? `- Date: ${date} — ${dateBadges.join(" | ")}` : `- Date: ${date}`;
          const sourceBadge = item.isSubsession ? " [subsession]" : "";
          lines.push(
            `### Match ${idx + 1}\n` +
              `- Conversation ID: \`${item.conversationId}\`\n` +
              `- Source: \`${item.source}\`${sourceBadge}\n` +
              `- Project: \`${item.workspace}\` (\`${item.workspaceSlug}\`)\n` +
              `${freshnessLine}\n` +
              `- Role: ${item.role}\n\n` +
              `${item.snippet}\n` +
              `${"-".repeat(40)}`
          );
        });
      }

      if (demotedRecentCount > 0) {
        lines.push(
          `\n> Note: ${demotedRecentCount} match(es) from conversation(s) updated within the last ${demoteRecentMinutes}m were deprioritized behind older matches. Pass \`exclude_conversation_id\` to exclude only the active session, or \`demote_recent_minutes: 0\` to rank very recent sessions equally.`
        );
      }

      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );

  server.tool(
    "get_conversation_detail",
    "Retrieve ordered USER and AI messages for a specific past conversation ID returned by search_past_memory or list_recent_conversations. Supports reading from the end (tail=true) and paging via offset.",
    {
      conversation_id: z.string().min(1).describe("Conversation UUID to inspect."),
      max_messages: z.number().int().min(1).max(100).optional().default(20).describe("Max messages to return."),
      tail: z
        .boolean()
        .optional()
        .default(false)
        .describe("Read from the end of the conversation (newest messages, still returned in chronological order)."),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .default(0)
        .describe("Zero-based message offset from the start (when tail=false) or from the end (when tail=true)."),
    },
    async ({ conversation_id, max_messages, tail, offset }) => {
      const db = initDb();
      let result;
      try {
        result = getConversationMessages(db, conversation_id, {
          maxMessages: max_messages,
          tail,
          offset,
        });
      } finally {
        db.close();
      }

      if (!result.conversation) {
        return { content: [{ type: "text", text: `Conversation '${conversation_id}' not found in memdex.` }] };
      }

      const conv = result.conversation;
      const page = result.page;
      const updated = conv.lastUpdated === null ? "时间未知" : `${conv.lastUpdated} (${conv.ageLabel})`;
      const staleBanner = conv.stalenessNote ? `\n> [Stale Warning] ${conv.stalenessNote}` : "";
      const subBadge = conv.isSubsession ? " [subsession]" : "";
      const rangeText =
        result.messages.length > 0
          ? `Showing messages ${page.start}–${page.end} of ${page.total}`
          : `Showing 0 of ${page.total} messages (offset ${page.offset})`;
      const hiddenParts = [
        page.hasMoreBefore ? `${page.start - 1} earlier message(s)` : "",
        page.hasMoreAfter ? `${page.total - page.end} later message(s)` : "",
      ].filter(Boolean);
      const pageHint = hiddenParts.length > 0 ? `\n_Pagination: ${hiddenParts.join(", ")} not shown._` : "";

      const lines = [
        `Conversation \`${conv.id}\` | Source: \`${conv.source}\`${subBadge} | Project: \`${conv.workspace}\` (\`${conv.workspaceSlug}\`) | Updated: ${updated} | ${rangeText}${pageHint}${staleBanner}\n`,
      ];
      for (const msg of result.messages) {
        const text = msg.content.length > 2000 ? `${msg.content.slice(0, 2000)}\n...[truncated]` : msg.content;
        lines.push(`**[${msg.timestamp ?? "时间未知"}] ${msg.role} (step ${msg.stepIndex}):**\n${text}\n`);
      }
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );

  server.tool(
    "list_recent_conversations",
    "List recently indexed conversations across hosts with their source, project, age, and opening prompt. Defaults to main human sessions; set include_subsessions=true to include background/spawned sub-sessions.",
    {
      limit: z.number().int().min(1).max(50).optional().default(10).describe("Number of conversations to list."),
      project: z.string().optional().default("").describe("Exact workspace path, full project slug, or unique project directory name."),
      source: z.string().optional().default("").describe("Optional host source filter."),
      include_subsessions: z
        .boolean()
        .optional()
        .default(false)
        .describe("Include background/spawned sub-sessions (default false; main human sessions only)."),
    },
    async ({ limit, project, source, include_subsessions }) => {
      const db = initDb();
      let convs;
      let hiddenSubsessions = 0;
      try {
        convs = listConversations(db, {
          limit,
          project,
          source,
          includeSubsessions: include_subsessions,
        });
        if (convs.length === 0 && !include_subsessions) {
          hiddenSubsessions = countHiddenSubsessions(db, { project, source });
        }
      } finally {
        db.close();
      }

      if (convs.length === 0) {
        if (hiddenSubsessions > 0) {
          return {
            content: [
              {
                type: "text",
                text: `No main conversations found (${hiddenSubsessions} sub-session(s) hidden). Pass \`include_subsessions: true\` to view them.`,
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: "No indexed conversations found yet. Call `sync_memory_now` to scan local transcripts.",
            },
          ],
        };
      }

      const lines = [`Recent ${convs.length} conversation(s):\n`];
      for (const item of convs) {
        const updated = item.lastUpdated === null ? "时间未知" : `${item.lastUpdated} (${item.ageLabel})`;
        const subTag = item.isSubsession ? " [subsession]" : "";
        lines.push(
          `- \`${item.conversationId}\` | [${item.source}]${subTag} ${updated} | \`${item.workspace}\` (${item.messageCount} msgs): ${item.summary}`
        );
      }
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );

  server.tool(
    "get_project_progress",
    "Show where work in a project stopped in each tool: the last request and last reply of its newest conversations, including sub-folders and worktrees. Call it first when the user wants to continue earlier work or take over from another tool (\"接着做\", \"看看记忆继续\", \"最新进展\", \"what's next\"). It scans local transcripts first, so it is newer than the distilled notes.",
    {
      project: z.string().min(1).describe("Absolute path of the current project (preferred), full project slug, or unique project directory name."),
      per_source: z.number().int().min(1).max(MAX_PROGRESS_PER_SOURCE).optional().default(2).describe("Conversations to show per tool (default 2)."),
      exclude_conversation_id: z.string().optional().default("").describe("Current conversation ID, when known."),
    },
    async ({ project, per_source, exclude_conversation_id }) => {
      const db = initDb();
      let progress;
      let syncError = "";
      try {
        try {
          syncLocalConversations(db);
        } catch (err) {
          syncError = err.message;
        }
        progress = getProjectProgress(db, { project, perSource: per_source, excludeConversationId: exclude_conversation_id });
      } finally {
        db.close();
      }

      const warning = syncError ? `> [Warning] Scanning local transcripts failed, so newer work may be missing: ${syncError}\n\n` : "";
      if (!progress) {
        return { content: [{ type: "text", text: `${warning}Project '${project}' did not match a single workspace. Pass its absolute path.` }] };
      }
      if (progress.conversations.length === 0) {
        return { content: [{ type: "text", text: `${warning}No conversations found for '${progress.workspace || project}'.` }] };
      }

      const lines = [`${warning}Recent progress in \`${progress.workspace || "global"}\`, newest first. Check the repository before relying on it.\n`];
      for (const item of progress.conversations) {
        const status = [
          item.isSubsession ? "[subsession]" : "",
          item.possiblyActive ? "[Updated in the last 10 minutes: this session, another open one, or work that just stopped]" : "",
          item.hitLimit ? "[Stopped by a usage limit]" : "",
          item.unanswered ? "[Last request has no reply]" : "",
        ].filter(Boolean).join(" ");
        lines.push(
          `## ${item.source} | ${item.lastUpdated} (${item.ageLabel}) ${status}`.trimEnd() +
            `\n- Conversation ID: \`${item.conversationId}\` (${item.messageCount} msgs)` +
            (item.workspace === progress.workspace ? "" : `\n- Folder: \`${item.workspace}\``) +
            `\n\n**Last request:** ${item.lastRequest || "(none from a person)"}` +
            `\n\n**Last reply${item.unanswered && item.lastReply ? " (before that request)" : ""}:** ${item.lastReply || "(none)"}\n`
        );
      }
      if (progress.notes.length > 0) {
        lines.push("## Latest project notes\n");
        for (const note of progress.notes) lines.push(`- \`${note.id}\` (${note.updated}): ${note.name}`);
      }
      lines.push("\n_For more, call `get_conversation_detail` with `tail: true`._");
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );

  const dreamWorkspace = z.string().optional().default("").describe("Absolute workspace path. Omit for global-only scope.");
  const dreamProject = z
    .string()
    .optional()
    .default("")
    .describe("Optional project selector (absolute workspace path, full project slug, or unique project directory name). Alternative to workspace.");

  server.tool(
    "get_dream_overview",
    "List every scope that still has unreviewed L3 conversations, with pending counts and the oldest and newest update times. Call it first to plan a Dream run across projects, and again at the end: only this total covers all scopes. An empty `workspace` is the global scope.",
    {},
    async () => {
      const db = initDb();
      try {
        return { content: [{ type: "text", text: JSON.stringify(getDreamOverview(db)) }] };
      } finally {
        db.close();
      }
    }
  );

  server.tool(
    "get_dream_candidates",
    "Get bounded windows of unreviewed L3 messages in one exact scope, ordered newest-first. Includes spawned sub-sessions (such as Claude App project threads) by default; pass include_subsessions=false for main human sessions only. Supports per-project incremental Dream via `project` or `workspace`. Retain each receipt for mark_dreamed.",
    {
      workspace: dreamWorkspace,
      project: dreamProject,
      source: z.string().optional().default("").describe("Optional exact L3 source."),
      limit: z.number().int().min(1).max(MAX_DREAM_CANDIDATES).optional().default(5),
      max_messages: z.number().int().min(1).max(MAX_DREAM_MESSAGES).optional().default(20),
      include_subsessions: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include background/spawned sub-sessions (default true). Pass false to review main human sessions only."),
    },
    async ({ workspace, project, source, limit, max_messages, include_subsessions }) => {
      const db = initDb();
      try {
        const result = getDreamCandidates(db, {
          workspace,
          project,
          source,
          limit,
          maxMessages: max_messages,
          includeSubsessions: include_subsessions,
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } finally {
        db.close();
      }
    }
  );

  server.tool(
    "mark_dreamed",
    "Advance Dream watermarks for reviewed message windows after verifying required notes and indexes. Submit receipts from get_dream_candidates with the same workspace or project.",
    {
      workspace: dreamWorkspace,
      project: dreamProject,
      receipts: z.array(z.object({
        conversation_id: z.string().min(1),
        from_message_count: z.number().int().nonnegative(),
        through_message_count: z.number().int().positive(),
        snapshot_hash: z.string().regex(/^[a-f0-9]{64}$/),
      })).min(1).max(MAX_DREAM_CANDIDATES),
    },
    async ({ workspace, project, receipts }) => {
      const db = initDb();
      try {
        const result = markDreamed(db, { workspace, project, receipts });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } finally {
        db.close();
      }
    }
  );

  server.tool(
    "list_memory_notes",
    "List every L2 note in one exact scope, oldest first, with age, staleness, and whether the injected index still shows it. Use during a Dream note review to find stale, duplicate, or contradictory notes.",
    { workspace: dreamWorkspace },
    async ({ workspace }) => {
      const db = initDb();
      try {
        return { content: [{ type: "text", text: JSON.stringify(listScopeNotes(db, { workspace })) }] };
      } finally {
        db.close();
      }
    }
  );

  server.tool(
    "sync_memory_now",
    "Incrementally scan local Antigravity, Codex, Claude Code, and Gemini CLI transcripts (L3) and sync hand-edited L2 Markdown notes into SQLite.",
    {
      force: z.boolean().optional().default(false).describe("Force re-index unchanged transcript files."),
    },
    async ({ force }) => {
      const db = initDb();
      let stats;
      let noteStats;
      try {
        stats = syncLocalConversations(db, { force });
        noteStats = syncNotesFromDisk(db);
      } finally {
        db.close();
      }

      const text =
        `Memdex sync complete.\n` +
        `- Database: ${resolveDbPath()}\n` +
        `- Notes dir: ${resolveNotesDir()}\n` +
        `- Brain dirs: ${stats.brainDirs.join(", ") || "(none found)"}\n` +
        `- L3 Conversations — Scanned: ${stats.scanned} | Updated: ${stats.updated} | Skipped: ${stats.skipped} | Empty: ${stats.empty} | Private: ${stats.private}\n` +
        `- L2 Notes synced from disk — Scanned: ${noteStats.scanned} | Synced: ${noteStats.synced} | Removed: ${noteStats.removed}\n` +
        `- Database totals: ${stats.totalConversations} conversations, ${stats.totalMessages} messages`;
      return { content: [{ type: "text", text }] };
    }
  );

  return server;
}

export async function startMcpServer() {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}
