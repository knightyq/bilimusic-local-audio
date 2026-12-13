# 插件私有 Blob 存储：参数与边界

> 状态：参数默认值已确认（#126，2026-12-10），实现按本文推进；后续变化先改 issue，再改本文与常量。
> 范围：宿主侧 Blob 的数据边界、目录布局、冻结参数、错误映射与迁移规则。SDK 方法形状见 #126；Windows 根迁移由宿主设置页负责（#126 评审结论；bm-file-storage 不再作为插件交付）。
> 进度：P0 已实现 `put/get/stat/list/delete/usage`、`sdk.blob` 与 `storage.blob` 权限；P1 实现流式上传 `createUpload/write/finish`、上传 TTL 清理与 GC 宽限回收；P2 实现读租约 `openRead/read/closeRead`，租约固定 manifest 且 GC 跳过被固定的 chunk；P3 实现配额 grant（宿主命令 `plugin_blob_grant`，档位 50/100/200/512 MiB）与 cache LRU 清理；P4 实现卸载清理：用户选择“同时清除私有数据”时删除该插件的对象、chunk、上传与配额授予。P5 已实现 `storage.changed` 事件与 `sdk.blob.onChanged`，以及宿主设置页：按插件展示用量、授予档位、无对象时隐藏清理操作、按插件清理并说明后果。P6 实现 Windows 根迁移：设置页选择目标目录、复制并逐个校验 chunk、原子切换根配置、旧根保留与显式删除，以及中断恢复。P7 在 GC 回收或迁移完成后向受影响的插件实例补发 `storage.changed`（`kind` 为 `gc` / `migration`）。同时覆盖故障注入、完整性抽样与性能基准。P8 实现管理审计与脱敏诊断导出，保留最近 7 天及最新 1,000 条记录的并集。

## 1. 能力边界

Blob 是插件私有的二进制存储，不是通用文件系统。

| 做 | 不做 |
| --- | --- |
| 按 key 读写不透明字节，单插件命名空间隔离 | 插件间共享对象；给插件真实路径或目录列举 |
| 顺序流式写、随机读、读租约 | 随机写、就地修改 |
| 覆盖写产生新对象（对象级 COW） | chunk 级 COW（只作为未来设计约束） |
| 内容寻址去重、引用计数、GC | 跨插件去重、去重收益返还 |
| 逻辑用量与物理用量两条口径 | 应用层加密、MIME 嗅探、内容解析 |
| Windows 上由宿主设置页迁移 Blob 根 | 网络盘、可移动盘、其它平台的根迁移 |
| 设备本地数据 | 坚果云 WebDAV 同步、账号备份、跨设备迁移 |

宿主把内容当作不透明字节；安全依赖 OS 应用沙箱、文件权限与全盘加密。Cookie、令牌和账号凭据禁止写入 Blob。

Blob 永远属于设备本地：它不进入坚果云 WebDAV 同步或账号备份，账号切换也不复制对象，避免大文件撑爆同步空间。

## 2. 目录与元数据

```
<app_data>/plugin-blobs/
├── data/<pluginId>/chunks/<sha256>     # 内容寻址的 chunk；可迁移
├── uploads/                            # 未完成上传的临时数据，初始化时清理
├── index.sqlite3                      # 元数据；不随根迁移
├── blob-root.json                     # 根偏好；迁移后指向新 data 根
└── blob-migration.json                # 迁移日志；成功后删除，中断时用于回滚
```

- 根目录可在 Windows 上由宿主设置页迁移到用户选择的本地固定盘；迁移只移动 `data/`，`index.sqlite3`、`uploads/` 与两份配置文件留在应用数据目录。迁移是宿主自身的数据管理能力，不开放 `storage.manage` 之类的插件权限。
- `data/` 根写入 `.bilimusic-blob-root` 标记；删除迁移后的旧副本必须以该标记和配置中记录的旧根为准，避免误删用户选择的其它目录。
- `blob-root.json` 记录当前目录、上一份副本的位置及迁移时的块清单。重启后先从配置读取位置。原位置不可用时，恢复默认位置需要先逐块校验默认副本中的现有对象及租约引用的数据，校验失败则保留原配置，等待原磁盘重新连接。
- 迁移前写入日志。宿主按索引复制并校验数据块，切换成功后删除日志。复制中断后仅清理有标记且与记录匹配的副本。删除旧副本前重新校验当前数据。迁移、回滚和清理保留目录内的其他文件和链接。
- 文件操作使用同一把读写锁。写入从安装数据块到元数据提交持有共享锁，清理和迁移持有独占锁。迁移开始前等待已进入的读写完成，期间新请求返回 `storage_migrating`。这样用户清理时，正在完成的上传不会留下缺少文件的索引。
- 惰性初始化：用户从未使用 Blob 时不建目录、不开 SQLite；首次实际使用（BLOB-02 接入 `app.manage`）时才创建布局并清理遗留上传。
- 设备级隔离：每个安装实例一份；不按账号分区，账号切换不影响已存对象。
- 元数据表：`blob_object`（key、namespace、manifest、revision、publisher、时间）、`blob_chunk`（hash、length、refs）、`blob_object_chunk`、`blob_upload`（TTL、进度）、`blob_quota`（limit、policy、used）、`blob_gc`（宽限记录）。
- manifest 只存有序 `[{hash, length}]`；偏移由长度累加得出。

