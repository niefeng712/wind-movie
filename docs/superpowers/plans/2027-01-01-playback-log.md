# Playback diagnostics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 从 v3.3.6 发布可追踪播放失败过程的 v3.3.7。

**Architecture:** 桌面播放器向 Tauri 上报限定字段，沿用 `append_app_log`。本机中转传递临时编号和用途，独立记录各路失败，不改响应选择。

**Tech Stack:** React、TypeScript、HLS.js、Rust、Tauri、GitHub Actions。

**Spec:** `docs/superpowers/specs/2027-01-01-playback-log-design.md`

## Global Constraints

不改播放策略和网络设置；不记录 IP、影片名、地址、参数、正文或原始异常。只在 GitHub Actions 编译，保留 Android 固定签名。

## Review Focus

1. 同为 404，普通页面不打地区提示；明确国内提示不改原返回头。
2. 首选 HTTP 和备用超时均可追溯；成功选路不等待未完成的请求。
3. 子清单和分片延续用途，测速和检测不冒充播放。
4. 恶意文本、签名地址、IP 不入日志；日志通道异常不影响重试。
5. 刷新和自动换源后编号延续，成功以实际播放为准。

### Task 1: 中转与日志边界

**Files:** `src-tauri/src/main.rs`、`src-tauri/src/playback_log.rs`。接口为 `log_playback_event`、中转用途和结果摘要。

- [ ] 在 `media_tests` 及日志模块覆盖 `404 + 国内提示`、普通 404、双路失败、子请求标记、非法输入。
- [ ] 实现安全格式化、用途传递及各路观测，在原结果选择之前保留失败证据。
- [ ] 通过 `verify.yml` 的 `cargo test --manifest-path src-tauri/Cargo.toml` 验证新断言与既有选路测试，提交原生部分。

### Task 2: 播放器与发版

**Files:** `src/services/{playback,playbackLog,mediaProbe,vodAdapter}.ts`、`src/components/PlayerView.tsx`、`tests/{diagnostic.test.ts,switch_player.py}`。通过 `clientMediaUrl` 传递用途，通过 `log_playback_event` 发送受限事件。

- [ ] 添加 `direct_then_relay`、`automatic_failover` 事件断言及脱敏对照，覆盖刷新、切源、记录失败和实际恢复。
- [ ] 接入 WebView、原生视频、中转、重试、换源及播放恢复；标明测速和检测。
- [ ] 更新 `package.json`、`src-tauri/{Cargo.toml,tauri.conf.json}`、`src/components/SourceManagerView.tsx`、`.github/workflows/release.yml` 和 `RELEASE_GUIDE.md`。检查 `git diff --check`，提交。
- [ ] 核对 `verify.yml` 的 Web、Windows 作业与目标 SHA；快进 `main`，跟踪 `release.yml` 至发布，核对版本、附件、签名作业及 `latest.json`。
