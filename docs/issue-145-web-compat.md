# #145：0.2.3 alpha 的 Web 备份入口

修复提交 `3eb089b` 已推送，准备随 0.14.6 发布。调查日期：2026-12-01；基线 main：
`88975d10dd7421d782239699bd80539013f5c8e6`（package 0.14.5）。
使用 Linux、Node **24.22.3**、Chromium **151.0.7922.173**；只用全新临时 profile 和合成文件。

## 复现和根因

[报告 #145](https://github.com/xiaoyuyu6420/dsh-backup/issues/145) 未填写插件版本，
宿主写作 `0.2.3-alpha`。核对官方 npm 发行：裸版本不存在，实际有
`0.2.3-alpha.1`、`.2`、`.3`；查询时 `latest` / `next` 为 `0.2.2-rc.5`，`alpha` 为 `.3`。

0.14.4 npm 包与 main 0.14.5 均能在 alpha.2 / alpha.3 正常安装并启用。
实际浏览器成功加载客户端资源，插件组件显示 Running，`backupPanel/status` 返回成功；
但插件详情页没有备份面板。因此不是安装闸门、版本范围或客户端资源缺失。

官方已发布包的源映射给出具体变化：rc.5 的
`dsh-client-ui-settings-plugins/src/client/index.ts` 声明 `settings.plugins.tab`；
alpha.1 起移除了该界面。插件仍仅等待这个旧位置，不会报错，却永远不注册可显示的面板。
新插件管理器的 `slot-contract.ts` 明确提供按 npm 包名索引的 `plugins.bundle.config`。

修复只增加该公开位置的注册，复用原组件、翻译和 RPC 注入；保留旧标签页及挂载失败时的可见降级页。
不修改版本范围、安装/启用行为、备份和恢复算法。

## 对照矩阵

| DSH | npm 0.14.4 / main 0.14.5 基线 | 本地修复 |
| --- | --- | --- |
| 0.2.2-rc.5 | 旧 Settings → Built-in plugins → Backup 能打开并完成备份、归档内容及校验验证 | 新 Plugins 详情页和旧入口均验证 |
| 0.2.3-alpha.2 | 两个基线均安装、RPC 正常，但无面板 | 新详情页完整备份验证通过 |
| 0.2.3-alpha.3 | 两个基线均安装、RPC 正常，但无面板 | 新详情页完整备份验证通过 |
| 0.2.3-alpha.1 | 官方安装的 CLI 在插件命令执行前报 `EntryValidationError` 缺失 | 无法完成宿主验证，没有改宿主依赖绕过 |

alpha.1 的独立阻碍：`dsh-app-boot@0.2.3-alpha.1` 从
`@deepseek-ai/cordis-plugin-loader` 导入 `EntryValidationError`，其声明的 `~1.1.0`
解析到 `1.1.0`，该包未导出此名称。空 profile 上 `dsh plugin --profile web list`
同样失败，尚未安装 dsh-backup；不能将此错误归到本插件，也不能据源码推断 alpha.1 已兼容。

## 可重复的真实浏览器检查

先准备 Node 24.22.3、pnpm（在 PATH 中）、目标 DSH 安装及 Playwright/Chromium。以下工具目录仅供测试，
不要指向真实 DSH profile；脚本自身无论调用环境如何都新建隔离 HOME / DSH_HOME。

```sh
# 安装到独立工具目录；替换宿主版本即可对照 rc.5 / alpha.2 / alpha.3。
npm install -g pnpm@11.24.0
npm install --prefix /tmp/dsh-backup-web-tools --no-package-lock \
  @deepseek-ai/dsh@0.2.3-alpha.3 playwright
/tmp/dsh-backup-web-tools/node_modules/.bin/playwright install chromium

# 在本仓库执行；默认打包当前工作区，再走正常 dsh plugin add。
DSH_E2E_HOST_ROOT=/tmp/dsh-backup-web-tools/node_modules/@deepseek-ai/dsh \
DSH_E2E_PLAYWRIGHT=/tmp/dsh-backup-web-tools/node_modules/playwright/index.mjs \
node scripts/e2e-web.mjs
```

脚本通过真实浏览器完成：首次启动提示 → Plugins → 已启用的 dsh-backup →
打开面板 → 点击 Back up now；然后核对 RPC 列表、归档中合成文件的原始内容、校验结果和浏览器异常。
会停止自己启动的宿主和浏览器并清理临时目录。

可选环境变量：

- `DSH_E2E_PLUGIN_SPEC=@xiaoyuyu6420/dsh-backup@0.14.4`：直接测 npm 基线；也接受 tarball 的绝对路径。
- `E2E_WEB_SURFACE=legacy`：测 rc.5 的旧 Settings 标签路径。
- `DSH_E2E_CHROMIUM=/path/to/chromium`：使用系统 Chromium。
- `E2E_WEB_PORT=13151`：改端口以并行运行独立 fixture。
- `E2E_WEB_KEEP=1`：保留本次合成 profile、结果 JSON、启动日志及截图；结果给出目录。

## 回归与范围

`client-slots.test.mjs` 覆盖旧位置、新位置、两者共存，以及每种情况下的 Remote 挂载失败降级。
修复前 2/6 通过，修复后 6/6 通过，已加入普通 CI。
真实浏览器脚本需要独立安装浏览器。0.14.6 发布 PR 新增 `Web panel compat`，
在 Linux/macOS、Node 24.22.3 下运行 rc.5 / alpha.3 的真实页面验收；结果以该提交的 CI 为准。

其余本地结果：smoke **596/596**、settings **47/47**、client **63/63**、
review regressions **27/27**、Doctor/backup regressions **29/29**、tar tests **18/18**。
真实宿主 `e2e-host.mjs` 在 rc.5 / alpha.3 均 **75/75**，包含设置持久化、恢复预览、
Doctor 隔离与修复、超限会话、升级快照、加密、Rewind、外部会话导入及宿主严格解码。
复查注册生命周期、降级组件、包名关联、打包同步及旧入口，未发现新增阻塞问题。

上述本地阶段未验证 macOS、Windows；发布 PR 的 macOS 浏览器和 Windows 回归覆盖以对应 CI 结果为准。
本轮未验证 Safari、桌面版客户端或真实报告者的数据与 profile。
报告者没有提供完整 alpha 后缀/插件版本；Linux 的匹配症状和根因已复现，不能据此保证覆盖其机器上的所有问题。
浏览器验证覆盖安装、启用、面板和实际备份，不涵盖每一个 UI 按钮。
