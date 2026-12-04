# Handoff — onshape-automation-mcp

**Minimal stub — see the README for the live state.** This doc existed to carry the state across sessions; the release-ready README now carries the authoritative picture (61 tools registered, 0 stubs, tsc clean).

## Quick reference

- **Repo**: `/home/jesse/projects/onshape-automation-mcp` (TS + Bun, stdio + HTTP MCP). Read [README.md](../README.md) — architecture, tool list, honest limitations, ToS note.
- **Worker protocol** (if more tools are added): delegate non-trivial work to co-pilot (`/home/jesse/.local/bin/copilot`), one deliverable per dispatch, check in ~5 min, salvage disk+log on killed runs, verification is its own chunk.
- **Known-good state (2026-12-03)**: 61 tools, 0 stubs, `tsc --noEmit` clean. No live-verification of the UI-driven tools yet.
- **Stale server still running**: pid 246954 (started 14:10, pre-additions build, port 8471). It serves the old build — it does NOT reflect the 61-tool state. Restart pending Jesse's go-ahead (standing rule: never kill a running server without explicit say-so).
- **Kill rules (unchanged standing rules)**: never kill a running agent/worker without Jesse's explicit say-so; never open PRs on Jesse's behalf.
- **Open work**: live verification of the new UI-driven tools against a sandbox doc. Onshape UI flows are best-effort DOM driving; treat `not_supported` as an honest outcome, not a bug.
