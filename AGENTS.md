# 项目协作约定

用户于 2026-12-29 明确要求：沿用原 GitHub 项目修改代码，通过 GitHub Actions 编译并发布 Release，本地 Windows 不再编译或打包。

- 原仓库为 `niefeng712/wind-movie`，Windows 和 Android 构建使用 `.github/workflows/release.yml`。
- 本地不运行生产构建、编译、打包或安装工具链，包括 Vite、Cargo、临时 Rust 验证程序及 Android Gradle；需要编译的测试放入 GitHub Actions。
- 本地可以检查和编辑代码、进行 Git 操作、读取日志，以及核对发布附件哈希和签名。跟进云端测试与构建到完成后，再确认发布结果。
- 不使用子代理，除非用户后续明确改变这一要求。
- Android 从 v3.2.7 起使用现有长期签名及 Secrets，保留 `scripts/android/sign_apk.py` 的固定证书校验，不因构建失败更换证书。旧调试签名迁移前应导出并确认完整备份可用。
