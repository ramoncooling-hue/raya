# Raya 4.0 — Local-First Multi-Agent Control Tower

[中文文档 (README.zh-CN.md)](./README.zh-CN.md) · [Architecture Guide](./docs/ARCHITECTURE.md) · [Interactive Offline Demo](./demo/index.html)

**Raya 4.0** is a local-first multi-agent control tower and flight recorder for developers and small teams working across Codex, Gemini, DSH, and other native agents. Use it for agent orchestration, task dispatch, dependencies, handoffs, and tracking deliverables without moving your conversations or tools into another chat wrapper. Integration capabilities vary by agent and local setup.

> The public build now includes the refreshed receipt UI and unified archive wall. The offline demo uses synthetic records to show the review timeline; named reviewer signing and delegate permissions are not bundled. See the [changelog](./CHANGELOG.md).

---

## What's New — 2026-12-21

- **Native macOS Notch Dynamic Island (`RayaCompanion.app` v4.0.0 + `/island` + `/api/v6/control-tower/island-state`)**: A borderless physical-notch island rendered in pure black with a symmetric three-column Grid locked to the built-in notch, a 5-second vertical ticker carousel, minimal light-surface **Agent Pulse** cards, a short card that auto-dismisses after 6 seconds, one-click approve / tear-and-archive actions synced with the control tower, and direct jump back to the command center.

![Native macOS Notch Dynamic Island (demo data)](./docs/screenshots/08-notch-dynamic-island.png)
- **Matter Progress & Versioned Local Snapshots**: Aggregate milestone progress per matter (weighted percentages or completion counts), with versioned local snapshots and a read-only continuation brief.
- **Dispatch Preflight & Cooldown Guard**: Recheck desktop windows and cooldown before dispatch so missing-window empty receipts and silent mis-dispatches are prevented.
- **Multi-Branch QA Closeout & Disposed-Failure Folding**: Evidence-bound technical closeout for multi-branch work, graceful folding of disposed historical failures while preserving audit facts, plus fixes for unmatched auto-review deadlocks and legacy-accepted archive unlocking.
- **DSH Read-Only Review Verification**: Native ACP delivery-fingerprint verification and clearer error feedback for DSH read-only review.
- **Zero-Flicker Canvas & Scroll Anchoring**: Preserve scroll position precisely across horizontal receipt canvases and multi-view redraws, preventing tear-off jumps to the first card and SSE duplicate-redraw flicker.
- **15-Day Concrete Sub-Project Blue Heatmap**: Dynamically discovers concrete sub-projects under each workspace (`产品板块/*`, `业务板块/*`, `projects/*`, `modules/*`) and renders a 15-day blue intensity heatmap sorted by activity heat, with today-column highlight, status tags (`今日活跃` / `N 天前` / `⚠ N 天未动`), and an expandable breakpoint drawer showing each sub-project's progress timeline plus its open loops (`上次停在哪`). The standalone `事项进度` sidebar entry is merged into `✦ 全局总览`, and light/dark themes use pure CSS tokens (zero bare hex).
- **No Default 10-Minute Timeout for Gemini Long Tasks**: GeminiDock dispatches now pass `--timeout 0` (`timeoutMin = 0`) and `limitExecution: false`, so long-running tasks are no longer falsely marked as timed out after 10 minutes; real exits and failures are still surfaced normally.

---

## Why Raya?

Most people working with multiple AI Agents don't actually want another heavyweight chat wrapper that locks their workflows into a single app:

- **Native Agents evolve fastest**: Every time an upstream Agent ships better tools, skills, or UX, third-party wrappers lag behind.
- **Zero migration lock-in**: What happens if an Agent tool shuts down, changes pricing, or gets replaced next quarter? With Raya, your tasks, decisions, and artifacts live in plain local **Markdown + SQLite WAL**. Swap any Agent in 5 minutes without losing your project memory.
- **Calm, glanceable control**: Built for builders, creators, PMs, and researchers — not just terminal purists.

---

## Visual Tour

### 1. Global Control Tower (Warm Paper & Dark Carbon Themes)
See all active projects, 5-Agent load bars, and pulse KPIs at a glance. Active workspaces show rich progress cards; idle workspaces fold cleanly into quiet pills.

![Global Control Tower - Light](./docs/screenshots/01-overview-light.png)

![Global Control Tower - Dark](./docs/screenshots/05-overview-dark.png)

### 1.1 15-Day Concrete Sub-Project Blue Heatmap
The overview embeds a 15-day concrete sub-project blue heatmap with 5 intensity levels, a highlighted today column, `今日活跃 / N 天前 / ⚠ N 天未动` status tags, and an expandable breakpoint drawer listing the sub-project progress timeline and open loops (`上次停在哪`).

![15-Day Project Heatmap Overview](docs/screenshots/09-project-heatmap-overview.png)

### 2. Four-Color Thermal Receipts & Atomic DAG Pipelines
Every Agent execution prints a tactile thermal receipt:
- **Blue (`head-run`)**: Running in progress
- **Amber (`head-warn`)**: Waiting for your approval / decision (`P0`)
- **Red (`head-err`)**: Blocked / circuit-broken (`P0`)
- **Green (`head-ok`)**: Delivered & ready to tear off (`P1`)