## 3. 冻结参数

| 参数 | 值 | 说明 |
| --- | --- | --- |
| 默认配额 | 20 MiB | 新插件未授权时的上限 |
| 授权档位 | 50 / 100 / 200 / 512 MiB | 用户授权预设；实际额度存字节数 |
| chunk 大小 | 1 MiB | 允许 256 KiB–4 MiB；由宿主决定，插件不能靠单次写入定义 chunk |
| 单次写入上限 | 1 MiB | `put` 与 `write` 的载荷上限 |
| 上传 TTL | 24 h | 过期上传由初始化清理与定时任务回收 |
| 单插件对象数 | 10,000 | 超限返回 `storage_too_large` |
| key 长度 | ≤256 字节（UTF-8） | 超限返回 `invalid_argument` |
| namespace 长度 | ≤64 字节（UTF-8） | 同上 |
| 列表分页 | 默认 100，最大 1,000 | 不返回内容 |
| GC 宽限 | 引用归零后 24 h | 初始化时与每小时各跑一次 |
| 读租约空闲 | 2 min | 每次 `read` 刷新；进程退出即释放 |
| 单插件读租约 | 8 个 | 超出时先回收最久未用的租约 |
| 单次读取上限 | 1 MiB | 与单次写入一致；省略 `length` 读取下一块 |
| 迁移余量 | `ceil(copyBytes × 1.1) + 256 MiB` | 不足返回 `storage_insufficient_space {required, available}` |
| 配额授予 | 用户选择档位，存字节数 | 宿主设置入口调用 `plugin_blob_grant`；插件不能自行选择 |
| cache 清理顺序 | `last_used_at` 升序，其次 `updated_at` | 只有 `cache: true` 的对象可被自动回收 |
| 审计留存 | 7 天或最近 1,000 条 | 记录授予、清理、迁移与失败码，不含内容、key 或路径 |

这些值集中为常量后，实现里不再出现字面量；调整参数必须同时改本文、issue #126 与常量，并补回归测试。

## 4. 写入与读取语义

