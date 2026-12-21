# DeepSeek Harness（DSH）怎么备份？升级前先做这一份

如果你正要更新 DSH，先给当前还能正常打开的会话留一份快照。**备份完成、归档校验通过、会话能重新打开，是三件不同的事。** 升级前最值得花时间确认的是第三件。

## 先做一份备份

桌面端在应用内的插件管理器添加 `@xiaoyuyu6420/dsh-backup`。Web 版在系统终端运行：

~~~sh
dsh plugin --profile web add @xiaoyuyu6420/dsh-backup
~~~

重启 DSH，在插件面板点「立即备份」，或在 **DSH 会话里**输入 `/backup`。默认保存到桌面的 **DSH Backups**。使用 DSH 0.3 RC 时，先查看[兼容性表](../compatibility.md)；0.14.8 不适配该系列，不要绕过安装检查。

## 看结果，不只看有没有文件

| 要确认什么 | 怎么看 |
| --- | --- |
| 这次有没有把需要的文件带上 | 看面板里是否有会话隔离、遗漏或扫描未完成的提示。核对工作区、共享技能、项目技能是否在 DSH 数据目录内；目录外的东西单独备份。 |
| 复制来的归档有没有变化 | 用面板「校验」复查，或在刚做完且未生成其他归档时运行 `/backup verify latest`。v0.15.0 的新归档写完会自动校验。 |
| 更新失败时会不会真的读得回来 | 先预览，再在隔离环境恢复一份，启动 DSH，打开你最在意的一条旧会话。归档校验无法代替这一步。 |

## 给自己留一条退路

把选中的归档和同名配套文件一起复制到别处。不要把唯一副本留在同一块盘；如果归档加了密，还要保留同名 `.encrypted.json` 和口令，口令不要跟归档放在一起。确认副本能用前不要删除旧档。

如果你打算顺便换机器，按[换机迁移指南](move-dsh-to-new-computer.md)核对覆盖范围和凭据；如果升级后 DSH 启不来，直接看[进程外救援](restore-dsh-when-it-wont-start.md)。

[项目首页](../../README.md) · [npm 安装包](https://www.npmjs.com/package/@xiaoyuyu6420/dsh-backup) · [v0.15.0 发布说明](https://github.com/xiaoyuyu6420/dsh-backup/releases/tag/v0.15.0)