Inside each receipt, an SVG Bezier timeline records parallel branches, auto-recovered transient errors (folded so they don't spam alerts), decisions, and output artifacts.

![Super Agent workspace: parallel receipts, technical review, and same-ticket rework (demo data)](./docs/screenshots/02-receipts-dag.png)

### 3. Tactile Receipt Wall & Mechanical Flip Counter
Approve right on the receipt, then **tear it off** with a burst of paper particles and pin it onto your full-viewport corkboard/magnetic Receipt Wall — complete with washi tape, 3D pins, and a live 5-digit mechanical flip odometer (`NO. 000XX`).

![Full-Viewport Receipt Wall](./docs/screenshots/03-receipt-wall.png)

Failed tickets with the same root cause stack into one pile (`×N`), each carrying a "lesson learned" note; a live Markdown ledger recaps every root cause.

![Lessons-Learned Receipt Wall & Ledger](./docs/screenshots/07-lessons-learned-wall.png)

### 4. 420px Narrow HUD Companion Dock
Shrink Raya into a zero-overflow `420px` side dock while you write or code. Only `P0` decisions and `P1` reviews pop to the top; background `P2` tasks stay quietly folded.

![420px Narrow HUD](./docs/screenshots/04-narrow-hud.png)

### 5. Local Knowledge Constellation Star-Map (Propose-Only)
Visualize 1,000+ local Markdown notes and `[[wikilinks]]` at 60fps. Agents are strictly restricted to `propose-only` drafts in `proposals/` — human confirmation is required before anything enters your canonical knowledge base.



---

## Architecture Overview

```mermaid
flowchart TB
    P["Any Native Agent or Human"] -->|"Register plan / link active session"| S
    subgraph R["Raya · Single Local Process (127.0.0.1:8790)"]
        S["Orchestration Core · DAG, Dispatch, Receipts, Acceptance"]
        DB[("SQLite WAL · Tasks, Runs, Events, Leases")]
        V["Control Tower UI · Overview, Receipts, 420px HUD, Receipt Wall, Wiki Graph"]
        S <-->|"Atomic Tx"| DB
        DB --> V
        V -->|"Approve, Reassign, Retry, Tear"| S
    end
    S -->|"Minimal Task Contract"| X["Pluggable Agent Adapters (CLI / ACP)"]
    X -->|"Accept, Block, Deliver"| S
    X <--> N["Native Agent Sessions"]
    N -->|"Write artifacts"| W["Local Project Folders & Markdown"]
```

Read the full technical specification in [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

---

## Quick Start

### Option A: Zero-Setup Interactive Demo (Instant)
Open [`demo/index.html`](./demo/index.html) directly in any modern browser — 100% offline, pre-populated with anonymized projects, 4-color receipts, tear-off animations, receipt wall, narrow HUD, and knowledge star-map.

### Option B: Run Local Control Tower Server
Requires **Node.js >= 22.5.0** (uses built-in `node:sqlite`, zero native compilation required):

```bash
# 1. Clone the repository
git clone https://github.com/ramoncooling-hue/raya.git
cd raya

# 2. Configure local environment (optional; defaults to ~/Documents/raya-workspaces)
cp .env.example .env

# 3. Start the local control tower (127.0.0.1:8790)
npm start
```

Then open `http://127.0.0.1:8790` in your browser.

### Verification Commands
```bash
# Run test suite
npm test

# Run zero-hardcoded-hex visual token gate
npm run check:visual
```

---

## GeminiDock Integration & Configuration (macOS `Gemini.app`)

Raya supports dispatching tasks directly to your local macOS **`Gemini.app`** desktop client via the **GeminiDock** CLI bridge (`gemini-app-run`), alongside the standard Gemini CLI (`gemini --acp`).

- **Seat Resolution Order (`config/agents.json`)**: The `Gemini` seat resolves `"find": ["gemini-app-run", "gemini"]` in order. When `gemini-app-run` is available on `PATH` (or pointed to by `GEMINI_BIN`), Raya dispatches through GeminiDock into your local `Gemini.app` and streams progress/artifacts back as thermal receipts. Otherwise, it falls back seamlessly to the standard `gemini` CLI.
- **Explicit Binary Override (`.env` / `~/.config/raya/env`)**:
  ```bash
  # Point explicitly to a local GeminiDock wrapper (or leave unset for PATH auto-discovery)
  GEMINI_BIN=/usr/local/bin/gemini-app-run
  ```
- **Multi-Branch Receipt Fusion**: Dispatched GeminiDock runs write per-task state manifests to `/tmp/gemini-app-run-state/tasks/`. Raya's `ControlTower` automatically correlates runs sharing the same `parentRunId` or Antigravity `conversationId` into a single multi-branch thermal receipt, and writes terminal lifecycle events (`delivered` / `failed` / `cancelled`) back to SQLite when turns conclude.
- **Commander Closure & In-Place Follow-Up**: Once every child branch of a multi-agent receipt reaches a terminal state, a final `merge` node owned by the initiator agent is appended so every receipt closes back at its commander. You can also send a follow-up instruction directly on any receipt (`POST /api/v6/control-tower/runs/:id/followup`) to continue the native session in place.
- **Lessons Ledger ("Once Bitten, Twice Wise")**: Classified error receipts are grouped into a tactile receipt wall (`~/.config/raya/data/wall-lessons.json` + live Markdown ledger at `GET /api/v6/control-tower/lessons-md`); stale pure-error receipts can be swept and archived via `POST /api/v6/control-tower/sweep-stale-errors`.
- **Manual Session Watcher**: Lightweight polling ingests manually created Gemini.app sidebar conversations into the control tower without hijacking focus, de-duplicated against dispatched slots.

---

## Privacy & Security Principles

- **Localhost by default**: Listens strictly on `127.0.0.1:8790`.
- **Externalized secrets**: Runtime state and optional channel credentials live outside the repository in `~/.config/raya/`.
- **Propose-Only knowledge guard**: `src/fs-guard.mjs` prevents Agents from overwriting canonical wiki notes directly.
- **Write-lease concurrency protection**: Concurrent write dispatches to the same workspace are guarded with `409 Conflict` while read-only tasks run freely in parallel.

---

## License

MIT © 2026 Raya Contributors
