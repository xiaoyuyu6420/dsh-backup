# dsh-backup 0.14.6

修复 DSH 0.2.3 alpha 中安装、启用都正常，但看不到备份面板的问题（#145）。
新入口是 `dsh web` → Plugins → `@xiaoyuyu6420/dsh-backup` 详情页；
旧宿主的 Settings → Plugins → Backup 标签仍保留。后台暂时连接失败时也保留可见提示。

本版也包含 0.14.5 的有界会话验证修复（#143）：资源超限显示「未验证」，仍纳入归档，
不会误进修复名单或单独暂停轮换；真正损坏的会话继续隔离并保护旧备份。
自动备份会区分未验证、归档不完整和致命失败。0.14.5 有 Git 标签，但其 npm 发布失败，
因此从 npm 0.14.4 升级到本版会同时获得这两组修复。

归档格式和宿主版本范围不变。全部测试使用临时 profile 与合成数据。
Linux / Node 24.22.3 下 rc.5、alpha.2、alpha.3 的真实浏览器备份、归档内容与校验通过，
rc.5 / alpha.3 的宿主端到端测试各 75/75。新发布 PR 另设 macOS/Chromium 同入口验证。
alpha.1 的官方安装在插件命令前因宿主缺少 `EntryValidationError` 导出失败，未确认兼容。
本轮不将 Chromium 结果等同于 Safari、桌面客户端或报告者真实 profile 验证。

版本是否已实际发布，以 npm registry 为准；Git 标签和通过的测试不代表上传成功。