- **写**：`createUpload → write* → finish`。`write` 的 offset 必须连续；`finish` 以 install-if-absent 写 chunk，EEXIST 视为去重命中。`put` 是单次便捷入口，受单次写入上限约束。
- **提交**：manifest 与 revision 在同一事务内提交；中断、超时或摘要不符不产生对象，临时数据由 GC 回收。
- **读**：`openRead` 固定 manifest generation 并持读租约，返回 `{id, sizeBytes, contentType?}`；`read({readId, offset, length?})` 支持任意 offset，单次最多返回 1 MiB，`closeRead({readId})` 释放租约。读租约期间 GC 不得删除活跃 chunk；租约空闲超时自动释放。
- **覆盖**：产生新 revision；旧 revision 不再按 key 寻址，旧 chunk 由引用计数回收。写入可带 `expected`：省略为 last-writer-wins，不匹配返回 `blob_revision_conflict`。
- **删除**：幂等；删除是标记 + 引用计数递减，物理回收交给 GC。
- **卸载**：默认保留私有数据（与 KV 设置一致），重装后可继续读取；用户选择“同时清除私有数据”时，宿主在一个事务里删除该插件的对象、chunk、上传、GC 记录与配额授予，再删除索引中的数据块与未完成上传的临时文件，并清掉进程内该插件的读租约。配额授予随数据删除，重装回到默认 20 MiB；从未使用过 Blob 的安装不会因卸载创建 `plugin-blobs/`。
- **发布者隔离**：对象行记录写入时的 `publisher`（签名目录中的 `entry.author`）与 `key_id`（目录签名密钥标识）。数据面调用先比较记录中的 publisher；不一致时整次调用返回 `permission_denied`，不返回内容、键列表或插件侧用量，数据保留给设置页清理。`key_id` 只记录不比较：它是全局目录密钥，会随信任 epoch 轮换，把它当作发布者身份会在一次正常轮换后让所有数据变成孤儿。当前 `.bmplugin` 没有包级签名，因此不记录 `signature`。隔离字段出现之前写入的对象在插件下一次写操作时按当前 publisher 回填；之后身份不同的实例无法读取或覆盖它们。设置页按插件 id 展示用量并清理，不受隔离影响。
- **配额与 cache**：写入前若 `已用 + 新对象` 超过配额，按 `last_used_at`（读取时间）从旧到新回收 `cache: true` 的对象，直到放得下；非缓存对象永不自动回收，仍超出时写入返回 `storage_full`。单对象大于配额同样返回 `storage_full`。宿主调低配额时立即按同一顺序清理 cache；`last_used_at` 在 `get` 与 `openRead` 时更新。
- **管理入口**：宿主设置页按插件展示已用字节与授予档位，读取走 `plugin_blob_overview`、授予走 `plugin_blob_grant`、清理走 `plugin_blob_clear`；授予或清理后向已订阅的插件实例补发 `storage.changed`。设置页同时显示当前存储位置：读取走 `plugin_blob_location`，选择目标走 `plugin_blob_pick_target`（原生目录选择器，返回 10 分钟单次 token），迁移走 `plugin_blob_migrate`，删除旧副本走 `plugin_blob_delete_previous_root`；根不可用时提供 `plugin_blob_reset_root` 恢复默认位置。孤儿 chunk 由 sweep 自动回收，不需要用户操作。没有对象时隐藏清理操作，仅在已迁移目录失联或有旧副本待清理时显示位置管理。还有审计记录或待回收数据块时保留诊断入口，物理用量计入尚未回收的数据块；只读取概览不会创建 `plugin-blobs/` 或初始化元数据库。磁盘剩余空间、低空间通知与跨消费者清理属于空间治理需求，Blob 只执行授予额度，不把 `storage_full` 与磁盘不足混用。
- **清理插件**（v0）：设置页的“清理插件”先选择插件 id，再进入确认页；确认页必须列明：删除该插件的全部对象（缓存与非缓存）、未完成上传与 GC 记录，无法撤销；插件下次使用时会重新生成数据；已授予的配额保留。宿主在一个事务里删除元数据并关闭该插件的读租约，插件正在进行的读取会失败并需重试；没有对象的插件不显示清理入口。`plugin_blob_clear` 保留 `blob_quota` 行并把 used/object count 归零，与卸载时的 `purge`（连同授予一起删除）区分。

## 5. 错误映射

| 场景 | 错误码 |
| --- | --- |
| key/namespace 形状不合法、offset 不连续 | `invalid_argument` |
| 未授予 `storage.blob` 或额度已撤销 | `permission_denied` |
| 超出对象数、key 或单次载荷上限 | `storage_too_large` |
| 超出当前配额 | `storage_full` |
| `expected` 与当前 revision 不符 | `blob_revision_conflict` |
| 迁移进行中 | `storage_migrating` |
| 目标盘空间不足 | `storage_insufficient_space {required, available}` |
| 平台未实现（例如非 Windows 的根迁移） | `storage_unsupported` |
| 保留数据属于其他发布者 | `permission_denied` |

错误消息不得包含真实路径或对象内容。诊断导出只包含允许列表字段：汇总用量、根状态（是否自定义/可用/有旧副本/迁移中）、按插件用量与最近 200 条管理审计；不包含路径、key、hash、revision 或内容。

## 6. 安全不变量

1. key 不能包含 `..`、绝对路径、NUL 或跨插件前缀；写入前规范化并拒绝逃逸。
2. chunk 路径只接受宿主计算的 SHA-256，不接受插件提供的文件名，也不跟随符号链接。
3. 插件 ID 复用时按发布者隔离：对象记录 `publisher` 与 `key_id`，挂载只比较 publisher；不匹配时数据面返回 `permission_denied`，数据保留并由设置页清理。`key_id` 随信任轮换变化，不参与比较；当前包格式没有包级签名，不记录 `signature`。
4. 迁移由宿主设置页发起：原生选择器返回一次性 `targetToken`，路径不进入插件；插件没有迁移权限，也不需要 `storage.manage`。
5. 缓存对象（`cache: true`）可被 LRU 清理；非缓存对象只能显式删除或用户清理。

## 7. 平台

| 平台 | Blob | 根迁移 |
| --- | --- | --- |
| Windows | 是 | 是 |
| macOS / Linux | 是 | 否（应用数据默认在用户盘） |
| Android / iOS / OHOS / 车机 | 是（应用沙箱内） | 否，显示“不支持” |

