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
3. 所选平台构建成功且必需附件均已上传后，流程会生成 latest.json 并公开 Release。失败时检查 Actions 日志，保留草稿以便重试。v3.2.2 仅发布 Windows 和 Android。

## 二、关于「直连播放」与「内置跨域中转」的说明

- **不需要挂 VPN / 梯子**：界面中的「跨域中转」并非网络翻墙代理，而是网页版自带的一段服务端转发代码，仅用于解决个别视频站未开启浏览器 CORS 跨域头时的播放拦截。
- **默认直连播放**：大多数开源与常规 HLS 源无需开启中转即可直接流畅播放。
- **客户端无跨域限制**：通过上述流水线打包出来的 Windows `.exe`、macOS `.dmg`、Android `.apk`、iOS `.ipa` 客户端直接访问源站，不受浏览器 CORS 限制。
