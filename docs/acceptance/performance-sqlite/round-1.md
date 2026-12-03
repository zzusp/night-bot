# 独立 SQLite 性能统计：第 1 轮本地验证

Windows 11 / Node.js v24.19.0，`feature/performance-sqlite` 基于 `e410569a5a60d3012a930bd99c10026037387afb` 的未提交工作树。另有独立的历史任务复核 `goal.md` 改动，不属于这次存储变更。受测实现的 SHA-256 前缀：`performance.js` `48b451f83ef9`，`store.js` `1971576af0c5`，`performance-sqlite.js` `11270525bdf2`，`performance-import-worker.js` `feec1a1e6446`。

- 专项 55 通过、1 失败。通过项覆盖真实 Router 和任务停止时的计量接线、旧数据优先级、半途失败回滚、SQLite 损坏时业务仍可写、原观测去重、精确 trace 范围及事务淘汰。失败用例 `test/pi-task-observation-service.test.js` 期望 1 次模型请求、实际 3 次；用同一 Node 和改动前的 `store.js`、`performance.js` 复现。没有改该断言。`pnpm check` 和 `git diff --check` 通过。
- `pnpm test:runtime` 不绿：报告附件冷重启、SDK 重试和历史冻结问题等检查失败，抽取 5 个代表用例回到原版均失败；未对其余红项逐条归因。套件在 `task-session-service-native.test.js` 打完最后一个用例后未退出，此前已报告资源关闭超时；停止该轮测试并核对进程退出，未取得全套终态。全量 `pnpm test`、Linux 隔离与 UAT 未运行。
- `node docs/acceptance/performance-sqlite/scripts/large-legacy-store.mjs` 通过。隔离的旧 JSON 为 221,401,327 字节（211.1 MiB），导入 2,700,001 条去重记录；同一繁忙分区有约 45 万条旧记录。首导约 12.34 秒，原文件 SHA-256 不变。之后使该合成旧文件不再是有效 JSON，冷启在约 9 ms 完成，仍能查到新增数据且识别旧重复事件，证明不会重扫旧源。

| 40 笔同分区增量写入 | 小库 | 迁移后大库 |
| --- | ---: | ---: |
| 单笔耗时中位数 | 1.40 ms | 1.35 ms |
| 单笔耗时 p95 | 2.09 ms | 2.00 ms |
| 40 笔共新增 WAL | 2.24 MiB | 2.38 MiB |

这些数字来自本机合成负载，验证的是正常写入不重写整库，不是 UAT 磁盘延迟或堆水位结论。首导仍在隔离线程解析旧文档，需要额外内存与磁盘空间；精确日汇总和历史去重仍会增长。本轮未迁移实际数据，也未提交、发布或重启 UAT。
