# wind-movie 交接记录（2026-12-30，v3.3.2 开发中）

## 1. 当前总目标与验收标准

用户在本次续接中已明确选择“修复、云验并正式发布”。在 niefeng712/wind-movie 完成代理切换、搜索和播放恢复，验证通过后发布 Windows 和 Android v3.3.2，核验旧版检查更新与原地升级，保留片源、历史和设置。**最新指令为写交接后停下；尚未合入 main、未发布，最新正式版仍为 v3.3.1。**

有可用线路时，代理开关冷启动、播放中双向切换和代理退出后均可恢复；临时 403、并发搜索、首清单 502、分片断流、回拖超过 60 秒、手动重试及同集换源不串片，保留进度、音量、静音、倍速。接口、HLS 和普通媒体分别验证，记录耗时、首帧、卡顿、恢复和连续 60 分钟播放。分支全绿后合入，核验正式附件和升级路径。

## 2. 已完成改动清单

- 权威分支 https://github.com/niefeng712/wind-movie/tree/fix/network-recovery ，交接前代码头 fdfadf35e5e48ec64c1e9c0a9cdcc9682d78c3b6。最后核对 main 和 v3.3.1 为 908ab8af7a54aab22c766c3e8eb75d99fdcc927a，无 v3.3.2 标签。计划 docs/plans/2026-12-30-network-recovery.md。本地旧只读审查进度已过期。
- 628b0c0 至 a1b776a：src-tauri/Cargo.toml、src-tauri/src/network.rs 和 main.rs 增加网络配置指纹、代次、连接池失效、fetch_feed 双路错峰、MediaRequest/MediaPreferences 分播放树和源站学习完整传输成功线路、异步有界媒体转发、Range、断开取消和清单兼容。src/services/feedNetwork.ts、vodAdapter.ts、src/types/movie.ts、src/components/CatalogView.tsx、SearchModal.tsx、PosterCard.tsx 区分临时和业务禁搜、逐源结果和取消、年份冲突校验、格式与海报。src/components/PlayerView.tsx、src/services/playback.ts、sourceSpeed.ts 实现首清单 loadSource 重发、稳定后重置恢复额度、回拖检测、同集重试位置和测速。
- fc8fe71、33321e6、c044dfd：tests/catalog-switch.test.ts 区分代理重置与片库请求；tests/switch_player.py 区分测速与播放，补迟到搜索。src-tauri/src/main.rs 增加隔离子进程代理开关、旧连接与慢线路取消测试。src/services/vodPrefetch.ts、PlayerView.tsx、tests/prefetch.test.ts 首片优先、卡顿和弱网退让。server.ts、src/services/webRelay.ts、tests/web-relay.test.ts 处理无后缀子清单、重定向逐跳校验、空闲超时及断流。
- 93577b3：src/services/vodAdapter.ts 的 networkChanged、CatalogView.tsx 去重手动刷新，sourceSpeed.ts 修复变体测速，tests/switch_player.py 解除模拟源恢复后的阻塞。src/services/update.ts、src/components/SourceManagerView.tsx、scripts/android/MainActivity.java、WindUpdatePlugin.java 校验正式 APK 路径、大小、SHA-256、包名、版本和已安装签名，调用系统安装确认。下设 .github/workflows/release.yml 安装权限、verify.yml 分支 Android Java 编译。配套 tests/catalog-search.test.ts、speed.test.ts、update.test.ts。
- 7cb3a0e、dc5bede、516ea0a：补 Android 接口与 HLS、MP4 首次故障用例；tests/playback_endurance.py 与 verify.yml 可选 endurance=true 一小时合成视频 1 倍速测试；package.json、src-tauri/Cargo.toml、src-tauri/tauri.conf.json、src/components/SourceManagerView.tsx 已同步 3.3.2，RELEASE_GUIDE.md、release.yml 已补说明。改版本不等于发布。
- fdfadf3：scripts/android/WindTransportPlugin.java 和 MainActivity.java 注册限并发、限时、限体积、可取消的原生直连 GET；tests/switch_player.py 改为 lavfi 单独生成 MP4，两个新增媒体用例并行。**原生直连插件尚未接入前端，普通媒体自动重试尚未实现。**

## 3. 已运行验证与真实结果

