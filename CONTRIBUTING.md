# 开发与发布

仓库首页讲用户怎么用；本页是维护入口。**代码进主分支不等于已发布，校验成功不等于恢复后会话可读。**

## 1. 开发与自检

使用 [.node-version](.node-version) 中的 Node 和 [package.json](package.json) 中指定的 pnpm。

~~~sh
pnpm install --frozen-lockfile
npm run build         # 修改 src/ 后重建并提交 lib/client.js
npm run check         # 核对产物、跑核心回归
npm run pack:release  # .release/plugin.tgz 和对应 SHA-512，不发布
~~~

## 2. 同一份包跑验收

开 PR，跑 [CI](https://github.com/xiaoyuyu6420/dsh-backup/actions/workflows/ci.yml)；它和发版都调用 [Verify package](.github/workflows/verify.yml)，没有另外一套简化测试。

| 验收 | 挡住什么 |
| :--- | :--- |
| Node 20 / 22 核心回归 | 产物与源码不同步、恢复保护或设置行为回退 |
| Linux / macOS，固定四个 DSH 版本 | 正常装包、旧/新 Web 入口、中文、窄屏、校验、取消和确认恢复 |
| Linux 原地升级 | 从已发布的基线版本升级，检查自定义设置、旧归档预览和新备份 |
| Windows 原生 tar | 锁定运行日志、不可跳过的会话、大归档互操作 |
| Linux / macOS / Windows 恢复失败 | 损坏归档不能覆盖现有数据；挪开原目录后解压中断，必须自动恢复原目录并清理半截文件 |
| Linux RC 宿主 | 宿主启动、RPC、会话严格解码、备份与恢复保护 |

本地可把 DSH 包目录设为 **DSH_E2E_HOST_ROOT**、待测包的绝对路径设为 **DSH_E2E_PLUGIN_SPEC**，用 **npm run test:host** 或 **npm run test:web** 跑相同入口。改发版基线时同步更新 **scripts/e2e-upgrade.mjs** 中的已发布版本。浏览器还需要 Playwright 的 **DSH_E2E_PLAYWRIGHT**；脚本只使用临时目录和测试数据。

[Host compat](https://github.com/xiaoyuyu6420/dsh-backup/actions/workflows/compat.yml) 追踪 DSH npm 的 latest，只负责发现上游变化，不替代固定版本验收。Windows tar 通过不等于 Windows GUI 通过。

## 3. 发布与复验

1. 提 PR 更新 **package.json** 的版本和 **docs/releases/<版本>.md**；通过验收后合并。
2. 从 **main** 手动运行 [Release npm + GitHub](https://github.com/xiaoyuyu6420/dsh-backup/actions/workflows/publish.yml)，输入版本（不带 v）。打 tag 不再触发发布。
3. 发版重新跑同一套验收，先将通过验收的包放到 npm 的 **candidate-<版本>**。用 npm 上的**固定版本**全新安装并跑 Web 验收，通过后才更新 **npm latest** 和 **GitHub Release Latest**。候选包能被指定版本安装，但不会替换默认安装。
4. 最后核对 npm 默认安装版本、GitHub Release 的 tag，以及是否需要更新第三方目录。不要把商店提交当成已收录。

如果只完成了一半，先看失败阶段。**同一个提交**重跑前先核对 npm 与候选包 SHA-512；一致可继续，不一致就改版本走 PR，不覆盖原包。若 npm 已更新但 GitHub Release 失败，标记为「部分发布」，修复后补齐；不要把 npm 命令成功当成整次完成。发布 job 需要有权限的 **NPM_TOKEN**；不要把凭据放进仓库或日志。

用户可见的状态统一为：**线上版本 / 开发提交 / 实测与未测 / 下一步**。
