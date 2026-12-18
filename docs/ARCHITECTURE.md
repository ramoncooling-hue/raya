# Raya 4.0 Architecture Guide

> The public checkout and the current local build are different. Screenshots in the READMEs use synthetic data. The newer local review flow is not shipped by this documentation update; see the [changelog](../CHANGELOG.md).

## 1. Core Design Philosophy

Raya follows three strict architectural boundaries:

1. **Native Conversations Stay Native**: Raya never tries to replace upstream Agent IDEs or chat UIs. Reasoning traces, tool loops, and skills stay in their native runtime.
2. **Task-First Data Model**: Tasks are first-class entities; Agent sessions attach to individual execution runs (`runs`). Reassigning a task from Agent A to Agent B preserves full lineage without losing context.
3. **Local-First & Zero Lock-In**: Single Node.js process (`>= 22.5.0`), built-in SQLite WAL (`node:sqlite`), and plain local Markdown files. No mandatory cloud backend, vector DB, or message broker.

---

## 2. System Topology

```mermaid
flowchart LR
    subgraph UI["Single-File Control Tower (public/index.html)"]
        OV["Global Overview"]
        PR["Project Receipts & DAG"]
        HUD["420px Narrow HUD"]
        WALL["Tactile Receipt Wall"]
        WIKI["Canvas Wiki Star-Map"]
    end

    subgraph CORE["Node.js Local Server (src/server.mjs)"]
        CT["ControlTower Aggregator"]
        ORCH["Orchestration Engine"]
        STORE[("SQLite WAL (src/store.mjs)")]
        GUARD["FS Guard & Write Leases"]
        WG["Wiki Graph Scanner"]
    end

    subgraph EXEC["Native Agent Runtimes"]
        AG1["Antigravity / CLI"]
        AG2["Gemini / ACP"]
        AG3["Codex / Headless CLI"]
        AG4["WorkBuddy / ACP"]
        AG5["Steward CLI / ACP"]
    end

    UI <-->|"HTTP + SSE"| CORE
    CT --> STORE
    ORCH --> STORE
    ORCH --> GUARD
    ORCH <-->|"Minimal Handoff Contract"| EXEC
    WG -.->|"Read-Only Scan"| LOCAL["Local Markdown Wiki"]
```

---

## 3. Minimal Cross-Agent Handoff Contract

When handing work from one Agent to another, Raya passes only what is required for the next step — never raw chat dumps:

```json
{
  "task_id": "release.readme",
  "run_id": "run-502b",
  "goal": "Draft bilingual README with anonymized screenshots",
  "inputs": ["docs/ARCHITECTURE.md@v1", "docs/screenshots/*"],
  "decisions": ["Keep all personal paths and secrets outside git"],
  "acceptance": "0 privacy leaks, all links valid",
  "output": "README.md"
}
```

---

## 4. Concurrency & Safety Guardrails

- **Write-Lease Mutex**: Read-only tasks run freely in parallel; concurrent write tasks targeting the same workspace receive `409 Conflict` until the active write lease releases.
- **Idempotent Receipt Consumption**: Duplicate or late delivery events cannot regress an already-accepted task state.
- **Propose-Only Knowledge Writeback**: `src/wiki-proposer.mjs` and `src/fs-guard.mjs` restrict automated writes to `proposals/`, requiring explicit human review before promotion to canonical notes.
- **Zero Hardcoded Hex Gate**: `scripts/check-visual.mjs` enforces that all UI colors outside `:root` use semantic CSS custom properties so Light (Warm Paper) and Dark (Carbon) themes remain 100% consistent.

---

## 5. GeminiDock Bridge Architecture (`gemini-app-run` + `GEMINI_BIN`)

To schedule the local macOS **`Gemini.app`** desktop client without coupling Raya to proprietary UI internals, the `Gemini` seat in `config/agents.json` declares `"find": ["gemini-app-run", "gemini"]` with `"envKey": "GEMINI_BIN"`:

1. **Adapter Resolution**: At runtime, Raya checks `process.env.GEMINI_BIN` first, then searches `PATH` for `gemini-app-run` before falling back to `gemini`.
2. **State Manifests & Cross-Source Fusion**: GeminiDock persists per-task run records under `/tmp/gemini-app-run-state/tasks/`. `ControlTower` ingests these manifests alongside SQLite `ct_runs` and fuses branches sharing the same `parentRunId` or Antigravity `conversationId` into a single multi-branch thermal receipt.
3. **Lifecycle Writeback**: Control-tower dispatches bind each active session to its `ct_runs` record; `onDone`, `onError`, `cancel`, `handoff`, and server shutdown deterministically record terminal events (`delivered` / `failed` / `cancelled`), with startup reconciliation cleaning up any orphaned `running` records after a crash.
4. **Commander Closure**: When every child branch of a multi-agent receipt reaches a terminal state, `ControlTower` appends a final `stepType: "merge"` commander node owned by the initiating agent so multi-branch receipts always close at their commander.
5. **In-Place Follow-Up**: `POST /api/v6/control-tower/runs/:id/followup` resumes the referenced native session (or creates a bound follow-up session) without re-dispatching a separate top-level receipt.
6. **Stale Error Sweeping & Lessons Ledger**: `POST /api/v6/control-tower/sweep-stale-errors` classifies stale pure-error receipts into `wall-lessons.json` / `wall-lessons.md` and archives them onto the receipt wall; `GET /api/v6/control-tower/lessons-md` renders the live Markdown ledger.

---

## 6. Directory Structure

```text
.
├── bin/                # CLI entry points (raya-orch.mjs)
├── config/             # Pluggable Agent seat definitions (agents.json)
├── demo/               # 100% offline, zero-dependency interactive Demo (index.html)
├── docs/               # Architecture documentation & screenshots
├── public/             # Single-file Control Tower frontend (index.html)
├── scripts/            # Visual token gate & daemon scripts
├── src/                # Core Node ESM server, SQLite store, DAG & adapters
└── tests/              # Unit & dispatch-isolation regression tests
```

4.0.1 ships the receipt and archive UI. The offline demo uses synthetic review events; reviewer signing and private deployment authority are not part of this release.
