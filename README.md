# dsh-backup：DeepSeek Harness 备份、恢复与换机迁移

**升级 DeepSeek Harness（DSH）、换电脑或误删会话？先备份本地会话、设置和技能，再预览恢复。**

![dsh-backup](docs/assets/backup-header.svg)

[![npm](https://img.shields.io/npm/v/@xiaoyuyu6420/dsh-backup?label=npm)](https://www.npmjs.com/package/@xiaoyuyu6420/dsh-backup)
[![CI](https://github.com/xiaoyuyu6420/dsh-backup/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/xiaoyuyu6420/dsh-backup/actions/workflows/ci.yml)

[在线指南](https://xiaoyuyu6420.github.io/dsh-backup/) · [English](README.en.md) · [兼容性](docs/compatibility.md) · [更新记录](docs/CHANGELOG.md) · [报告问题](https://github.com/xiaoyuyu6420/dsh-backup/issues)

## 先备份一次

**DSH 桌面端**：在应用的插件管理器里添加 `@xiaoyuyu6420/dsh-backup`。
**DSH Web**：运行：

~~~sh
dsh plugin --profile web add @xiaoyuyu6420/dsh-backup
~~~

重启 DSH，打开 **插件 → dsh-backup → 立即备份**，或输入 `/backup`。默认目录在 **桌面 → DSH Backups**。

备份范围仅限 DSH 数据目录内的会话、配置与技能；数据目录外的共享技能和项目技能请另行备份。

**使用 DSH 0.3 RC？** 需要 dsh-backup **0.15.0 或更新的兼容版本**；0.14.8 会被宿主拒装。先在 [npm](https://www.npmjs.com/package/@xiaoyuyu6420/dsh-backup) 看已发布版本，再核对[兼容性](docs/compatibility.md)。GitHub Releases 的版本可能落后于 npm。

**准备升到 DSH 0.4.0-rc.1？** 请使用 dsh-backup **0.15.2**。0.15.1 不兼容。升级后的 DSH 即使能打开，也会跳过旧版备份插件，定时备份不会运行。请在**启动新版前**，用受支持的旧版 DSH 新建并校验一份备份，最好再做一次隔离恢复验证。

## 出问题时怎么做

| 遇到的事 | 下一步 |
| :--- | :--- |
| **误删会话，想恢复** | 用 `/backup list` 找到文件名，再运行 `/backup restore <归档名> --dry-run`。确认后恢复同一份，重启 DSH，打开一条会话检查。 |
| **不知道备份还能不能用** | 点「校验」或用 **/backup verify latest**。校验只能证明归档没变；要确认会话能打开，需要在隔离环境里试恢复。 |
| **DSH 已经打不开** | 打开备份目录，双击「点我恢复」，或用 Node.js 运行 **rescue.mjs**。不需要启动 DSH。 |
| **要换电脑** | 带走归档和配套文件，在新机上先预览再恢复。默认只脱敏已识别的凭据路径；如果改过脱敏规则或单独备份凭据，先检查归档里有什么，再分享或同步。 |

想定时备份？输入 **/backup auto 12**，每 12 小时跑一次。

## 按问题找教程

[DSH 升级前怎么备份](https://xiaoyuyu6420.github.io/dsh-backup/backup-before-upgrade/) · [DSH 换机怎么迁移](https://xiaoyuyu6420.github.io/dsh-backup/move-dsh-to-new-computer/) · [DSH 打不开怎么恢复](https://xiaoyuyu6420.github.io/dsh-backup/restore-dsh-when-it-wont-start/)

## 中文界面

![中文控制台：最近备份、归档校验和恢复入口](docs/assets/backup-overview-zh.png)

[安装与升级](docs/INSTALL.md) · [配置与命令](docs/advanced.zh.md) · [故障排查](docs/troubleshooting.zh.md) · [开发与发布](CONTRIBUTING.md) · [MIT](LICENSE)
