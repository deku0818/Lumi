# Lumi

[![Python 3.12+](https://img.shields.io/badge/python-3.12+-blue.svg)](https://www.python.org/downloads/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.3.13-orange.svg)](CHANGELOG.md)
[![LangGraph](https://img.shields.io/badge/LangGraph-powered-purple.svg)](https://langchain-ai.github.io/langgraph/)
[![Electron](https://img.shields.io/badge/Desktop-Electron-2ea6ff.svg)](https://www.electronjs.org/)

[简体中文](README.md) | **English**

**An open-source AI coworker.** Talk to it in a desktop app, or just @ it inside Feishu (Lark) — and actually hand off your daily work to get done.

It's more than chat: it has memory, uses tools, runs scheduled jobs, reads your files, and can follow up when new Feishu Minutes are ready. Built for everyone, not just programmers.

<p align="center">
  <img src="docs/images/project-home.png" width="860" alt="Lumi project home">
</p>

---

## What it can do for you

No code required — just tell it what you need:

- 📝 **"Pull together this week's meeting notes and draft me a status report."**
- 📄 **"For this PDF contract, list the key terms and the risk points."**
- 💰 **"Log this taxi receipt into the expense spreadsheet — double-check the amount and date."**
- 📚 **"Read this paper and give me study notes with the key takeaways."**
- ✈️ **"Plan a 7-day Japan trip for next month, day by day."**
- ⏰ **"Every Friday before I leave, remind me to submit my report and summarize the week's progress."**

It remembers your preferences and project context ([persistent memory](docs/guides/memory.md)), can split complex tasks across [sub-agents](docs/guides/agents.md) running in parallel, and can run [on a schedule](docs/guides/cron.md) in the background.

## Use it right inside Feishu

No tool-switching — add Lumi to Feishu (Lark) and it's a coworker in your chats, always on call. DM it, or @ it in a group; send text, images, and files. See the [Feishu setup guide](docs/guides/feishu.md).

### ✨ Follow up when meeting transcripts are ready

Turn on "Meeting Minutes" and complete user authorization. When a recording or cloud-recorded meeting produces new Minutes, Lumi follows up in your DM with the bot and asks what to do next. You can request a transcript, meeting notes or follow-up tasks. See the [Feishu guide](docs/guides/feishu.md).

### And more

- **Collaborate by @-ing it in groups** — replies only when @-mentioned by default (or set it to answer everything); reads images directly, and auto-downloads and reads files (PDF / code / text).
- **Slash commands** — `/help` `/stop` `/clear` `/compact` and more, plus your project's own skill commands (like `/commit`).
- **Daily memory upkeep** — on schedule, it distills memory and compacts history for sessions with new messages, so long-running group chats don't grow forever.
- **Scan to connect + one-stop setup check** — scan with Feishu in the desktop app to create (or pick) the bot app, with credentials, permissions, event subscription and version release set up for you; the check tells you which step failed, and a second scan grants any missing permissions.

> 🚧 **More channels coming.** Feishu is Lumi's first IM channel, and the channel layer is designed to be pluggable — Telegram, WeChat, Slack and others are on the roadmap. Which one should come first? Let us know in [Issues](https://github.com/deku0818/Lumi/issues).

## Why Lumi

- **For everyone** — reading notes, travel plans, status reports, expenses, household budgets… no code needed; customize each project with prompts, skills, and sub-agents.
- **Two ways in, one brain** — the desktop app for focused deep work, Feishu for quick hand-offs; same backend, same memory and config.
- **Your data stays on your machine** — open source, [MIT-licensed](LICENSE), runs locally; model keys and conversations live on your own machine. Self-hosted remote deployment is supported too.
- **Extensible** — [skills](docs/guides/slash-commands.md), [sub-agents](docs/guides/agents.md), the [MCP protocol](https://modelcontextprotocol.io/), [scheduled jobs](docs/guides/cron.md), [multi-agent workflows](docs/architecture/workflow.md) — most of it extends by config, no code changes.
- **Model freedom** — OpenAI Chat / Responses, Anthropic, Gemini and compatible APIs, with per-model thinking levels, hot-swappable anytime.

<p align="center">
  <img src="docs/images/mcp.png" width="760" alt="Lumi MCP panel">
</p>

> Plug in external tools via MCP (Model Context Protocol): configured per machine and per "global / project" layer, over STDIO or HTTP, toggle and go.

## Quick start

For everyday use, download a desktop installer from [GitHub Releases](https://github.com/deku0818/Lumi/releases) and follow the [installation guide](docs/guides/install.md). The commands below are for source development.

Prerequisites: [uv](https://docs.astral.sh/uv/), Node.js (with npm), Python 3.12+ (uv installs it for you).

```bash
git clone https://github.com/deku0818/Lumi.git
cd Lumi
./dev.sh            # one shot: install backend/frontend deps → start vite + Electron + backend sidecar
```

`./dev.sh` runs `uv sync` for the backend and `npm install` for the frontend, and the Electron main process launches the backend for you — no separate startup needed.

**Configure a model**: on first launch, fill in your API key under "Settings → Models"; or pre-seed `~/.lumi/config.json`:

```json
{
  "env": {
    "LLM_MODEL_NAME": "gpt-4o",
    "OPENAI_API_KEY": "sk-xxx",
    "OPENAI_API_BASE": "https://api.openai.com/v1"
  }
}
```

Full config: [docs/guides/config.md](docs/guides/config.md); Feishu setup: [docs/guides/feishu.md](docs/guides/feishu.md).

## Core concepts

### Projects and three-layer config

Every chat must be bound to a project (working directory). Each project has its own config set (prompts / memory / schedules / skills / sub-agents), stacked in three layers where later layers override same-named entries:

```
built-in lumi/styles/  <  global layer ~/.lumi/  <  project layer <project>/.lumi/
```

Open a project and you land on its home: the input island on the left starts a chat right inside that project, and the five cards on the right (prompts / memory / schedules / skills / sub-agents) are exactly what the session loads — the project layer is editable. See the [built-in resource guide](docs/guides/styles.md).

### Permissions and approval

> ⚠️ **No sandbox**: tools act on the backend machine's real environment. The project directory selects configuration and resolves paths; it does not restrict file access.

- **Permission rules** ([guide](docs/guides/permissions.md)): loaded from user, shared project and local project files; the strictest match wins: Deny > Ask > Allow > Unmatched. Read-only tools and memory writes have no approval exemption.
- **Approval modes**: desktop defaults to `Auto` (AI approves or rejects each call). `Default` asks a human; `Accept Edits` allows unmatched file edits; `Privileged` rejects deny rules and allows everything else. Bash risk warnings do not block execution by themselves.

### Multiple machines / SSH

The desktop connects to a complete remote Lumi over native SSH. The new-chat project menu selects a machine and project, creates remote projects, or adds SSH hosts. Settings → Connections manages the same machines.

Host discovery reads SSH config including Include; system OpenSSH resolves users, ports, identities and jump hosts. Authentication supports key files, pasted keys, passwords and passphrases, with first-use fingerprint confirmation. Remote Lumi owns model calls, tools, conversations and files. The desktop prepares the environment and SSH data channel; service-address/token entry has been removed. The folder picker browses the target machine and accepts paths.

## Distribution / deployment

Build the desktop bundle with the local backend and remote bootstrap script. Remote hosts install the matching `lumi-harness` version from PyPI through uv:

    ./scripts/build-desktop.sh

Remote hosts support Linux (systemd user services with linger) and macOS (the logged-in user's launchd). Python 3 is required; uv prepares Python 3.12 and an isolated environment. No sudo or additional Lumi TCP port is needed. See the [SSH remote guide](docs/guides/deploy.md).

Remote data remains in the SSH user's `~/.lumi`. A resident process holds an instance lock and communicates through a private Unix socket and the SSH byte stream. Disconnecting leaves it running. Desktop and remote versions must match. Older remote releases are automatically upgraded; newer remote releases require a desktop update. Installation failure keeps the old service; a failed switch attempts to restore it. Restarting interrupts unfinished tasks. Version 0.2 service-address connections and automatic migration are no longer supported; existing services are never stopped automatically.

The [CLI](docs/guides/cli.md), Gateway RPC and file HTTP endpoints remain independent interfaces. Containers support standalone API deployments; see the [API guide](docs/guides/api.md).

## Built-in tools

| Tool | What it does |
|------|------|
| `read` / `write` / `edit` | Read (with line ranges) / write / precise string-replace editing |
| `bash` | Run shell commands and file searches (rg preferred, persistent session) |
| `ask` | Ask the user a question and wait for the answer |
| `cron` | Scheduled jobs (create / delete / pause / run) |
| `skill` | Invoke a custom skill |
| `agent_create` / `agent_list` / `agent_message` | Create, list and continue persistent sub-agents |
| `workflow` | Multi-agent orchestration (a deterministic Python script scheduling a fleet of sub-agents) |
| `background_task` | Manage background-running tasks (bash commands / sub-agents) |
| `artifacts` | Surface produced files as artifacts in the UI to view / preview (incl. in-window Office preview) |
| `vision` | Image understanding (tool mode) |

Tool descriptions live in each tool function's docstring; external tools are wired in via MCP.

## Documentation

[Documentation index](docs/README.md) · [Installation](docs/guides/install.md) · [CLI](docs/guides/cli.md) · [MCP](docs/guides/mcp.md) · [Backup and restore](docs/guides/backup.md)

| Topic | Link | · | Topic | Link |
|------|------|---|------|------|
| Full config | [config.md](docs/guides/config.md) | · | Feishu channel | [feishu.md](docs/guides/feishu.md) |
| Permissions | [permissions.md](docs/guides/permissions.md) | · | Scheduled jobs | [cron.md](docs/guides/cron.md) |
| Sub-agents | [agents.md](docs/guides/agents.md) | · | Slash commands / skills | [slash-commands.md](docs/guides/slash-commands.md) |
| Built-in resources | [styles.md](docs/guides/styles.md) | · | Persistent memory | [memory.md](docs/guides/memory.md) |
| Desktop architecture | [desktop.md](docs/architecture/desktop.md) | · | Multi-agent workflow | [workflow.md](docs/architecture/workflow.md) |
| Thinking management | [thinking.md](docs/architecture/thinking.md) | · | Context compaction | [compact.md](docs/architecture/compact.md) |

> Guide docs are currently written in Chinese.

## Development

```bash
uv sync --all-groups       # install dev dependencies
uv run pytest              # run tests
uv run ruff format .       # format code
uv run ruff check --fix .  # lint
```

## Tech stack

- [LangGraph](https://langchain-ai.github.io/langgraph/) + [LangChain](https://langchain.com/) — agent orchestration
- [FastAPI](https://fastapi.tiangolo.com/) — WebSocket / HTTP service
- [Electron](https://www.electronjs.org/) + React + TypeScript — desktop frontend
- [lark-oapi](https://github.com/larksuite/oapi-sdk-python) — Feishu long connection
- [APScheduler](https://apscheduler.readthedocs.io/) — job scheduling
- [MCP](https://modelcontextprotocol.io/) — Model Context Protocol integration
