# 風的影视屋（wind-movie）打包与 Release 发布指南

## 安装与更新限制

- 默认沿用现有打包方式，无需配置生产签名材料。Windows 客户端可在应用内下载对应安装包并校验 GitHub 提供的 SHA-256，也可手动下载安装。macOS 需手动下载更新。
- Android 使用调试签名，签名变化时无法覆盖安装，卸载前请先备份数据。iOS 需另行签名安装。

| 平台 | 产物文件 | 说明 |
| --- | --- | --- |
| Windows | `wind-movie-<tag>-windows-x64-setup.exe` | NSIS 安装包 |
| Windows | `wind-movie-<tag>-windows-x64-portable.zip` | 免安装便携版 |
| macOS | `wind-movie-<tag>-macos.dmg` | macOS 安装镜像 |
| macOS | `wind-movie-<tag>-macos-app.zip` | `.app` 压缩包 |
| Android | `wind-movie-<tag>-android.apk` | 安卓手机 / 平板 / 盒子安装包 |
| iOS | `wind-movie-<tag>-ios-unsigned.ipa` | 未签名包，可用 AltStore / Sideloadly / TrollStore 自签安装 |

## 一、如何发布 Release

1. 统一 package.json、Cargo.toml、tauri.conf.json 和源管理页的版本号。推送到 main 时自动构建 Windows 和 Android，无需预先创建标签。
2. 需要手动触发时，在 Actions → Build and Release Multi-Platform → Run workflow 中选择 main。标签留空或填写与 package.json 一致的稳定版标签。仅在需要发布 Apple 平台时启用 `include_apple`。
3. 所选平台构建成功且必需附件均已上传后，流程会生成 latest.json 并公开 Release。失败时检查 Actions 日志，保留草稿以便重试。v3.2.5 仅发布 Windows 和 Android。

## v3.2.5 的片库、播放网络与 TVBox

- 在片库选择单个源后，从频道浏览电影、剧集、动漫、综艺、纪录片、短剧和体育。应用分批请求源站对应的分类，先显示已返回的片单。用“源站分类”选择电影解说、预告片等具体分类。标有“含子类”的大类会合并相关分类。未提供分类的源会按页查找匹配项。
- Windows 在“源管理”中分别设置接口和播放网络。播放默认自动选路。选择“优先直连”后，应用优先直连该源的 `.m3u8` 播放列表，遇到慢响应或特定错误时会尝试系统线路。无扩展名的 HLS 入口保留自动模式，普通视频及 Android 播放跟随系统。应用无法控制系统 TUN 或改变源站的地区政策。
- “添加数据源”支持 TVBox JSON 单站（type=1）、XML 单站（type=0），以及“TVBox 配置订阅”。后者按链接一次性导入配置中的站点，支持 JSON 配置和 XML 源列表。不会执行 Spider、JAR 或脚本。本地配置文件从“批量导入源”选择。

## v3.2.4 的源管理与数据迁移

- “添加数据源”可选择苹果 CMS v10 JSON 或 XML。使用源站提供的完整 XML 接口地址，例如 `https://example.com/api.php/provide/vod/at/xml/`。TVBox 的 `type=0` 源保留 XML 路径。
- “导出源”保存 JSON 配置。另一台设备打开“源管理 → 批量导入源 → 从本地文件导入”，选择该文件即可合并，重复地址会跳过。也支持 TVBox JSON 和 XML 源列表，例如 `<sources><source name="示例" url="https://example.com/api.php/provide/vod/at/xml/"/></sources>`。单页 RSS 片单没有订阅地址，请用接口链接添加。
- 发布包不包含个人添加的源。Windows 原地升级通常保留旧数据。如需迁移收藏和进度，请使用“导出完整备份”和“导入备份文件”。备份与源文件可能包含私人接口信息，请勿公开上传。
- Android 打包时从 `scripts/android/` 复制系统保存窗口插件。调试证书可能随构建变化，签名不同时无法覆盖安装。旧版导出无响应时，先保留旧应用和数据。如两端的源相同，可用 Windows 导出的源文件迁移片源，手机独有的收藏和进度需要另行备份。

## 二、关于「直连播放」与「内置跨域中转」的说明

- 网页版的内置中转处理浏览器跨域请求。Windows 的“接口网络”只控制片库请求，播放域名可能与片库域名不同，直连仍受系统 TUN 路由影响。
- 确认本人在允许播放的地区后，可将 Windows 地区限制提示中的播放域名设为直连再重试。若仍受限，请切换其他可用片源。
- 部分接口限制关键词搜索。标注“片单内”的结果来自已加载的片单和相关分类的前两页，可能不全。换源找不到同一期时保留当前播放。
