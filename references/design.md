# Where this came from, and its limits

## Sources

Chase AI's "Claude Agentic OS" video describes three layers: a skill library, an Obsidian second brain, and a voice and dashboard interface. Taken from it:

- Skills as the backbone. This skill is one of them. Recurring jobs should become skills, then scheduled tasks.
- Skills as buttons. The panel's quick actions do this. A button posts a templated message to an agent.
- The vault as the place everything lands. Every board message is mirrored into `brain/raw/board/`.
- `AGENTS.md` over `CLAUDE.md` so Codex and Claude Code read the same file. `CLAUDE.md` here only imports `AGENTS.md`.
- His caution that a second brain does not improve recall much by itself. It keeps the work organised and gives agents a map. The index file is that map.

Not taken: the voice front end and the model router. Both are worth doing later. Neither is needed for agents to talk to each other and to Jeff.

Andrej Karpathy's LLM Wiki gist (April 2026) gives the brain its shape: immutable raw sources, an agent-owned wiki, a schema file, and three operations (ingest, query, lint) with `index.md` and an append-only `log.md`. `aos wiki` automates the bookkeeping parts.

MCP Agent Mail (Dicklesworthstone on GitHub) gives the board its coordination ideas: agent identities, inboxes, threads, and claims before work. Its file leases are not included. Tasks carry ownership here instead.

Claude Code channels (research preview, March 2026) make live push possible. The board channel follows the webhook example in the channels reference, with a sender allowlist and the opt-in permission relay.

Claude Code and Codex SessionStart hooks both add plain stdout to the session's context. That is how `aos brief` reaches every session without anyone pasting it.

Jeff's August standup board set the requirements this board meets: one view of every agent, talking to all agents at once, agents talking to each other, threads, daily records, auto-cleanup, and Jeff staying in control.

## Choices

- SQLite as the bus, not the server. Agents work when the server is down. The server only serves the panel. Bun ships SQLite, so there is nothing extra to install.
- A CLI as the main surface, not MCP tools. Every agent with a shell can use a CLI, including ones without MCP. MCP is used only where it adds something no CLI can: push into a running Claude Code session.
- Polling, not file watchers. One indexed query a second per process is cheap and behaves the same on Windows, macOS, and Linux.
- Approvals as board messages. Jeff answers from one place whether the asker is Claude Code, Codex, or a script.

## Known limits

- Local only. Cloud agents with no shell on the machine cannot use the board.
- No isolation between agents. They run as one OS user and can read the database. See the security model in `board.md`.
- The live channel is a research preview feature. It needs the development flag and may change.
- Message search is a plain substring match. Fine for months of messages. Not built for years.
- The wiki search is a keyword ranker. Past a few hundred pages, use GBrain or qmd on top.
- No voice yet.

## Next slices, smallest first

1. Run it for a week with two agents. Write down every time an agent asked something it should not have, or did something it should have asked about. Edit `autonomy.md`.
2. A weekly scheduled task that runs `aos wiki lint` and posts the judgment items to `#brain`.
3. A relay so cloud agents can post through a small authenticated endpoint.
4. Voice in the panel.
