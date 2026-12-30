# wind-movie 交接记录（2026-12-30）

## 1. 当前总目标与验收标准

在 niefeng712/wind-movie 直接完成代理切换、片源搜索和持续播放的综合修复，验证通过后发布 Windows、Android 新版（计划 v3.3.2），让旧版用户从客户端检查更新并原地升级，保留片源、进度和设置。**尚未合入 main、尚未发布，最新正式版仍为 v3.3.1。**

验收：代理开/关冷启动、播放中双向切换及代理退出，只要仍有可用线路就能恢复；接口和媒体分别验证，首清单和分片中断可恢复，回拖、手动重试和同集换源不串片，保留进度、音量、静音和倍速。还需覆盖临时 403、并发搜索、连续播放 60 分钟、Windows HLS/普通视频及 Android。记录首帧、卡顿和恢复耗时。发布后核验旧客户端发现新版、更新入口、文件名、校验摘要、Android 签名及原地升级。

## 2. 已完成改动清单

续接：用户确认“修复、云验并正式发布”。按 docs/plans/2026-12-30-network-recovery.md 执行，远端分支隔离、仅 Actions 编译测试、自行复核。阶段一：区分网络代次与真实片库调用、测速与播放清单；新增迟到搜索、冷启动预取、弱网退让和 Web 子清单与停滞流测试。

- 权威源码为 GitHub。核对时 main 与 v3.3.1 均为 908ab8af7a54aab22c766c3e8eb75d99fdcc927a。已从此基线创建远端分支 **fix/network-recovery**，通过 GitHub Git Data API 在该分支提交。写本交接前最新代码为 **a1b776acf37624c26915f4e65ab2ea8df2a8fcda**。全部为待验证实现，未建发布草稿。
- 628b0c0：docs/plans/2026-12-30-network-recovery.md、tests/catalog-search.test.ts、tests/switch_player.py、src-tauri/src/main.rs，增加临时 403、年份冲突、格式海报、首清单 502、手动重试及清单头容错回归。
- d2af1d2：src-tauri/Cargo.toml、src-tauri/src/network.rs、src-tauri/src/main.rs。代理配置指纹和缓存代次、Pool 连接复用和主动失效、network_generation 命令、原生 PAC/TUN 诊断；fetch_feed 错峰并发最多两路，保留手动路由限制和总超时，关键词临时受限尝试其他线路。
- b41d948：src/services/feedNetwork.ts、src/services/vodAdapter.ts、src/types/movie.ts、src/components/SearchModal.tsx、src/components/CatalogView.tsx、src/components/PosterCard.tsx。刷新清理线路、检测代理代次、临时拒绝与业务禁搜区分、逐源结果与旧请求取消、年份校验（含详情和地址刷新）、普通文件格式、协议相对海报及重试。
- dc4fafd、2c98db2、c596538：src-tauri/src/main.rs。MediaRequest / MediaPreferences 按网络代次、播放树及媒体源站学习完整传输成功路线；清单标记独立于选路，兼容 TLS、有限 Referer 回退、清单头识别；serve_media / serve_request / forward_media_stream 改为有界 Tokio 异步连接、断开取消、流式请求复用，补齐缓冲响应 await。原生单测覆盖树隔离及失效。
- a1b776a：src/components/PlayerView.tsx、src/services/playback.ts、src/services/sourceSpeed.ts、tests/playback.test.ts、tests/speed.test.ts。首次清单致命失败重新 loadSource；稳定播放 5 秒再恢复重试额度；按同一集保存重载位置，回拖重置进展判定，连续缓冲决定测速，普通文件转发与无扩展名 HLS 直连，测速区分清单和分片 Range。**本提交尚未运行云端验证。**

已加原生隔离子进程真实 HTTP 代理/直连、连接池淘汰与请求取消测试，以及刷新去重、测速变体和安装附件验证用例。Web 转发逐跳执行原访问限制，清单和媒体按读取空闲超时，处理中止和背压；首片、卡顿与弱网收紧预取。待最新验证。

阶段二：修复手动刷新后轮询重复刷新、无后缀子清单测速；修正模拟故障解除后仍阻塞原分片。Android 更新只允许固定发布路径、摘要校验、安装包身份及同签名更高版本，调用系统安装器，分支验证增加原生 Java 编译。待验证。

版本准备：四处同步 v3.3.2，更新 RELEASE_GUIDE.md 与 release.yml 说明。新增 tests/playback_endurance.py，verify.yml 支持选填 endurance，正常速度一小时合成视频压力验证。尚未发布。

## 3. 已运行验证与真实结果

#52701566105 原生已通过，web 两处桥调用计数和首清单超时。d08aee9 #52702221290 首清单 502 重发并出帧通过、原生通过；测速清单混入播放计数，后续并发策略取消该旧任务。fc8fe71 #52702656656 为预取、Web 转发测试先行任务。

