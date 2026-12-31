# Moomie Bot

Discord + Teams bot for the Redmond Tech Orchestra. Manages project tracking, automates website maintenance using AI agents, generates activity digests, and handles reminders.

For how this bot fits into the broader orchestra infrastructure (server, nginx,
backups, deploy flows, request diagrams), see the
[infra repo](https://github.com/Redmond-Tech-Orchestra/infra).

## Commands

| Command | Description |
|---------|-------------|
| `/board [event]` | Consolidated action board — open items, overdue, by event or opted-in channel swimlane. Uses AI to merge duplicates and group related tasks |
| `/events` | List upcoming events with T-minus countdowns |
| `/concert-status [concert]` | Private, read-only card of overdue, active, and upcoming deliverables from the GitHub Concert Planning board |
| `/digest [window]` | AI-generated summary of recent server activity (default: 1 week) |
| `/website <task>` | Creates a GitHub issue, triggers AI agent to code changes, opens a PR |
| `/remind <text>` | Natural language reminder — supports `@user`, `#channel`, relative/absolute times |
| `/music [link]` | Get or set the shared sheet music folder link |
| `/memory [forget <id> \| edit <id> <text>]` | View Moomie's shared notes; admins can forget or correct them |

## Automatic Features

**Conversation Watcher** — Monitors all text channels. After 2 hours of silence, extracts action items, detects completions, and nudges stalled discussions via the configured LLM (OpenAI; models fixed in `src/config.ts`). Tracks items immediately and posts a short note with their IDs, in a thread on the source message that mentions the owner when it can. People correct it by replying in plain language. Includes insert-time dedup; the note names the existing item a duplicate matched.

**Event Watcher** — Auto-detects new channels in the "Performances" category, parses event names/dates, and tracks each performance channel as its own board swimlane. Categories listed in `TRACKER_SWIMLANE_CATEGORY_IDS` are tracked as aggregate ongoing swimlanes; by default these are Logistics, Marketing, Technology, and Librarians. `TRACKER_IGNORED_CHANNEL_IDS` excludes channels such as moomie-thinking and bots from category-lane attribution. Archives events when channels move to "Archived."

**Tracker staleness:** Moomie never posts or DMs about stale items. Items with no activity for 14 days, or whose event has ended or been archived, show in a **Stale** section on `/board`. Ended events with unresolved items are listed after the active swimlanes, and `query_items` can filter by `stale`. Activity resets when someone writes `item #123`, discusses the item in a conversation the watcher processes, or replies in a tracking thread for that item alone. After an event's last day in Seattle, clearly day-of tasks such as group photos, parking passes, and day-of logistics are dismissed. These dismissals are logged without posting a message.

**Website Agent** — When `/website` is used, the full pipeline runs: issue creation → coding agent (Codex CLI) → branch + PR → user notification.

**Concert documents (optional)**: Moomie can list, search and read files in one SharePoint/OneDrive document library (setlists, run-of-show, rehearsal timings) through Microsoft Graph. Access is read-only, app-only and limited to the one site or library an admin grants. Files are fetched live on every question and never stored. Setup: [docs/onedrive-documents.md](docs/onedrive-documents.md).

**Who can use Moomie:** only the orchestra's Discord server (`DISCORD_GUILD_ID`). She answers messages, commands, buttons and menus in that server, and DMs from its members. Everything else is ignored, and she leaves any other server she is added to (only once she has confirmed she is in the orchestra's, so a wrong `DISCORD_GUILD_ID` can't make her leave it). Inside the server there are no further limits on chat tools: any member can read concert documents and ticket sales. In the [Discord Developer Portal](https://discord.com/developers/applications), keep **Bot > Public Bot** off and **Installation > User Install** unchecked so only server admins can add her. The Teams endpoint is only enabled when `TEAMS_APP_ID` and `TEAMS_APP_PASSWORD` are both set.

## Architecture

```
┌────────────────────────────────────────────────────────────┐
│  Adapters (src/adapters/)                                  │
│  ├── discord.ts       Input: slash commands, DMs           │
│  ├── teams.ts         Input: text commands, proactive msg  │
│  ├── notify.ts        Output: platform-routed notifications│
│  └── index.ts         Barrel — the ONLY export for features│
├────────────────────────────────────────────────────────────┤
│  Features (src/features/)                                  │
│  ├── tracker/         Event & action item tracking (AI)    │
│  ├── digest/          AI-powered activity summaries        │
│  ├── website/         AI agent pipeline                    │
│  ├── remind/          Timer-based reminders                │
│  └── music/           Sheet music link store               │
├────────────────────────────────────────────────────────────┤
│  Infrastructure                                            │
│  ├── webhook-server.ts   Express: GitHub webhooks + admin  │
│  ├── db.ts               SQLite (WAL mode, auto-migrate)   │
│  └── index.ts            Entry point + graceful shutdown    │
└────────────────────────────────────────────────────────────┘
```

**Key rule:** Features import platform I/O only through `src/adapters/index.ts`. Direct imports of `discord.js` or `botbuilder` from feature code are blocked by ESLint.

## Website Pipeline (end-to-end)

```
Discord/Teams user → /website "update spring concert program" + attaches PDF
    ↓
Bot saves attachment locally, creates GitHub issue with moomie-bot label
    ↓
GitHub webhook fires → bot verifies org membership
    ↓
Job runner: clone repo → create branch → copy attachments → spawn coding agent
    ↓
The agent makes changes inside the hardened container (see Security)
    ↓
Git commit + push → open PR (references issue with "Fixes #N")
    ↓
Bot pings user back on the SAME platform they initiated from
```

## Prerequisites

- Node.js 22+
- A Discord Application with bot token
- A GitHub App (recommended) or fine-grained PAT
- The Codex coding-agent CLI (`@openai/codex`, bundled as a dependency)
- Optional: Docker for containerized deployment

## Local Development

```bash
cp .env.example .env   # Each var documents where its value comes from
npm install
npm run deploy-commands   # Register slash commands with Discord (once)
npm run dev               # Starts bot with hot reload (tsx --watch)
```

For webhook testing, use [smee.io](https://smee.io) to proxy GitHub webhooks to localhost:

```bash
npx smee -u https://smee.io/YOUR_CHANNEL -t http://localhost:3000/webhook
```

## Docker

```bash
# Development (hot reload, source mounted)
docker compose --profile dev up bot-dev

# Production
docker compose up -d bot
```

## Deployment

```bash
npm run deploy          # Syncs files to server, rebuilds Docker container
```

The CI workflow (`.github/workflows/ci.yml`) runs build, lint and tests on every
pull request and checks that the Docker image builds. The deploy workflow runs
the same checks first and only deploys if they pass.

The GitHub Action builds the production image on a GitHub-hosted runner, pushes
it to GHCR tagged with the commit SHA, then deploys that exact image to the
server. It passes a short-lived `GITHUB_TOKEN` to the server for the pull and
removes the temporary Docker credentials afterward. No registry credential is
persisted on the host. The server no longer needs to build images for the
automated deployment.

Slash commands are registered automatically when the container starts, and only when their
definitions changed since the last successful registration (a hash is kept in the data volume as
`registered-commands.sha256`). To force a re-registration, e.g. after editing commands in the Discord
developer portal, set `FORCE_DEPLOY_COMMANDS=1` or run `npm run deploy-commands -- --force`.

The shared deploy script pulls the prebuilt image before draining, waits for
coding jobs and chat turns, tags the running image as
`moomie-bot-bot:rollback`, recreates the container, and restores that image
automatically if the health check fails. Manual deployments through
`deploy.ps1` still build on the server and therefore need sufficient disk space.
The deployment refuses to start a pull when Docker has less than 5 GiB free,
or a manual local build when it has less than 8 GiB free. It removes the
temporary rollback image after a successful health check; Docker manages its
build cache separately.

After deploying a Node security update, verify the running version with
`docker exec moomie-bot node --version`.

Production lives at `/opt/moomie-bot` on `schemes.me`. The nginx vhost,
TLS, daily backup cron, and broader server config are tracked in the
[infra repo](https://github.com/Redmond-Tech-Orchestra/infra).

## Environment variables

The canonical list — with "where to get this value" notes for every secret —
is [`.env.example`](.env.example). Non-secret defaults (Discord IDs, GitHub
repo names, port, etc.) live in [`src/config.ts`](src/config.ts) and only need
to be set in `.env` if you want to override them for local dev.

### Workspace and cache retention

`/app/data` and `/app/uploads` are persistent named volumes and are never
examined or deleted by storage maintenance. `/app/workspace`, npm cache,
Playwright browsers, and allowlisted Codex temporary caches are
rebuildable container storage. Maintenance runs before repository warmup and
every six hours; failures are logged and do not stop the bot.

The default warmed repository checkout is always retained. A usage marker is
updated around warmup and every coding job. Inactive `node_modules` and `dist`
directories are pruned before whole Git checkouts. Active workspace leases are
reference-counted; while any coding agent is active its checkout is excluded
and all shared tool-cache cleanup is skipped. Python scratch directories have
their own prefix-limited crash reaper in `src/features/sandbox/python-runner.ts`.

| Variable | Default | Meaning |
| --- | ---: | --- |
| `STORAGE_MAINTENANCE_ENABLED` | `true` | Set to `false` to disable automatic deletion |
| `STORAGE_MAINTENANCE_INTERVAL_HOURS` | `6` | Interval between bounded maintenance passes |
| `WORKSPACE_MAX_GB` | `3` | Total workspace budget |
| `WORKSPACE_RETENTION_DAYS` | `30` | Age before an inactive, non-default checkout is removed |
| `REBUILDABLE_RETENTION_DAYS` | `7` | Age before inactive `node_modules`/`dist` are removed |
| `TOOL_CACHE_MAX_GB` | `2` | Shared budget across managed tool-cache roots |
| `TOOL_CACHE_RETENTION_DAYS` | `30` | Maximum age of managed cache entries |

`npm run storage:dry-run` reports candidate paths and estimated bytes without
deleting anything. It deliberately has no apply option: live deletion runs in
the bot process, where active workspace leases are authoritative.

### Production storage rollout

Run these from `/opt/moomie-bot` on `schemes.me`. Do not display `.env` or key
contents.

```bash
# 1. Back up host config and persistent data metadata/content.
stamp=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "backups/storage-rollout-$stamp"
cp -a docker-compose.yml Dockerfile .env "backups/storage-rollout-$stamp/"
docker exec moomie-bot node -e "const D=require('better-sqlite3');new D('/app/data/moomie.db',{readonly:true}).backup('/app/data/pre-storage-rollout-$stamp.db').then(()=>process.exit(0),()=>process.exit(1))"
docker volume inspect moomie-bot_bot-data moomie-bot_bot-uploads > "backups/storage-rollout-$stamp/volume-inspect.json"

# 2. Build without replacing the running container, then copy only the
# dry-run program into that container so it can inspect the current layer.
docker inspect --format '{{.Image}}' moomie-bot | xargs -I{} docker tag {} moomie-bot-bot:rollback
docker compose build bot
candidate=$(docker create moomie-bot-bot:latest)
mkdir -p /tmp/moomie-maintenance/features/coding
docker cp "$candidate:/app/dist/storage-maintenance-command.js" /tmp/moomie-maintenance/
docker cp "$candidate:/app/dist/features/coding/storage-maintenance.js" /tmp/moomie-maintenance/features/coding/
docker rm "$candidate"
docker cp /tmp/moomie-maintenance/. moomie-bot:/app/.maintenance-preview/
docker exec moomie-bot node /app/.maintenance-preview/storage-maintenance-command.js
```

Review that output before continuing. It must not include `/app/data`,
`/app/uploads`, or the warmed default checkout itself. The copied dry-run
process cannot see the bot process's in-memory active leases, so an active
checkout may appear as an estimate; actual in-process cleanup excludes it.

```bash
# 3. Drain, swap, and wait for the scripted health check/automatic rollback.
bash scripts/safe-deploy.sh

# 4. Smoke-check runtime, persistence, and disk use.
curl -fsS http://localhost:3000/health
curl -fsS http://localhost:3000/status
docker inspect moomie-bot --format '{{.State.Health.Status}} {{.RestartCount}}'
docker exec moomie-bot test -s /app/data/moomie.db
docker exec moomie-bot test -d /app/uploads
docker inspect --size moomie-bot --format 'writable={{.SizeRw}} rootfs={{.SizeRootFs}}'
docker system df
df -h /
rm -rf /tmp/moomie-maintenance
```

If a later smoke check fails after the temporary rollback image was removed,
check out the prior Git revision and run the normal guarded deployment again:

```bash
git log --oneline -5
git checkout <prior-commit>
bash scripts/safe-deploy.sh
curl -fsS http://localhost:3000/health
```

The previous writable layer is disposable and is not restored by image
rollback. Database and uploads remain in their named volumes. Restore the
timestamped SQLite backup only if an explicit database verification fails, and
return the checkout to the intended branch after recovery.

## Webhook Setup

1. GitHub repo → Settings → Webhooks → Add webhook
2. Payload URL: `https://your-host:3000/webhook`
3. Content type: `application/json`
4. Secret: match `GITHUB_WEBHOOK_SECRET`
5. Events: **Issues**, **Pull requests**

The bot triggers on the `moomie-bot` label being added to an issue. Only org members can trigger the agent.

To resolve a tracker item when a PR merges into the default branch of an organization repository, put `tracker item #123` in the PR title or body. Bare `#123` is a GitHub reference and does not resolve a tracker item. This only applies to signed merge webhooks received after deployment; it does not scan past PRs.

## Memory and Concert Sync

**Memory.** Moomie keeps a small shared scratchpad of org facts in SQLite
(`memory_notes`), capped at 6 KB total and 600 bytes per note, and injected into
every chat turn. Chat tools `remember` (with `replaces` to condense when full)
and `forget` manage it. Notes that look like secrets (door codes, passwords,
passcodes, PINs, tokens) are refused. Anyone can run `/memory` to view the
notes; owners of the `MEMORY_ADMIN_ROLE` role (defaults to `WEB_APPROVER_ROLE`)
can run `/memory forget <id>` or `/memory edit <id> <text>`.

**Concert knowledge.** The website's `src/content/concerts.json` and
`venues.json` are the source of truth for concert details. Concert dates come
from `performances` (Pacific-offset ISO start times or `YYYY-MM-DD` for dates
without a published time), with legacy `dateDisplay` and `date` as fallbacks.
Chat reads them through the `get_concerts` tool. When a website PR that changes
either file is merged (`pull_request` closed webhook), Moomie diffs the content
before and after the merge and, for each changed concert:

1. Writes a managed details block into the matching issue in the
   `ROADMAP_REPO` repo (default `Roadmap`) and sets the issue's **End Date** in
   org project `ROADMAP_PROJECT_NUMBER` (default `1`, "Concert Schedule") to
   the last show date. The issue is matched by a previous link or marker, else
   by a unique `M/D` mention of a show date (for example `4/1`).
2. Posts, pins, and later edits a summary message in the concert's
   performance channel (the tracker event whose dates cover a show).

It then comments a report on the merged PR. Concerts with `"status":
"tentative"` skip the Roadmap and only get the channel summary. Discord
scheduled events are not synced; the orchestra tracks concerts through the
channel list instead. Set `CONCERT_SYNC_ENABLED=false` to turn the sync off.
Edits pushed straight to the website's `main` without a PR are not synced.

The website is the only source: edits made directly in the Roadmap are not
read back. Moomie only rewrites the managed block between its
`<!-- moomie:concert-sync -->` markers and the End Date field, so other issue
text and project fields are left alone, but a manual date or venue change in
the Roadmap is replaced the next time that concert changes on the website.

Permissions an admin must grant (each step reports a clear failure otherwise):

- GitHub App: **Organization projects: Read and write** for the End Date field
  (issues and contents write are already granted). Set
  `ROADMAP_PROJECT_NUMBER=` (empty) to skip project updates instead. No project
  webhook events are needed.
- Discord bot role: **Pin Messages** (or Manage Messages) in performance
  channels.

### Daily ticket sales cards

Run `/sales-card` in the orchestra Discord concert channel. Moomie privately
suggests dates from Eventbrite and the local archive. If the match is unclear,
choose the concert or dates from the menu. Select **Confirm** to post and pin
the card without a notification or mentions. Only confirmed dates on enabled
cards refresh around 8:00 a.m. Pacific, or at startup if that day's run is missing.
The card shows sold and capacity by tier, gross, 1-day and 7-day registrations,
the `/sales-report` projection, and a 30-day sales chart. A slowdown is noted
on the card only. The last update after the concert is marked final.

Draft dates show **Not on sale yet** until published. An already-ended concert
gets a one-time final snapshot. `/sales-card mode:off` stops updates and
leaves the pin in place. Scheduled
updates only edit the existing message. If the card is deleted, run
`/sales-card` and confirm the dates again. If Moomie lacks **Pin Messages**,
it tells you and keeps updating the unpinned card.

### Concert Planning board

Concert deliverables live on the GitHub org project **Concert Planning**
(`PLANNING_PROJECT_NUMBER`, default `2`): one issue per deliverable in the
`planning` repo, with the org issue fields `Team`, `Start date`, and
`Target date`, and the concert as its milestone. Moomie reads those values from
the issue and `Status` from the board. See the planning repo's README for how
deliverables are created:

- `/concert-status [concert]` shows a card, visible only to the person who ran
  it, with **Overdue** (Target date has passed),
  **Active** (In Progress, or Start date has arrived) and **Upcoming** (starts or is
  due in the next 14 days) deliverables, with team, assignees and due date.
  Closed and Done items are left out, and so are the concerts' Roadmap parent
  issues. The concert option autocompletes from milestones with open work.
- Chat uses `get_planning_board` to answer questions like "what's overdue for
  Pathétique?" or "what is Marketing working on?".

The board and Moomie's tracker are separate. The board holds the deliverables
the team plans around. The tracker (`/board`, `query_items`) holds smaller
follow-ups and commitments picked up from Discord, such as "ask the printer
about Friday pickup". Moomie never closes, assigns or reschedules planning
issues, and closing a tracker item doesn't touch the board.

Permissions: the GitHub App needs **Organization projects: Read** (already
covered by Read and write) and must be installed on the `planning` repo.
Otherwise `/concert-status` says it can't read the board, and items from repos
it can't see are counted as hidden. Set `PLANNING_PROJECT_NUMBER=` (empty) to
turn this off.

## Admin

Queue health is available locally:

```bash
curl http://localhost:3000/status
```

To discard waiting jobs without interrupting the active job, set `BOT_PID` to
the bot's PID (not an agent CLI PID) and send:

```bash
kill -USR1 "$BOT_PID"
```

If `/status` shows `queue.pauseReason`, the queue is holding a workspace for
cleanup or could not verify that it is safe. `SIGUSR1` leaves waiting jobs
intact while the queue is paused. If it reports that operator recovery is
required, inspect the logs and stop the entire bot container before repairing
or replacing its coding checkout. Verify no processes are using the checkout
before restarting the bot. Queued rows survive the restart; the timed-out job
is failed and will not be automatically retried. Check GitHub for changes
that may already have been pushed before retrying.

### MCP observability endpoint

`/mcp` serves the `moomie-observer` MCP tools (logs, audit log, items, events,
stats). Remote access is limited to org admins: interactive clients sign in
with GitHub and receive moomie-issued tokens, and headless agents use a
fine-grained PAT; direct loopback calls are allowed. Logs,
audit rows and MCP output are scrubbed of credentials (`src/redact.ts`). See
[docs/mcp-auth.md](docs/mcp-auth.md) for setup and client configuration.

## Queue System

- Max 5 jobs queued at a time
- 35-minute deadline per job; the next job waits for shutdown and workspace recovery
- 5-minute agent idle timeout and 30-minute agent runtime cap
- Jobs waiting >1 hour are auto-discarded
- Attachments cleaned up after every job (success or failure)
- `GET /status` to check queue health and any workspace pause

The Linux coding runner uses Python 3 to supervise Git, npm and the Codex
CLI. The container includes it. Outside Linux, a cancellation without
process-tree confirmation pauses the queue rather than risking checkout reuse.

## Security

- **Webhook signatures** — HMAC-SHA256 timing-safe verification
- **Org membership gate** — Only org members can trigger the AI agent
- **Agent containment** — In production the Codex CLI runs with `CODEX_SANDBOX=danger-full-access` inside the bot container, which runs as non-root with all capabilities dropped and `no-new-privileges`; the container is the boundary. Outside Docker, Codex's own `workspace-write` sandbox applies by default
- **No shell injection** — Git and agent commands are launched with argument arrays, without a shell
- **Adapter isolation** — ESLint prevents features from bypassing platform abstractions

## Project Structure

```
src/
├── adapters/       Platform I/O (Discord, Teams, notifications)
├── commands/       Slash command definitions + registry
├── features/       Business logic
│   ├── tracker/    Event detection, conversation watcher, action board
│   ├── digest/     AI activity summaries
│   ├── website/    AI coding agent pipeline
│   │   └── agents/ Pluggable AI agent implementations
│   ├── remind/     Timer-based reminders
│   └── music/      Sheet music link store
├── prompts/        LLM prompt templates (.md) + loader
├── index.ts        Entry point
├── webhook-server.ts   Express server + GitHub webhooks
├── db.ts           SQLite + migrations
└── types.ts        Shared interfaces
```

Features never import platform libraries directly — they go through `src/adapters/index.ts`.

## Adding a New Command

1. Create a slash command definition in `src/commands/mycommand.ts`:

```ts
import { SlashCommandBuilder } from 'discord.js';
export const data = new SlashCommandBuilder()
  .setName('mycommand')
  .setDescription('Does something')
  .addStringOption(opt => opt.setName('text').setDescription('Input').setRequired(true));
```

2. Create a feature handler in `src/features/myfeature/handle-command.ts`:

```ts
import type { CommandContext } from '../../types.js';

export const name = 'mycommand';
export const description = 'Does something';

export async function execute(ctx: CommandContext, args: string): Promise<void> {
  await ctx.reply(`You said: ${args}`);
}
```

3. Register in `src/commands/command-registry.ts`
4. Deploy. The new command is registered with Discord on the next container start (locally, run `npm run deploy-commands`)

## Adding a New Platform

1. Create `src/adapters/newplatform.ts` with message handling
2. Build a `CommandContext` with `platform: 'newplatform'` (add to union type in `types.ts`)
3. Add a case to the `switch` in `src/adapters/notify.ts`
4. TypeScript's exhaustiveness check will catch any missed cases

## Data Persistence

SQLite database lives in `./data/moomie.db` (or Docker volume `bot-data`).

```bash
# Backup from container
docker cp moomie-bot:/app/data/moomie.db ./backup.db
```

Tables auto-create via the migration system in `src/db.ts`. Delete the DB file to reset.

## Backups

Production runs [`backup.sh`](backup.sh) daily at 11:00 UTC via cron (the
entry is tracked in [`infra/cron/peter`](https://github.com/Redmond-Tech-Orchestra/infra/blob/main/cron/peter)).
Retention is tiered:

- **Daily** — last 7 days
- **Weekly** — last 5 weeks
- **Monthly** — last 12 months

Backups land in `/opt/moomie-bot/backups/`. To restore, stop the container,
copy the chosen `.db` file over `data/moomie.db`, and start the container.