## 8. 实现顺序

1. 元数据库与目录布局、常量化参数。
2. 上传、去重提交、读租约与 revision。
3. 引用计数、GC、资源授权与配额执行、卸载清理。
4. SDK 写/读路径与 `storage.changed` 事件。
5. 根迁移状态机与路径安全（入口在宿主设置页）——已实现 Windows 根迁移、路径校验、复制校验、原子切换与中断回滚。
6. 设置页（Blob 占用与授予、无对象隐藏清理操作、清理插件、存储位置）；根迁移已在 P6 一并实现。
7. 故障注入、完整性抽样与性能基准。
8. 管理审计和脱敏诊断。发布前按 [Blob 发布检查清单](plugin-platform/BLOB_RELEASE_CHECKLIST.md) 复核。

故障注入矩阵（`src-tauri/src/infrastructure/plugins/blob/faults.rs` 提供测试期 I/O 故障注入与抽样校验）：

| 场景 | 回归测试 | 断言 |
| --- | --- | --- |
| 磁盘写满：安装 chunk 失败 | `a_failed_chunk_write_keeps_the_last_committed_object` | 旧 revision、用量与可读内容不变；失败写入不留下文件；重试成功 |
| 磁盘写满：上传追加失败 | `an_upload_append_failure_keeps_the_accepted_offset` | 已接受 offset 与配额不变；同一 offset 可重试并完成 |
| 追加部分写入、元数据更新失败及提交残留 | `upload_retries_after_short_write_and_metadata_failure`、`upload_retry_replaces_only_an_uncommitted_tail` | 以已确认偏移量为准，保留已有内容并允许重试，拒绝旧偏移或文件短缺 |
| 重命名失败 | `a_chunk_rename_failure_removes_the_temporary_file` | 不产生对象或 chunk 行，临时文件被删除，重试成功 |
| `finish` 中断与重启 | `a_failed_finish_survives_a_restart_and_keeps_the_old_revision` | 旧 revision 可读；重启丢弃未完成上传；旧对象不受影响 |
| 摘要错（内容被替换） | `a_corrupted_chunk_is_never_served` | 读取返回错误而不是篡改后的字节；完整性校验失败 |
| 并发写同一 key | `concurrent_writers_with_one_expected_revision_commit_once` | 只有一个 `expected` 匹配者提交，其余返回 `blob_revision_conflict` |
| 迁移前摘要错 | `a_corrupted_source_chunk_aborts_migration_before_the_switch` | 不切换根配置、旧根保持权威、部分目标被清理 |
| 迁移中断 / 断电 | `interrupted_copy_*`、`a_missing_chunk_aborts_migration_*` | 旧根始终可用，重启后清理未完成副本 |
| 1% 抽样校验（上限 100 chunk） | `the_sample_is_one_percent_capped_at_one_hundred` 及故障用例中的 `verify_sample` | 抽查的 chunk 逐个重算 SHA-256 |
| 性能 spike | `blob_performance_spike`（`--ignored`） | 20 MiB 顺序写/读、1 MiB 随机读 p95、10,000 对象 list、4 并发上传+读 |

性能基线（2026-12-13，Windows 11，debug 构建，本机单次测量，仅用于发现数量级回归）：
20 MiB 顺序写 65.6 MiB/s、顺序读 226.8 MiB/s；1 MiB 随机读中位数 3.3 ms、p95 4.7 ms；
插入 10,000 个对象 204 s（约 20 ms/个，debug 下逐事务提交）、列举 10,000 个对象 82 ms；
4 个并发上传+读合计 161 ms；逻辑与物理用量一致（均 25,165,824 字节）。发布前用 release 构建复测。

## 9. 未决问题

配额档位、chunk 大小、对象与 key 上限、清理入口与审计留存均在 #126 中讨论并已确认，管理入口、清理插件与审计留存按 §4 与参数表执行。publisher 隔离已实现为 publisher-only 挂载校验（见 §4 与 §6）；`key_id` 只记录，`signature` 在包格式出现独立签名前不落库。v0 不提供插件发起的配额申请：没有弹窗、`ask` 或自动扩容，扩容只能由用户在宿主设置页选择档位；插件收到 `storage_full` 时应删除对象或提示用户，而不是重试写入。`storage.changed` 在写入成功、实际删除、授予与清理后向订阅实例推送当前用量，连续变更可合并为最新快照；GC 在回收 chunk 后向受影响插件补发 `kind: gc`，迁移完成后补发 `kind: migration`；两者都携带最新用量快照，连续变更可合并。后续变化仍先改 issue。
