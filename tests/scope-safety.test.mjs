import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { initDb, upsertConversationRecord } from "../scripts/harness.mjs";
import { getDreamCandidates, getDreamOverview, markDreamed } from "../src/dream.mjs";
import { deleteMemory, getMemoryIndex, readMemory, serializeNoteMarkdown, syncNotesFromDisk, upsertMemory } from "../src/notes.mjs";
import { canonicalPathToSlug, normalizeWorkspace, workspaceToSlug } from "../src/paths.mjs";

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memdex-scope-")));
  const db = initDb(path.join(root, "memory.db"), { autoMigrate: false });
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, db, dbPath: path.join(root, "memory.db"), notesDir: path.join(root, "notes") };
}

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" });

function repo(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}

function note(overrides) {
  return { scope: "project", type: "project", slug: "n", name: "N", description: "d", content: "body", ...overrides };
}

function conversation(db, id, workspace, count, lastUpdated) {
  const messages = Array.from({ length: count }, (_, i) => ({ role: "USER", content: `m${i}`, stepIndex: i, timestamp: lastUpdated }));
  upsertConversationRecord(db, { id, source: "claude-code", workspace, lastUpdated, messages });
}

test("linked worktrees normalize to the main repository, before and after removal", (t) => {
  const { root } = sandbox(t);
  const main = repo(root, "app");
  const outside = path.join(root, "elsewhere", "task");
  const nested = path.join(main, ".worktrees", "feat");
  const claude = path.join(main, ".claude", "worktrees", "goal");
  for (const [dir, branch] of [[outside, "a"], [nested, "b"], [claude, "c"]]) git(main, "worktree", "add", "-q", "-b", branch, dir);
  fs.mkdirSync(path.join(outside, "packages", "ui"), { recursive: true });

  for (const dir of [outside, nested, claude]) assert.equal(normalizeWorkspace(dir), main);
  assert.equal(normalizeWorkspace(path.join(outside, "packages", "ui")), path.join(main, "packages", "ui"));

  git(main, "worktree", "remove", "--force", nested);
  git(main, "worktree", "remove", "--force", claude);
  assert.equal(normalizeWorkspace(nested), main);
  assert.equal(normalizeWorkspace(path.join(claude, "src")), path.join(main, "src"));
  assert.equal(workspaceToSlug(nested), workspaceToSlug(main));
});

test("separate clones, submodules, and ordinary folders keep their own scope", (t) => {
  const { root } = sandbox(t);
  const main = repo(root, "app");
  const clone = repo(main, ".worktrees/clone");
  assert.equal(normalizeWorkspace(clone), clone);
  const child = repo(main, "child");
  assert.equal(normalizeWorkspace(child), child);
  const submodule = path.join(main, "lib");
  fs.mkdirSync(submodule);
  fs.writeFileSync(path.join(submodule, ".git"), "gitdir: ../.git/modules/lib\n");
  assert.equal(normalizeWorkspace(submodule), submodule);
  const plain = path.join(main, "docs");
  fs.mkdirSync(plain);
  assert.equal(normalizeWorkspace(plain), plain);
});

test("opening the database moves stored worktree conversations to the main project", (t) => {
  const { root, db, dbPath } = sandbox(t);
  const main = repo(root, "app");
  conversation(db, "c1", main, 1, "2026-12-01T00:00:00Z");
  const old = path.join(main, ".worktrees", "gone");
  db.prepare("UPDATE conversations SET workspace = ?, workspace_slug = ?").run(old, canonicalPathToSlug(old));
  const reopened = initDb(dbPath, { autoMigrate: false });
  try {
    const row = reopened.prepare("SELECT workspace, workspace_slug FROM conversations").get();
    assert.deepEqual({ ...row }, { workspace: main, workspace_slug: workspaceToSlug(main) });
  } finally {
    reopened.close();
  }
});

