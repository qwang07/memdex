# Connect hosts to Memdex

Run `memdex sync` to update conversation search for Antigravity, Codex, Claude Code, and Gemini CLI. Run `memdex mcp` to make recall and manual sync available over stdio. Use `memdex search "<query>" --source <source> --project <selector>` to check attribution. Pass an absolute workspace path, a complete project slug, or an exact directory name that identifies one workspace. Missing and ambiguous selectors return no matches. Hook-enabled hosts can use `memdex hook session-start --host <host>` to load a scoped memory index.

| Host | L3 input | SessionStart or recall |
| --- | --- | --- |
| Antigravity | Reads the configured brain directories and looks for workspace metadata in the sibling `conversations` directories. The existing `antigravity` Stop Hook imports the finished session. | Use the packaged `antigravity` SessionStart Hook and MCP configuration. |
| Codex | Reads `sessions` and `archived_sessions` within `CODEX_HOME`. The packaged `codex` Stop Hook imports the finished session. See the [Codex collector contract](codex-l3-collector.md). | Use the packaged `codex` SessionStart Hook (`memdex hook session-start --host codex`) and stdio MCP server (`memdex mcp`). Call `get_memory_index` with the current workspace when hooks are not enabled. |
| Claude Code | Reads top-level session JSONL under each project in `CLAUDE_CONFIG_DIR/projects`. The default config directory is `~/.claude`. The packaged `claude` Stop Hook imports the finished session. Use source `claude-code`. | Register `memdex hook session-start --host claude` and `memdex hook stop --host claude` as command hooks (or install the packaged plugin). Point a stdio MCP server at `memdex mcp`. |
| Gemini CLI | Reads `session-*.jsonl` and legacy `session-*.json` in `~/.gemini/tmp/<project>/chats`. `GEMINI_CLI_HOME` replaces the home directory. Use source `gemini-cli`. | Register `memdex hook session-start --host gemini` as a command hook. Point a stdio MCP server at `memdex mcp`. |

For a new or global Antigravity conversation, Memdex looks for `conversations/<session-id>.db` next to its brain directory. Memdex reads the database in read-only mode and checks the recorded session ID. Memdex uses the native workspace when the metadata identifies a single local workspace. Memdex falls back to transcript inference when the metadata is missing, unusable, or read-only SQLite is unavailable.

The Claude Code adapter uses the session filename for identity and the transcript's absolute `cwd` for workspace attribution. It follows the main parent chain where the transcript carries parent links. It skips nested subagent logs, metadata, and tool blocks. The format evidence is Anthropic's [session storage docs](https://code.claude.com/docs/en/agent-sdk/sessions) and [Agent SDK transcript reader](https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/sessions.py).

The Gemini CLI adapter uses `sessionId` for identity and the project directory's `.project_root` marker for workspace attribution. Sessions without a usable marker are global. It reads top-level chat records and applies rewinds and message patches before extracting user and assistant text. The format evidence is Gemini's [session docs](https://geminicli.com/docs/cli/session-management/), [recording source](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/services/chatRecordingService.ts), and [project registry](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/config/projectRegistry.ts).

## Fixture validation

Create a temporary `HOME` and `MEMDEX_HOME`. Point `MEMDEX_BRAIN_DIRS`, `MEMDEX_CODEX_DIRS`, `MEMDEX_CLAUDE_DIRS`, and `MEMDEX_GEMINI_DIRS` at the synthetic roots. Separate multiple roots with the platform path delimiter. An empty Codex, Claude Code, or Gemini CLI override disables discovery for that source. Set the Antigravity override to an existing empty directory to leave it out of a test.

Run `npm test` and `node tests/acceptance/codex-l3.mjs` inside that environment. These checks cover synthetic host formats. Compatibility with installed hosts requires separate verification.
