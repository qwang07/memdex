import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { initDb, upsertConversationRecord } from "../scripts/harness.mjs";
import { getProjectProgress } from "../src/progress.mjs";

const NOW = new Date("2026-12-15T12:00:00Z");

function store(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memdex-progress-")));
  const db = initDb(path.join(root, "memory.db"), { autoMigrate: false });
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const add = (id, source, workspace, lastUpdated, contents) => upsertConversationRecord(db, {
    id, source, workspace, lastUpdated,
    messages: contents.map(([role, content], stepIndex) => ({ role, content, stepIndex, timestamp: lastUpdated })),
  });
  return { root, db, add, project: path.join(root, "app") };
}

const ids = (progress) => progress.conversations.map((item) => item.conversationId);

test("shows each tool's newest work, including sub-folders, without automated runs", (t) => {
  const { root, db, add, project } = store(t);
  const talk = [["USER", "do it"], ["AI", "done"]];
  add("codex-old", "codex", project, "2026-12-10T00:00:00Z", talk);
  add("claude-1", "claude-code", project, "2026-12-14T03:00:00Z", talk);
  add("claude-2", "claude-code", path.join(project, "api"), "2026-12-14T02:00:00Z", talk);
  add("claude-3", "claude-code", project, "2026-12-14T01:00:00Z", talk);
  add("review", "codex", project, "2026-12-14T09:00:00Z", [["USER", "The following is the Codex agent history added since"], ["AI", "ok"]]);
  add("dream", "claude-code", project, "2026-12-14T09:00:00Z", [["USER", "<scheduled-task name=\"dreaming\">"], ["AI", "ok"]]);
  add("sub-agent", "codex", project, "2026-12-14T09:00:00Z", [["AI", "Report sent to the caller."]]);
  add("ancient", "claude_archive", project, "2026-11-15T00:00:00Z", talk);
  add("sibling", "codex", path.join(root, "app-two"), "2026-12-14T09:00:00Z", talk);

  assert.deepEqual(ids(getProjectProgress(db, { project, now: NOW })), ["claude-1", "claude-2", "codex-old"]);
  assert.deepEqual(ids(getProjectProgress(db, { project, now: NOW, perSource: 1, excludeConversationId: "claude-1" })), ["claude-2", "codex-old"]);
  assert.equal(getProjectProgress(db, { project: "missing", now: NOW }), null);
});

test("marks work cut off by a usage limit and keeps the last real reply", (t) => {
  const { db, add, project } = store(t);
  add("cut", "claude-code", project, "2026-12-14T00:00:00Z", [
    ["USER", "run the tests"], ["AI", "R1 to R5 pass."], ["USER", "now merge"], ["AI", "You've hit your weekly limit · resets 6am"],
  ]);
  const [item] = getProjectProgress(db, { project, now: NOW }).conversations;
  assert.equal(item.hitLimit, true);
  assert.equal(item.unanswered, true);
  assert.equal(item.lastRequest, "now merge");
  assert.equal(item.lastReply, "R1 to R5 pass.");
});

test("reads the person's words from host envelopes and ignores host events", (t) => {
  const { db, add, project } = store(t);
  add("thread", "claude-code", project, "2026-12-14T00:00:00Z", [
    ["USER", '<wake reason="mention"><thread ts="1"><message trigger="true" from="human" id="2">修一下导出</message></thread></wake>'],
    ["AI", "修好了。"],
    ["USER", "<task-notification><status>completed</status></task-notification>"],
  ]);
  const [item] = getProjectProgress(db, { project, now: NOW }).conversations;
  assert.equal(item.lastRequest, "修一下导出");
  assert.equal(item.unanswered, false);
});

test("flags recently updated sessions without letting them hide earlier work, and shortens long replies", (t) => {
  const { db, add, project } = store(t);
  add("current", "codex", project, "2026-12-15T11:59:00Z", [["USER", "看看记忆，接着做"]]);
  add("before", "codex", project, "2026-12-14T00:00:00Z", [["USER", "go"], ["AI", `START${"x".repeat(9000)}END`]]);
  const { conversations } = getProjectProgress(db, { project, now: NOW, perSource: 1 });
  assert.deepEqual(conversations.map((item) => [item.conversationId, item.possiblyActive]), [["current", true], ["before", false]]);
  assert.match(conversations[1].lastReply, /^START[\s\S]*characters omitted[\s\S]*END$/);
  assert.ok(conversations[1].lastReply.length < 4100);
});

test("the MCP tool indexes new transcripts before it answers", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memdex-progress-mcp-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "app");
  const sessionId = "11111111-2222-4333-8444-555555555555";
  const dir = path.join(root, "claude", "projects", "app");
  fs.mkdirSync(dir, { recursive: true });
  const entry = (type, uuid, parentUuid, content) => JSON.stringify({
    type, uuid, parentUuid, sessionId, cwd: project, timestamp: "2026-12-14T00:00:00Z", message: { role: type, content },
  });
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`),
    [entry("user", "a", null, "deploy v2"), entry("assistant", "b", "a", [{ type: "text", text: "v2 is live; next is the smoke test." }])].join("\n") + "\n");

  const client = new Client({ name: "progress-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../bin/memdex.mjs", import.meta.url)), "mcp"],
    stderr: "pipe",
    env: {
      ...process.env, HOME: root, MEMDEX_HOME: path.join(root, "memory"), MEMDEX_DB: "", MEMDEX_NOTES_DIR: "",
      CLAUDE_CONFIG_DIR: path.join(root, "claude"), CODEX_HOME: path.join(root, "codex"), GEMINI_CLI_HOME: root,
      MEMDEX_BRAIN_DIRS: "", MEMDEX_CODEX_DIRS: "", MEMDEX_CLAUDE_DIRS: path.join(root, "claude", "projects"), MEMDEX_GEMINI_DIRS: "",
    },
  }));
  try {
    const result = await client.callTool({ name: "get_project_progress", arguments: { project } });
    assert.match(result.content[0].text, /deploy v2[\s\S]*next is the smoke test/);
  } finally {
    await client.close();
  }
});