test("sync moves notes from a worktree folder without overwriting the project's notes", (t) => {
  const { root, db, notesDir } = sandbox(t);
  const main = repo(root, "app");
  const old = path.join(main, ".worktrees", "feat");
  upsertMemory(db, note({ slug: "same", content: "main body", workspace: main, notesDir }));
  const oldDir = path.join(notesDir, "projects", canonicalPathToSlug(old));
  fs.mkdirSync(oldDir, { recursive: true });
  for (const slug of ["same", "only"]) {
    fs.writeFileSync(path.join(oldDir, `${slug}.md`), serializeNoteMarkdown({
      ...note({ content: `worktree ${slug}`, workspace: old }), updated: "2026-12-01T00:00:00Z", sources: [],
    }));
  }
  syncNotesFromDisk(db, { notesDir });

  const prefix = `projects/${workspaceToSlug(main)}/`;
  assert.equal(readMemory(db, prefix + "same", { notesDir }).content, "main body");
  assert.equal(readMemory(db, prefix + "only", { notesDir }).content, "worktree only");
  const contents = db.prepare("SELECT content FROM notes ORDER BY content").all().map((row) => row.content);
  assert.deepEqual(contents, ["main body", "worktree only", "worktree same"]);
  assert.match(getMemoryIndex({ workspace: old, notesDir }).text, /only/);
});

test("the Dream overview covers every scope and shrinks as windows are reviewed", (t) => {
  const { root, db } = sandbox(t);
  const [a, b] = [path.join(root, "a"), path.join(root, "b")];
  conversation(db, "a1", a, 3, "2026-12-01T00:00:00Z");
  conversation(db, "a2", a, 1, "2026-12-03T00:00:00Z");
  conversation(db, "b1", b, 2, "2026-12-02T00:00:00Z");
  conversation(db, "g1", "", 1, "2026-11-01T00:00:00Z");

  const before = getDreamOverview(db);
  assert.equal(before.total_pending, 4);
  assert.deepEqual(before.scopes.map((scope) => scope.workspace), [a, b, ""]);
  assert.deepEqual(before.scopes[0], {
    workspace: a, pending_conversations: 2, pending_messages: 4, subsessions: 0,
    oldest_updated: "2026-12-01T00:00:00Z", newest_updated: "2026-12-03T00:00:00Z",
  });

  const { candidates } = getDreamCandidates(db, { workspace: a, maxMessages: 2 });
  markDreamed(db, { workspace: a, receipts: candidates.map(({ receipt }) => receipt) });
  const after = getDreamOverview(db).scopes.find((scope) => scope.workspace === a);
  assert.equal(after.pending_conversations, 1);
  assert.equal(after.pending_messages, 1);
});

test("deleting a note keeps a restorable backup that sync and indexes ignore", (t) => {
  const { root, db, notesDir } = sandbox(t);
  const workspace = path.join(root, "app");
  const { note: saved } = upsertMemory(db, note({ workspace, notesDir }));
  const original = fs.readFileSync(saved.filePath, "utf8");

  const { deleted, backupPath } = deleteMemory(db, saved.id, { notesDir });
  assert.equal(deleted, true);
  assert.equal(fs.readFileSync(backupPath, "utf8"), original);
  assert.equal(syncNotesFromDisk(db, { notesDir }).scanned, 0);
  assert.equal(readMemory(db, saved.id, { notesDir }), null);

  fs.renameSync(backupPath, saved.filePath);
  syncNotesFromDisk(db, { notesDir });
  assert.equal(readMemory(db, saved.id, { notesDir }).content, "body");
});

test("a failed backup leaves the note in place", (t) => {
  const { db, notesDir } = sandbox(t);
  const { note: saved } = upsertMemory(db, note({ scope: "global", notesDir }));
  fs.writeFileSync(path.join(notesDir, ".trash"), "not a folder");
  assert.throws(() => deleteMemory(db, saved.id, { notesDir }));
  assert.ok(fs.existsSync(saved.filePath));
  assert.ok(readMemory(db, saved.id, { notesDir }));
});
