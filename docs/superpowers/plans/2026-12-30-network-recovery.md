# Network recovery Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans in this session. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep the same episode playable and searches responsive across proxy changes.

**Architecture:** Invalidate connection pools and route hints on a network revision. Bound retries by stage and publish results per source.

**Tech Stack:** Tauri, reqwest, Tokio, React, TypeScript, HLS.js, Playwright.

**Spec:** [Network recovery](../specs/2026-12-30-network-recovery-design.md)

## Global Constraints

Only GitHub Actions compiles and builds. Use synthetic fixtures, no proxy changes on the user's system, no release or main push.

## Review Focus

Late responses after a network change must not poison caches. A closed player is not a failed upstream. A temporary 403 must not disable future search. A failed initial manifest needs a new GET. A missing year can match, a conflicting year cannot.

### 1. Regression fixtures

- [x] Add isolated loopback proxy changes and keyword rejection to `src-tauri/src/main.rs` tests. Exercise real HTTP with `fetch_feed` and the media relay.
- [x] Extend `tests/catalog-search.test.ts`, `tests/playback.test.ts`, `tests/speed.test.ts` and `tests/switch_player.py` for search recovery, year filtering, direct HLS, sampling, manifest GETs, cancellation and resume.
- [x] Commit tests, push the fix branch, dispatch `gh workflow run verify.yml --ref fix/proxy-playback-recovery` and inspect expected failures.

### 2. Network recovery

- [x] Update `src-tauri/src/main.rs` and `Cargo.toml`: expose `network_revision`, stagger automatic feed requests, expire media preferences per playlist tree and origin, recover from interrupted transfers. Test route isolation and stale updates.
- [x] Update `src/services/feedNetwork.ts`, `vodAdapter.ts`, `src/App.tsx`, `src/components/CatalogView.tsx`, `SearchModal.tsx` and `SourceSwitcher.tsx`: reset network caches on revision, emit `searchAllSources` results incrementally, cancel superseded queries and reject year conflicts.

### 3. Playback and verification

- [x] Update `src/components/PlayerView.tsx`, `src/services/playback.ts` and `sourceSpeed.ts` for bounded same-episode retry, seek-aware progress, per-episode media detection and playlist reads without Range.
- [x] Run `git diff --check`, commit changes, push only the fix branch and dispatch `verify.yml` again. Require green web and native jobs for the exact commit. Record results and remaining device tests in the workspace handoff. [Both jobs passed on `a7fbc35`](https://github.com/niefeng712/wind-movie/actions/runs/52710273068).
