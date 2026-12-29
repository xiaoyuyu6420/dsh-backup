# dsh-backup: Back up, restore, and migrate DeepSeek Harness

**Back up your DeepSeek Harness sessions, settings, and skills. Preview what will be restored before you replace anything.**

![dsh-backup](docs/assets/backup-header.svg)

[Online guides (Chinese)](https://xiaoyuyu6420.github.io/dsh-backup/) · [简体中文](README.md) · [Compatibility](docs/compatibility.md) · [Changelog](docs/CHANGELOG.en.md) · [Report a problem](https://github.com/xiaoyuyu6420/dsh-backup/issues)

## Make your first backup

**DSH Desktop:** Add `@xiaoyuyu6420/dsh-backup` in the in-app plugin manager.
**DSH Web:** Run:

~~~sh
dsh plugin --profile web add @xiaoyuyu6420/dsh-backup
~~~

Restart DSH. Open **Plugins → dsh-backup → Back up now**, or run `/backup` in a session. The default folder is **Desktop → DSH Backups**.

**Using DSH 0.3 RC?** Use dsh-backup **0.15.0 or a newer compatible build**; DSH rejects 0.14.8. Check the published version on [npm](https://www.npmjs.com/package/@xiaoyuyu6420/dsh-backup) and the [compatibility notes](docs/compatibility.md). GitHub Releases can lag behind npm.

**Moving to DSH 0.4.0-rc.1?** Back up and verify your data before starting the new host. Use dsh-backup **0.15.2** for this RC. Version 0.15.1 is incompatible.

The backup covers sessions, settings, and skills inside the DSH data directory only. Back up external shared skills and project skills separately.

## When you need it

| What happened | What to do |
| :--- | :--- |
| **A session is missing** | Find the archive name with `/backup list`, then run `/backup restore <archive> --dry-run`. Restore that same archive, restart DSH, and open a session to check. |
| **Not sure the archive is intact** | Click Verify or run **/backup verify latest**. A checksum detects changes to the archive; only a test restore confirms that DSH can open a session. |
| **DSH will not start** | Double-click the restore launcher in the backup folder, or run **rescue.mjs** with Node.js. DSH does not need to be running. |
| **Moving to another computer** | Copy the archive and its companion files, then preview the restore on the new machine. By default, only known credential paths are redacted. If you changed those rules or made a credentials-only backup, check the archive before sharing or syncing it. |

To back up every 12 hours, run **/backup auto 12**.

## Step-by-step guides (Chinese)

[Back up before updating DSH](https://xiaoyuyu6420.github.io/dsh-backup/backup-before-upgrade/) · [Move DSH to a new computer](https://xiaoyuyu6420.github.io/dsh-backup/move-dsh-to-new-computer/) · [Restore when DSH will not start](https://xiaoyuyu6420.github.io/dsh-backup/restore-dsh-when-it-wont-start/)

## Backup overview

![Backup overview showing the latest archive, verification, and restore](docs/assets/backup-overview-zh.png)

[Install and upgrade](docs/INSTALL.md) · [Advanced configuration](docs/advanced.zh.md) · [Troubleshooting](docs/troubleshooting.zh.md) · [Contributing](CONTRIBUTING.md) · [MIT](LICENSE)
