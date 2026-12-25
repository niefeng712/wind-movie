# 風的影视屋（wind-movie）四端打包与 Release 发布指南

## 桌面更新迁移（发布前必读）

- 使用 Tauri 2 官方 signer generate 在仓库外生成密钥对，离线备份。将公钥文件内容存入仓库变量 `WIND_UPDATER_PUBLIC_KEY`，私钥内容与密码分别存入 Actions Secrets `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。不要提交私钥。未配置时桌面签名构建停止，本地无公钥构建不启用升级。
- 每次发布使用新的版本号，确保 package.json、Cargo.toml、tauri.conf.json、源管理页当前版本和标签一致。旧安装版需首次手动覆盖迁移；Windows 便携版不支持原地替换。macOS 应先将应用放入可写的应用目录。更新签名不替代系统代码签名或公证。
- 桌面端读取独立的 update-平台-架构.json，不使用通用 latest.json。只为当前实际构建的架构上传更新包；缺包时不使用其他平台附件。Windows 安装版使用 quiet，macOS 使用签名应用归档。
- 发布前用两个连续测试版本验证升级、重启和用户数据保留；另测断网、错误签名与缺包。Android 需相同签名及系统确认，iOS 未签名 IPA 需另行签名安装。

本项目已内置完整的 GitHub Actions 自动发布流水线（`.github/workflows/release.yml`），同步到 GitHub 仓库 `niefeng712/wind-movie` 后即可自动编译并发布四个平台的安装包：

| 平台 | 产物文件 | 说明 |
| --- | --- | --- |
| Windows | `wind-movie-<tag>-windows-x64-setup.exe` | NSIS 安装包 |
| Windows | `wind-movie-<tag>-windows-x64-portable.zip` | 免安装便携版 |
| macOS | `wind-movie-<tag>-macos.dmg` | macOS 安装镜像 |
| macOS | `wind-movie-<tag>-macos-app.zip` | `.app` 压缩包 |
| Android | `wind-movie-<tag>-android.apk` | 安卓手机 / 平板 / 盒子安装包 |
| iOS | `wind-movie-<tag>-ios-unsigned.ipa` | 未签名包，可用 AltStore / Sideloadly / TrollStore 自签安装 |

## 一、如何自动发布 Release

1. 先通过 AI Studio 的 GitHub 按钮将项目同步到你的 GitHub 仓库（例如 `https://github.com/niefeng712/wind-movie`）。
2. 打开仓库后，用任意一种方式触发构建：
   - **方式 A（推荐）**：在本地或网页创建标签 `v3.0.0` 并推送：
     ```bash
     git tag v3.0.0
     git push origin v3.0.0
     ```
   - **方式 B**：进入 GitHub 仓库 → **Actions** → **Build and Release Multi-Platform** → **Run workflow** → 输入版本号（如 `v3.0.0`）点击运行。
3. 等待大约 10–15 分钟，全部 4 个任务完成后即可在仓库的 **Releases** 页面直接下载 `.exe`、`.zip`、`.dmg`、`.apk`、`.ipa`。

## 二、关于「直连播放」与「内置跨域中转」的说明

- **不需要挂 VPN / 梯子**：界面中的「跨域中转」并非网络翻墙代理，而是网页版自带的一段服务端转发代码，仅用于解决个别视频站未开启浏览器 CORS 跨域头时的播放拦截。
- **默认直连播放**：大多数开源与常规 HLS 源无需开启中转即可直接流畅播放。
- **客户端无跨域限制**：通过上述流水线打包出来的 Windows `.exe`、macOS `.dmg`、Android `.apk`、iOS `.ipa` 客户端直接访问源站，不受浏览器 CORS 限制。