- 基线历史 Playback verification #52681747557 和 Release #52682590219 成功，仅适用于 v3.3.1。之前用内存事件模拟复现回拖 600→480 后正常播放至 511 秒误报，以及 100 个成功分片后再次致命错误直接报错，不是真机验收。
- https://github.com/niefeng712/wind-movie/actions/runs/52700672979 （628b0c0，先加回归的基线）按预期失败。前端 not ok 17/18/19：临时 403、同名异年、普通媒体及海报断言；浏览器首次清单恢复 Page.wait_for_function: Timeout 18000ms exceeded；Windows 原生 25 passed; 1 failed，playlist_header_accepts_whitespace_without_accepting_markup 断言失败。
- https://github.com/niefeng712/wind-movie/actions/runs/52701566105 （c596538）已手动触发，最后一次看到 in_progress，尚未读取最终结果；不含 a1b776a 的播放器修复。没有证据证明最新代码通过编译、测试或真实代理切换。尚未做真实网络长播、Android 实机、安装升级及发布后验收。

#52702656656 日志证实新增首片测试 2 != 1、Web 模块待实现；并发搜索、首清单和分片 502 通过，手动重试在模拟源二次阻塞处超时。c044dfd 已发起 #52703264888。

#52703264888 Windows 29/29 测试通过，隔离环境变量代理挂起、直连返回并取消代理 1288ms。首片单独下载及 Web 转发测试通过。手动刷新、APK 摘要与测速先行测试失败后已实现；93577b3 验证 #52703759106。新增 Android 502、手动路由与 MP4 Range 恢复测试。

## 4. 未完成事项与下一步第一条指令

**下一步第一条指令：只读核对 GitHub 的 fix/network-recovery 和 main 分支头、AGENTS.md 与上述 #52701566105 的实际作业结果，按分支最新代码重新触发 verify.yml，逐项修复失败。不要因旧提交的测试失败或成功误判最新实现。**

1. 在原仓库运行 gh workflow run verify.yml -R niefeng712/wind-movie --ref fix/network-recovery，跟进对应 SHA 的 web、native 两项至完成。着重检查新增 Rust 异步收发、类型检查、原生清单/媒体、旧测试假设、首清单 502 真实重发、重试保留进度，以及测速不再给清单带 Range 后 tests/switch_player.py 区分测速与播放的方式。补真实测试边界：隔离代理开关/失效连接、并发线路取消及搜索旧结果不覆盖新结果。稳定后再执行完整验收。
2. 完成剩余合并诊断：src/services/vodPrefetch.ts 首帧和弱网预取控制、失败退让与取消，配套 tests/prefetch.test.ts 和 tests/switch_player.py；排查 Android Capacitor 媒体传输和系统/直连恢复、server.ts 无后缀子清单与流空闲超时；保留网络访问限制。复核普通文件 Range、代理重置、短暂拒绝缓存、前端刷新重复请求及真实播放中的速度和中断表现。不能把静态判断当作实测结果。
3. 完成客户端更新及正式发布。Windows 旧版已通过 GitHub Releases API 匹配安装版 silent-installer / 便携版 portable-replace 并校验 GitHub SHA-256。Android 旧版从源管理的更新入口打开 APK，需系统确认；新版待实现应用内下载、校验、调用系统安装及失败反馈，不能远程改变旧客户端已安装的代码。保持 Android 包名、长期证书、版本码递增。同步 package.json、src-tauri/Cargo.toml、src-tauri/tauri.conf.json、src/components/SourceManagerView.tsx 版本，补 RELEASE_GUIDE.md 和 .github/workflows/release.yml 发布说明。确认分支全绿、检查 main 无并行冲突并在合入前清理临时交接记录，再合入 main 触发现有发布工作流，不提前打标签。跟进到正式公开，核对 releases/latest、latest.json、Windows 安装/便携包、Android APK 和摘要、旧版更新匹配及升级结果。未实际验证的环境明确说明。

## 5. 关键约束与已排雷结论

- 用户已授权直接在本人 GitHub 项目修复并发布最新版，明确禁止在本地电脑工作区修改。只在 GitHub 操作，不克隆、不落地源码或脚本、不动本地备份及系统代理。远程分支的本文件为最新记录。使用 gh api 与内存脚本，PowerShell 向 Node 传中文须设 UTF-8 OutputEncoding。更新远端时读取新分支头，按当前 SHA 建树、建提交并非强制快进，防止覆盖并行改动。
- 遵守远端 AGENTS.md：不使用子代理，不在本地 Windows 编译、打包、安装工具链或执行 Vite、Cargo、临时 Rust、Gradle。编译、测试、发布走 GitHub Actions。fix/network-recovery 不在 verify.yml 的自动推送名单，需 workflow_dispatch；main 相关改动会自动触发 release.yml。保留 scripts/android/sign_apk.py 固定证书校验和签名隔离，不改换证书。
- 不记录真实凭据、订阅内容、个人信息、签名媒体地址。应用层直连不能保证绕过 TUN。接口可用、首字节到达不等于持续播放成功。客户端升级仍需传输更新包，Android 必须遵守系统安装确认，旧调试签名不能直接覆盖。
