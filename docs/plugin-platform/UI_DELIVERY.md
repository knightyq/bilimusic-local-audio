# 界面与插件验收

## 复测入口

在完整检出中使用 Node.js 22、Rust stable 和目标平台的 Tauri 环境。先运行 `npm ci` 与 `npm run build:plugin-tools`。每次采样都使用新目录并保留上一次失败记录。

| 命令 | 复核内容 |
| --- | --- |
| `npm run check:ui -- --all` | 在 `artifacts/ui-plugin/check` 检查 coverage.json、library.json 和截图。标准页按 7 种普通尺寸、3 种主题检查，并在 320px 增加至 130% 字号。两种大屏尺寸另跑工具栏。virtual.json 包含 3000 项列表逐帧的挂载 ID 与最近一次通知的请求区间。 |
| `npm run check:car-engine -- --download` | Linux 上用实际 Chromium 66 验证大屏构建。 |
| `node scripts/measure-plugin-views.mjs --stress` | 逐帧核对 50 次遮挡和恢复，结合超时与重试截图检查占位。 |
| `npm run test:queue-scenarios`、`node scripts/plugins/content-scenarios.mjs ../music-charts` | 重放账号、手选、重复条目、原生状态变化及两个真实数据源的长队列。 |
| `npm run test:plugin-integration -- --desktop` | 临时签名目录安装，关闭窗口后用本地 WAV 验证播放。手动触发 desktop-build 会在三个桌面平台运行。 |
| `npm run test:rust`、`node --test tests/queue-journal.test.mjs` | 使用临时注册表及本机存储替身，核对旧包升级、回退重装、撤权、断写、镜像、错误签名、旧断点与手选状态。 |

## 同机性能对照

基准机使用 macOS，保持同一供电模式与空闲负载。Git 历史需要包含 `a1369100`。运行 `npm run bench:plugin-ui -- --out artifacts/ui-plugin/bench-01`，程序从基线与当前 HEAD 分别导出源码，按各自锁文件安装，使用 Release 配置编译两个独立应用。工作区未提交内容不会进入宿主。构建阶段需要依赖缓存或网络。运行时使用回环地址、临时应用标识和独立测试签名。每个窗口使用相同的 3000 条记录、32px PNG 和 50ms 本地响应，起播确认使用固定匹配候选与静音 WAV。独立页关闭后重新创建，重开数据单列。

- `--quick` 只验证采集流程。调试时可把 `--prepared` 指向同一轮的 native 子目录，重新安装测试插件。目录密钥有时效，变更源码、插件数据或证书过期时重新构建。
- `events.jsonl` 每次操作追加一条，`raw.json` 记录机器、源码、二进制摘要和原始结果，`perf.csv` 按毫秒展开。每组预热 5 次，30 次记录升序第 29 个是 P95。用 `npm run bench:plugin-ui -- --input artifacts/ui-plugin/bench-01/raw.json --out artifacts/ui-plugin/review-01` 独立复算。
- 直接列表和标准页冷开上限 800ms，热返回上限 200ms，点击至起播上限 1500ms。独立页冷开上限是基线的 110%。回收 50 轮后，宿主及可由父进程追溯的子进程 RSS 增量上限为预热值的 10% 和 16MiB 中较大者。此口径无法覆盖由系统另行托管的 WebKit 进程。
- 设备音频焦点、后台调度和系统合成帧由维护者另行观察。浏览器或静音测试的数据只填入对应场景。

## 复核交付文件

执行 `npm run verify:ui-plugin -- --manifest /绝对路径/delivery.json` 时，以仓库根目录作为命令工作目录。所有文件引用都用相对清单的 `{path,sha256}`，摘要为 64 位小写十六进制。检验工具从文件重新计算摘要、检查平台签名工具出具的结果，并从原始样本重算性能指标。签名验证应在各平台导出凭据前完成。

1. 填写 `version`、`minimumHost`、`protocols` 和 `repos`。H、M、T、R 分别对应应用、音乐榜、工具链和市场。每项包含完整提交 `sha` 和锁文件引用 `lock`。将 `performance` 指向本次完整 raw.json。
2. `results` 指向包含 `steps`、`cases`、`platforms`、`unresolved` 的 JSON。三组记录分别按 step S01–S18、caseId D01–D17、platform 标识。各行给出唯一 caseId、sourceSha、expected、actual、reviewer、status 和 evidence 文件引用数组。通过状态为 passed。每项实测值填入 metrics，字段和边界见 [验收指标](../../scripts/ui/delivery-metrics.mjs)，D10 直接复算。平台行附 exitCode、skippedRequired、layout，以及桌面 window 或移动 nativeTests。失败项目保留在 unresolved。
3. `artifacts` 按 [校验器](../../scripts/ui/verify-delivery.mjs) 的 required 清单逐件填写文件引用、id、version、sourceSha、restore 和 location。应用另附 appId 与 build，应用、插件和目录附 signer 及 signature 文件引用，签名报告包含 verified、signer、sha256。上线后增加独立回读文件 download。
4. 项目负责人与复核人分别确认后填写 owner、reviewer、signedOff。published 独立记录上线状态，实际发布还需 authorized。缺少审阅、证据或授权时保留原始状态。用 `node --test tests/ui-delivery.test.mjs` 检查缺项、错版、重复、超限与摘要不匹配的反例。
