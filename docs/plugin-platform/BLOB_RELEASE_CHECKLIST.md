# 插件 Blob 发布检查清单

> 适用：修改 `src-tauri/src/infrastructure/plugins/blob/`、`storage.blob` 权限、
> `sdk.blob`、Blob 设置页或本文所述冻结参数时。BLOB-15 的故障矩阵与 BLOB-16
> 的审计/诊断是发布门槛：任何一项失败都不得发布。
> 命令默认在仓库根执行；Windows 上 Rust 测试需要
> `BILIMUSIC_WINDOWS_TEST_MANIFEST=1`（见 `docs/DEVELOPMENT.md`）。

## 1. 参数与文档一致

- [ ] 改动冻结参数时，同一次评审内更新 `docs/PLUGIN_BLOB_STORAGE.md` §3、
      issue #126 与 `blob/params.rs`，三处数值一致。
- [ ] 新增错误码时同步 `docs/PLUGIN_BLOB_STORAGE.md` §5、
      `docs/plugin-platform/SDK.md` 的配额/错误码表与 `interface/plugin_blob.rs`
      的 `failure` 映射。
- [ ] 数据库 schema 变更递增 `blob/schema.rs::VERSION`，并提供从上一版本的
      迁移；升级路径有测试。

## 2. 自动检查（可复现）

```sh
npm run test:rust -- blob::                      # 数据面、根迁移、审计、诊断
npm run test:rust -- blob_performance_spike -- --ignored --nocapture
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo fmt --check --manifest-path src-tauri/Cargo.toml
npm run bindings:check
npm test
npm run build
```

- [ ] 全部通过。`blob_performance_spike` 打印的写入/读取吞吐、随机读 p95、
      10k 对象耗时与逻辑=物理字节数记入 PR 描述；相对
      `docs/PLUGIN_BLOB_STORAGE.md` §8 的基线明显回退时说明原因。
- [ ] 故障矩阵至少覆盖并保持绿色：
  - `audit_upgrade_purges_before_first_plugin_call`
  - `audit_snapshot_counts_pending_chunks_until_gc`
  - `a_failed_chunk_write_keeps_the_last_committed_object`
  - `a_chunk_rename_failure_removes_the_temporary_file`
  - `an_upload_append_failure_keeps_the_accepted_offset`
  - `upload_retry_replaces_only_an_uncommitted_tail`
  - `upload_retries_after_short_write_and_metadata_failure`
  - `a_failed_finish_survives_a_restart_and_keeps_the_old_revision`
  - `a_corrupted_chunk_is_never_served`
  - `concurrent_writers_with_one_expected_revision_commit_once`
  - `a_corrupted_source_chunk_aborts_migration_before_the_switch`
- [ ] 完整性抽样保持 1%、上限 100 chunk，抽样均匀覆盖对象且不随对象数线性增长。

## 3. 人工验收

- [ ] **Windows 根迁移**：有对象时迁移到另一固定盘；确认复制期间读写返回
      `storage_migrating`，完成后数据可读；删除旧副本后旧目录消失；拔盘/中断后
      重启仍指向可用的旧根，且目标半成品被清理。
- [ ] **配额**：默认 20 MiB；授予 50/100/200/512 MiB 后 `blob.usage` 立即反映；
      降档只回收 `cache: true` 对象，非缓存对象仍超出时写入返回 `storage_full`。
- [ ] **清理与卸载**：设置页清理保留授予并撤销读租约；卸载勾选“同时清除私有数据”
      后配额回到默认值；未勾选时数据与授予保留。
- [ ] **审计**：授予、清理、迁移、失败码在重启后仍可导出；记录中没有 key、
      hash、内容或路径。保留最近 7 天及最新 1,000 条记录的并集，导出最多 200 条。
- [ ] **诊断导出**：设置页“复制诊断信息”得到的 JSON 只含允许列表字段；
      用 `grep` 检查不含存储根路径、对象 key、chunk 哈希或内容。
- [ ] **界面**：浅色/深色主题、桌面窄窗口、移动端布局、车机大屏下按钮不溢出、
      点击区域足够；从未使用时隐藏入口，有审计记录或待回收数据块时仍可复制诊断；`prefers-reduced-motion` 不影响状态反馈。

## 4. 产物

- [ ] PR 描述包含：参数/错误码变更、迁移与回滚路径、故障矩阵结果、性能基线、
      未覆盖的平台与原因。
- [ ] 诊断样例为脱敏后的实际导出，截图按 `docs/e2e.md#截图证据` 采集，均不进入
      git。