- 旧版历史 #52681747557、#52682590219 成功，仅覆盖 3.3.1。#52700672979 复现临时 403、错误年份、格式、首清单与原生清单头问题。#52701566105 原生通过、web 失败。后续部分旧任务被并发策略取消，只引用具体已完成步骤。
- #52703264888 Windows 29/29 通过。隔离环境变量代理实际 HTTP 请求，挂起代理经直连返回并取消约 1288ms，不代表系统代理或 TUN 实测。#52703759106 已看到前端单测、类型、构建、签名与发布门禁、Android Java 编译成功。
- #52704464387（516ea0a）失败：原生 29/29、Android Java 编译通过。前端 87 项通过、1 项失败：Android 自动接口回退“源请求失败：HTTP 502”。Chrome 逐源搜索/取消、首清单重发出帧、分片重试、同集换源与手动重试位置/音量/静音/倍速、桌面/移动预取与投屏用例通过。生成 MP4 时 ffmpeg 7.0.2 从 HLS 转封装 died with <Signals.SIGSEGV: 11>，两个新增媒体场景未运行到；fdfadf3 已换生成方式，待确认。
- 最新 https://github.com/niefeng712/wind-movie/actions/runs/52705311562 （fdfadf3）已触发，用户中断本地 gh run watch 后要求交接停下，**尚未读取最终结果**。中断读取不表示云端取消。尚未运行 endurance=true、实机系统代理/TUN、用户片源、Android 实机、覆盖安装和发布后验收。

## 4. 未完成事项与下一步第一条指令

**第一条指令：执行 gh run view 52705311562 -R niefeng712/wind-movie --json headSha,status,conclusion,jobs，若运行中先跟进；结束后用 gh run view 52705311562 -R niefeng712/wind-movie --log-failed 查真实失败。核对 main、fix/network-recovery、AGENTS.md 和本交接，不用文档提交前的旧 SHA 写入。**

1. 读取 tests/catalog-search.test.ts 末项、tests/switch_player.py 的 android_transport/file_recovery、WindTransportPlugin.java。src/services/vodAdapter.ts 的 readClientText 目前非 Tauri 仅 fetch；接入 Android 自动模式系统失败后原生直连，手动 system/direct 各自约束。WindTransport.get 参数 id、url、binary、可选 range，返回 status、url、data（文本或 Base64），取消用 cancel({id})。PlayerView.tsx 的 HLS 清单、分片、密钥需兼容 src/services/adFilter.ts 自定义 pLoader 和 vodPrefetch.ts 的 fLoader，保留 Range、取消、超时、签名与加密兼容。普通 MP4 目前 onError 直接报错，补有界同集重试，避免循环和误换源。
2. 按最新代码运行 gh workflow run verify.yml -R niefeng712/wind-movie --ref fix/network-recovery，跟进同一 SHA 的 web、native、android-compile 至结束；稳定后加 -f endurance=true 做长播。并发组会取消之前的同分支验证，不要抢跑。按第 1 节完成可用环境验收，明确未测项。复核版本、更新、权限、测试和发布说明；合入前清理分支临时 HANDOFF.md，确保最终代码通过验证。
3. 再核对 main 无并行冲突，按已授权范围非强制合入 main 触发 release.yml，不提前打标签。跟进 Windows、Android 构建、固定签名和正式发布。核对 releases/latest、latest.json、安装 EXE、便携 ZIP、APK 名称、URL 和 SHA-256、包名 com.niefeng712.windmovie、版本码 3003002、旧版更新与升级保留数据。旧版 Android 仍通过下载 APK 由系统确认，新版应用内安装仅对后续更新生效。

## 5. 关键约束与已排雷结论

- 仅在原 GitHub 仓库开发，不克隆或本地落地源码、脚本，不动 wind-movie-318 备份和系统代理，不用子代理。使用 gh api 与内存脚本，PowerShell 向 Node 传中文用 UTF-8，GraphQL createCommitOnBranch 带 expectedHeadOid 防覆盖。每阶段更新远端交接。
- 遵守远端 AGENTS.md。不在本地 Windows 编译、打包、安装工具链或运行 Vite、Cargo、Gradle。测试、编译、发布走 GitHub Actions。保留 scripts/android/sign_apk.py 固定证书校验、长期签名和签名隔离。禁止泄露凭据、私人源、签名播放地址及个人信息。
- 分支 push 不自动验证；main 源码改动触发发布。测速清单已不带 Range，测试用专用标记；模拟故障恢复须解除阻塞。接口成功、首字节或 Chrome 模拟桥均不等于设备实播。应用直连不保证绕开 TUN。
