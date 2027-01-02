# Noia: Scientific Agent Lab

Published by [Starchild Innovations](https://starchildinnovations.com).

Multi-agent AI discussion platform for scientific research. Three specialized agents (Research Synthesizer, Skeptical Reviewer, Innovation Strategist) debate topics across structured rounds, producing a 10-section synthesis report.

## Quick Start

Needs Node.js 22.13 or later (Node 23 is not supported by the build and test tools; 24 works) and an OpenAI or Anthropic API key (set `LLM_PROVIDER=anthropic` for Anthropic).

```bash
# 1. Get the code and install dependencies
git clone https://github.com/starchild-innovations/Noia.git
cd Noia
npm install

# 2. Configure environment
cp .env.example .env        # Windows (cmd/PowerShell): copy .env.example .env
# Edit .env - set OPENAI_API_KEY, or LLM_PROVIDER=anthropic and ANTHROPIC_API_KEY

# 3. Build the web interface
npm run build

# 4. Start server
npm start

# 5. Open browser
# http://localhost:3000
```

### Updating

Stop Noia, then in its folder run:

```bash
git pull
npm ci
npm run build        # the web page is built, so without this you keep the old one
npm start
```

Your runs, agents and settings are kept. If the page was built from another version, Noia says so when it starts. With Docker: `git pull`, then `docker compose up -d --build`.

### Development

```bash
npm run dev          # Start backend server
npm run dev:client   # Start Vite dev server (port 5173, proxies /api to 3000)
npm test             # Run all tests
npm run build        # Build frontend for production
```

## Architecture

```
server.js                          Express entry point
src/
  config/index.js                  Environment configuration
  middleware/
    auth.js                        API key authentication (opt-in)
    requestId.js                   X-Request-Id tracing
    localGuard.js                  Host check and cross-site write refusal
  routes/api.js                    REST API (30+ endpoints)
  orchestrator/
    discussionOrchestrator.js      Core multi-round discussion logic
    runManager.js                  Active run lifecycle management
  services/
    openaiService.js               OpenAI LLM integration
    anthropicService.js            Anthropic Claude integration
    llmFactory.js                  LLM provider factory
    embeddingService.js            Vector embeddings & similarity search
    memoryIndex.js                 Recall index for agent memory
    researchService.js             Tavily web search integration
    documentService.js             PDF/text document ingestion
    snapshotService.js             Agent state snapshots & rollback
    memoryPruner.js                Agent memory summarization
    costCalculator.js              Token cost tracking (OpenAI and Anthropic models)
    safety.js                      Medical topic detection & disclaimers
    outputValidator.js             Structured output enforcement
    exportBuilder.js               Markdown/HTML report export
    claimExtractor.js              Claim extraction from discussions
    graphBuilder.js                Argument graph construction
  storage/
    index.js                       Storage backend factory
    fileStore.js                   File-based storage (default)
    sqliteStore.js                 SQLite storage (optional)
    bootstrap.js                   Data directory initialization
  agents/
    registry.js                    Agent registry & management
    promptComposer.js              Prompt templates
  utils/
    logger.js                      Structured JSON logging with rotation
    errors.js                      AppError class
client/                            Svelte 5 frontend (20 components)
```

## Features

- **Multi-agent debate** - Parallel agent execution across structured rounds (initial positions, cross-critique, convergence)
- **Streaming output** - Real-time progress over Server-Sent Events (SSE)
- **Dual LLM provider** - OpenAI or Anthropic, with per-agent model overrides. An agent set to the other provider's model (a `claude-` model while Noia uses OpenAI, or a `gpt-` one with Anthropic) is refused before a discussion starts. This is not checked when you set `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` for that provider.
- **Web research** - background research from Tavily (when `TAVILY_API_KEY` is set) and optional agent web search through your provider. The pages they bring in are saved with the run and listed in its exports. If Tavily fails, the discussion goes on without background research and the page says why.
- **Document ingestion** - PDF and text file upload, arXiv paper import (through the API; there is no screen for it yet). A run uses the documents listed in its `settings.documentIds`: the five passages of each that are most related to the topic (a passage is at most 1,000 characters; with ten documents or more, each gets an equal share of 48,000), or, for one imported without an OpenAI key, its beginning (8,000 characters shared between a run's documents).
- **Custom agents** - An agent you create joins every later discussion, in every round before the final report, and its replies are billed like the others'. Delete it under Agent Memory on the page to stop that.
- **Agent memory** - Each run adds a few lines to what an agent already remembers. Deleting the run leaves those lines in the memory, where later runs can use them; edit the memory to remove them. With an OpenAI key, an agent is given the five passages most related to the topic; without one, or while an edit is still being indexed, it gets its whole memory. When a memory grows past 30 sections, the older ones are summarized, after a snapshot is saved.
- **Interactive mode** - Pause between rounds for user guidance. What you write goes to the agents in the next round, or to the coordinator when the next round is the final report, and is saved with that round and shown in the exports.
- **Run management** - Branch from any round but the last, compare runs side-by-side, search all saved runs by title, topic or ID
- **Evaluation** - Claim extraction, argument graph visualization, consensus metrics. A score that could not be worked out reads "not measured", with the reason when a model call failed or was cut off. The scores use at most 50 claims; when a discussion has more, they are taken evenly from all rounds and the page says how many were used.
- **Export** - Markdown and HTML report export
- **Cost tracking** - Token counting and cost estimates for the model calls in a run that return text (debate, summaries, title, memory updates and evaluation), for the OpenAI and Anthropic models it supports. A call that fails or comes back with no text is not counted, though the provider may bill it. An evaluation re-run through `POST /api/runs/:runId/evaluate` is added to the run's tokens too. An agent or coordinator with its own model setting is costed at that model's price; a model with no price on record is named in the cost line as not priced (for example "~$0.22 + gpt-5 tokens not priced") rather than counted at $0. Provider web-search fees, OpenAI embedding calls (memory recall and document search) and occasional automatic memory pruning are not included. Prompt-cache prices and OpenAI's higher rate for prompts over 272,000 tokens are not applied. The estimate shown before a run is a rough guess: it assumes replies of about 800 tokens and short agent memories, and prices every call at the run's own model. It does not count a model's thinking (billed as output), web research, imported documents or your guidance, so a run with those costs more.
- **Usage dashboard** - Aggregated token/cost analytics by model, day (the last 30 days, in UTC), and run
- **Medical safety** - Automatic keyword detection and disclaimer injection
- **Templates** - Save, reuse, and share discussion configurations with other users
- **Annotations** - Add notes to any agent response
- **Multi-user isolation** - Run ownership, document/template ownership; creating, editing or deleting an agent is admin-only. The agents are shared: every user's runs add lines to the agents' memory, and later runs by any user read it.

## Agent Roles

1. **Research Synthesizer** - Maps established background, terminology, current approaches
2. **Skeptical Reviewer** - Stress-tests claims, exposes weak evidence, identifies risk
3. **Innovation Strategist** - Proposes inventive, testable hypotheses and experiments
4. **Coordinator** - Enforces round structure and produces final 10-section synthesis

## Round Flow

Default is 4 rounds (configurable 2-8):

- Round 1: Initial positions
- Round 2: Cross-critique
- Rounds 3..N-1: Convergence
- Round N: Final synthesis by coordinator

From round 4 on, the agents get a summary of the older rounds and only the round just before in full. Each summary is one more model call, so runs of 2 to 4 rounds have none.

With custom stages, give one per round. The last must be named `final-synthesis`, because the final report is written there; other names are refused.

## Final Report Structure

1. Topic
2. Executive Summary
3. Known / Established Points
4. Most Promising Hypotheses
5. Major Objections / Risks
6. Proposed Experiments or Validation Steps
7. Unresolved Disagreements
8. Confidence / Uncertainty Summary
9. Suggested Next Research Directions
10. Safety Note / Disclaimer

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/health` | Health check with metrics (uptime, memory, active runs). With `REQUIRE_AUTH=true` it needs no key and returns only the status and time. |
| POST | `/api/discussions` | Create new discussion |
| GET | `/api/discussions/active` | List the IDs of runs still running, newest first |
| DELETE | `/api/discussions/:runId` | Cancel running discussion. The model call in progress is stopped and the run ends as `cancelled`; tokens already used still count. A run that has already finished answers 409. |
| GET | `/api/discussions/:runId/stream` | SSE event stream |
| POST | `/api/discussions/:runId/input` | Provide input during pause |
| GET | `/api/runs` | List runs, newest first: `page`, `limit` (50, at most 200), and `q` to search the title, topic and ID of all of them |
| GET | `/api/runs/:runId` | Load run with cost |
| DELETE | `/api/runs/:runId` | Delete a run with its notes, export and session logs. What it added to the agents' memory stays. |
| GET | `/api/runs/compare?a=X&b=Y` | Compare two runs |
| POST | `/api/runs/:runId/branch` | Branch from a round before the last. The branch keeps the run's custom stages (runs made before stages were saved with them continue with the default ones). |
| GET | `/api/runs/:runId/export/md` | Export Markdown |
| GET | `/api/runs/:runId/export/html` | Export HTML |
| GET/POST/DELETE | `/api/runs/:runId/annotations` | Annotation CRUD |
| POST | `/api/runs/:runId/evaluate` | Evaluate discussion. If the model calls fail, a saved evaluation is kept and the answer is an error (502) with the reason. |
| GET | `/api/runs/:runId/evaluation` | The saved argument graph and consensus metrics. A score that was not measured is `null`, and `notes` says what could not be read. |
| GET | `/api/agents` | List agents |
| GET/PUT | `/api/agents/:id/memory` | Agent memory. GET also returns a `version`; send it back with PUT and the save is refused (409) if the memory has changed since. Without it, PUT replaces whatever is there. |
| POST/GET | `/api/agents/:id/snapshot(s)` | Memory snapshots. One is also saved before each memory edit, prune and restore; the newest 50 are kept. |
| POST | `/api/agents/:id/restore/:snapshotId` | Put an agent back to a snapshot |
| POST | `/api/agents/:id/prune-memory` | Prune old memory |
| GET | `/api/agents/:id/insights` | Memory statistics (size, sections, topic keywords, last update, session count) |
| POST | `/api/agents/:id/reindex-memory` | Rebuild the memory-recall index (needs an OpenAI key; admin with `REQUIRE_AUTH=true`) |
| POST | `/api/agents` | Create custom agent. A name that gives the ID of an existing agent answers 409. |
| GET/PUT | `/api/agents/:id/config` | GET returns the agent's identity, system prompt, memory and settings. PUT saves only the model: `{"model": "..."}`, empty text to clear it. Any other field, or no `model`, is refused (400) and changes nothing. |
| DELETE | `/api/agents/:id` | Delete a custom agent with its memory, session logs and snapshots (the four built-in agents cannot be deleted) |
| GET/POST/DELETE | `/api/templates` | Template CRUD (ownership-scoped) |
| PUT | `/api/templates/:id/share` | Toggle template sharing. It matters only with `REQUIRE_AUTH=true`; without it, everyone who can open Noia sees every template. |
| POST | `/api/documents/upload` | Upload document (10MB) |
| POST | `/api/documents/arxiv` | Import arXiv paper (PDFs up to 50MB, downloaded within 30 seconds) |
| GET | `/api/documents` | List documents (ownership-scoped) |
| GET/DELETE | `/api/documents/:id` | Document management (ownership-scoped) |
| GET | `/api/cost/estimate` | Cost estimation: `topicLength`, `rounds` (2-8), `agentCount` and `model`, all optional |
| GET | `/api/usage` | Aggregated usage dashboard data |
| POST | `/api/users` | Create a user and its API key (admin) |
| DELETE | `/api/users/:userId` | Delete a user and revoke its key (admin). An unknown ID answers 404. |
| GET | `/api/users/me` | Current user info |

## Configuration

All configuration is via environment variables. See [.env.example](.env.example) for the full list.

**Key settings:**

| Variable | Default | Description |
|----------|---------|-------------|
| `LLM_PROVIDER` | `openai` | `openai` or `anthropic` |
| `OPENAI_API_KEY` | *(required unless `LLM_PROVIDER=anthropic`)* | OpenAI API key. Also used for embeddings (memory recall and document search) with either provider; without it, both are off. |
| `OPENAI_MODEL` | `gpt-6-luna` | OpenAI model for the debate. OpenAI shuts down `gpt-4.1-mini`, the default before v0.1.23, on 14 January 2027: if your `.env` names it, change it. Noia warns at startup about a model that OpenAI is shutting down. |
| `OPENAI_REASONING_EFFORT` | `medium` | How much a reasoning model thinks before it writes. `gpt-6-luna` takes `none`, `low`, `medium`, `high`, `xhigh` or `max`. A value the model refuses is left out, with a warning in the log. |
| `OPENAI_MAX_OUTPUT_TOKENS` | `1200` | Longest reply an agent may write with OpenAI, in tokens (the final report gets at least 4000). A reply that reaches it is marked as cut off on the page and in the exports; raise it if you see that. `gpt-6` models get 25,000 more on every call for their thinking, unless the effort is `none`. |
| `ANTHROPIC_API_KEY` | *(required if `LLM_PROVIDER=anthropic`)* | Anthropic API key |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-5` | Anthropic model for the debate |
| `ANTHROPIC_MAX_OUTPUT_TOKENS` | `16000` | Token ceiling for every Anthropic call, including the model's thinking. Smaller per-call limits are raised to this. |
| `STORAGE_BACKEND` | `file` | `file` or `sqlite` |
| `REQUIRE_AUTH` | `false` | Require an `X-API-Key` header on every API request except `/api/health`. For scripts and other API clients: Noia's own web page cannot send the header, so with this on the page cannot load runs or start a discussion. |
| `HOST` | `127.0.0.1` | Address to listen on. Only this computer can connect by default; to use Noia from other machines, set this computer's network address here, or `0.0.0.0` plus that address or name in `ALLOWED_HOSTS` (the Docker image sets `0.0.0.0`). Noia has no login unless `REQUIRE_AUTH=true`. |
| `CORS_ORIGIN` | none | Comma-separated sites allowed to call the API from a browser. Noia's own page does not need this; set it only for a separate front-end. |
| `ALLOWED_HOSTS` | none | Extra host names Noia answers to. By default it answers only `localhost`, `127.0.0.1` and `[::1]`, and refuses changes sent from other sites. |
| `LOG_DIR` | *(empty)* | Directory for log files (JSON lines, 10MB rotation) |
| `NODE_ENV` | `development` | `production` hides error details in replies and logs only failed requests. The security headers are the same in every mode. |
| `FORCE_HTTPS` | `false` | Set to `true` when Noia is served over HTTPS (behind a TLS proxy), so browsers upgrade any http links. Leave it off for plain HTTP, including Docker on your network. |

## Deployment

### Docker

```bash
# Build and run
docker compose up -d

# Or build manually
docker build -t noia .
docker run -p 127.0.0.1:3000:3000 --env-file .env -e HOST=0.0.0.0 -e PORT=3000 noia
```

The Docker image uses multi-stage builds, runs as non-root, and includes a health check.

### Production Checklist

- [ ] Set `NODE_ENV=production`
- [ ] Set `ALLOWED_HOSTS` to your domain
- [ ] Set `LOG_DIR=/app/logs` for file-based logging
- [ ] For API clients, set `REQUIRE_AUTH=true` and `ADMIN_API_KEY`, then create API keys via `POST /api/users`. Noia's own web page cannot send an API key, so to use the page on a shared server leave this off and protect Noia at the reverse proxy instead (for example HTTP basic auth, or an allow-list of addresses).
- [ ] Put behind a reverse proxy (nginx/caddy) with TLS and set `FORCE_HTTPS=true`, passing the original Host header (nginx: `proxy_set_header Host $host;`) so it matches `ALLOWED_HOSTS` and the browser's Origin
- [ ] Back up `data/` directory or SQLite database

## Security

- **Helmet** - Security headers in every mode (Content-Security-Policy, X-Content-Type-Options, HSTS)
- **Model output is cleaned** - Agent replies and reports are Markdown from a model; the HTML it produces is sanitized (DOMPurify) before the page shows it, so markup in a reply cannot run scripts
- **CORS** - Configurable origin whitelist
- **Rate limiting** - 120 req/min API, 10 per minute for starting a discussion or a branch, SSE exempt
- **Authentication** - Opt-in API key auth via `X-API-Key` header with SHA-256 hashed storage (for API clients; the web page cannot send a key)
- **User isolation** - Runs, documents, and templates scoped to their owner; active discussions owner-checked; a run can only use documents its caller may read. **Anything made while `REQUIRE_AUTH` was off has no owner and stays open after you turn it on:** every user can see, use and delete those documents and templates, and can open or delete one of those runs by its ID
- **Admin controls** - Agent memory/config writes, agent creation/deletion require admin when auth enabled
- **Request tracing** - `X-Request-Id` on all requests and error responses
- **Path traversal protection** - All path parameters validated
- **Input validation** - Request schema validation, file size limits (10MB)
- **Error containment** - Stack traces stripped in production
- **Safe writes** - The file store writes each file whole and then swaps it in, so a reader never gets half a file. Changes to a run, its notes, and an agent's memory and session logs are made one at a time

To report a security problem, follow the [security policy](https://github.com/starchild-innovations/.github/blob/main/SECURITY.md) rather than opening a public issue.

## Data and AI services

- Research questions, the agents' drafts and their memory are sent to your provider: OpenAI by default, or Anthropic with `LLM_PROVIDER=anthropic`.
- With an OpenAI key set, OpenAI also creates the embeddings for agent memory recall and document search, **even when Anthropic is your provider**. It is sent each discussion's topic, an agent's memory each time that memory changes, and the text of documents you import. Without an OpenAI key, none of this is sent and both are off.
- If `TAVILY_API_KEY` is set, each discussion topic is sent to Tavily for background research before the debate starts.
- **Enable agent web search** lets the agents use your provider's own web search (OpenAI or Anthropic). Their search queries go to that provider, which bills each search separately; those search fees are not in Noia's cost figures.
- Importing an arXiv paper downloads its PDF from arxiv.org.
- When a discussion uses a document you imported through the API (PDF, text or arXiv), part of its text goes to your provider with the prompts: the most relevant passages, or the beginning if you have no OpenAI key.
- Runs, reports and documents are stored on your own machine or server.

## Storage Backends

**File (default):** JSON files in `data/` directory. Good for development and small deployments.

**SQLite:** Set `STORAGE_BACKEND=sqlite`. The database is `data/noia.db`, or the file named in `SQLITE_PATH`, whose folder must exist. Its driver (better-sqlite3, installed when it can be) supports Node.js up to 25. WAL mode enabled. Better for concurrent access and 1000+ runs. A new database starts with the built-in agents from `data/agents`; from then on, agents live in the database.

To bring existing data along, stop Noia and copy it into the database:

```bash
node scripts/migrate-to-sqlite.js
# Docker: docker compose run --rm noia node scripts/migrate-to-sqlite.js
```

This copies runs and their notes, agents, templates, users and documents. It never changes the files, and leaves alone what the database already holds, so it is safe to run again; it names any file it could not copy. If you migrated with v0.1.21 or earlier, run it once more: that version left out run notes, failed on users before it reached documents, and made private templates visible to every user. This once, anything from the files that you have since deleted in Noia comes back.

## Testing

```bash
npm test              # All tests (unit + integration)
```

The test files cover the services, storage backends, authentication, ownership, orchestration and the local request guard, including one integration file for the HTTP endpoints, security headers, request tracing and CRUD operations.

## License

Copyright (C) 2026 Starchild Innovations LLC.

GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later). See [LICENSE](LICENSE).

If you run a modified version of this software as a network service, you must make the source of your modifications available to users of that service. For a commercial license without the AGPL terms, see [Licensing](https://starchildinnovations.com/#licensing) or email support@starchildinnovations.com with "Noia commercial license" in the subject.

Contributions are welcome under the [contributing guide](https://github.com/starchild-innovations/.github/blob/main/CONTRIBUTING.md). Because Noia is dual-licensed, pull requests need a signed contributor agreement.
