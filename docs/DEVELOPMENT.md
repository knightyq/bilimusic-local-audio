# BiliMusic 开发指南

各平台及 Android 大屏版共用 `main` 分支。

```sh
git clone --branch main https://github.com/licpp/BiliMusic-Desktop.git
cd BiliMusic-Desktop
```

## 本地开发与验证


需要 Node.js 22+、Rust stable，以及对应平台的 Tauri 原生构建环境。

```bash
npm ci
npm run tauri dev
```

`npm run dev` 仅提供浏览器界面预览。平台请求、数据库、下载与登录需要通过原生窗口运行。

### Tauri 命令绑定

新增或修改命令时，检查 `src-tauri/src/lib.rs` 的运行时注册和 `src-tauri/src/bindings.rs` 中对应的命令列表。应用命令与 `song-recognition` 插件命令分开导出。移动端专属命令在桌面导出测试中也需要提供签名，正式构建仍按平台注册。

运行 `npm run bindings:update`，将生成文件和 Rust 改动一起提交。运行 `npm run bindings:check` 会在临时目录重新生成文件，核对命令名、插件前缀和文件内容。旧版 `download_track` 参数数量超出导出限制，新代码使用 `commands.downloadTrackV2`。

前端从 `src/services/desktopCommands.ts` 引入 `commands` 或 `recognitionCommands`。涉及账号的写操作通过 `scopedCommand` 传递预期会话。插件 SDK 使用独立的宿主 API。

### 最近搜索与插件页面交接测量

在根目录执行下面的命令。浏览器只加载本地组件和正式构建的样式，使用受控的原生显示回调。

```sh
npm run build
npx playwright install chromium
node scripts/measure-plugin-views.mjs --record
```

可以通过 `CHROMIUM_PATH` 指定已安装的 Chromium。默认输出目录为 `artifacts/ui-plugin/views/`，可用 `UI_RESULTS` 改写。
检查 `recent-search.png`、`reproduction.json` 和 `events.csv`。每次打开 30 条记录，测量弹层边界，再单独移除影响弹层高度的歌词样式声明做对照。
返回时延迟 100ms 确认显示，统计原生内容不可见且宿主未提供占位的帧数。该数字只描述受控交接期间的宿主状态。
省略 `--record` 会额外断言安全区、弹层高度和恢复过程的遮挡连续性。

插件声明、独立预览工具和签名安装测试见 [插件开发](PLUGINS.md)。跨版本性能采样、回退演练与签收见 [界面与插件验收](plugin-platform/UI_DELIVERY.md)。

仓库根 [`package.json`](../package.json) 用 npm workspaces 管理 [`packages/`](../packages/) 下的
`@bilimusic/*` 包。`npm ci` 会把这些包链接进根 `node_modules`，仓库内脚本和测试可直接按包名引用；
工作区包之间的依赖版本必须与包自身版本一致，否则 npm 会改从 registry 下载，
[`tests/workspace.test.mjs`](../tests/workspace.test.mjs) 会拦住这种漂移。新增包放在
`packages/<name>`，仍然只使用 npm 和 `package-lock.json`。

```bash
npm run test
npm run build
npm run lint
npm run format:check
npm run security
npm run audit:deps
npm run cpd
npm run ohos:lint
npm run test:rust
cargo fmt --check --manifest-path src-tauri/Cargo.toml
npm run check:rust:lint
npm run check:rust:deps
```

`npm run lint` 运行 ESLint 的各插件推荐预设（含类型感知规则、SonarJS 和无障碍规则）；
`npm run format:check` 用 oxfmt 校验格式，`npm run format` 就地重写。两者都不做“只挑几条规则”
的裁剪，新增告警应先修代码；结构性规则（认知复杂度、嵌套三元表达式、React Compiler 规则）
目前保持在 warning，后续单独收敛。

`npm run audit:deps` 要求 npm 依赖没有 high 及以上的漏洞；`npm run check:rust:deps` 用
`src-tauri/deny.toml` 检查 RustSec 公告、许可证、来源与通配符依赖。
`npm run check:rust:lint` 以 `-D warnings` 运行 clippy，CI 与本地使用同一门槛。
本机 npm 镜像若不实现 audit 接口，需加 `--registry=https://registry.npmjs.org`。

`npm run security` 是依赖扫描之外的安全门槛：

- ESLint 引入 `eslint-plugin-security` 与 `eslint-plugin-no-unsanitized`，拦截
  `dangerouslySetInnerHTML`、`innerHTML` 赋值、`insertAdjacentHTML`、`eval` 和
  `new Function`；动态 `import()` 只在测试/脚本里出现，不启用该规则。
- `scripts/security-audit.mjs` 检查 Tauri CSP（禁止 `unsafe-eval`、通配来源和
  `script-src https:`）、capabilities 只允许已审阅的权限命名空间、更新公钥与
  `update-public-key.txt` 一致、渲染层没有注入 sink 和明文 HTTP 来源、Rust 的
  `unsafe` 只出现在 `src-tauri/unsafe-allowlist.json` 列出的 FFI 文件、工作流都声明了
  顶层 `permissions` 且不使用 `pull_request_target`、Android WebView 启用 HTTPS scheme。
  新增 capabilities、使用 `unsafe` 或修改 CSP 时，必须同步修改对应允许列表并说明原因。
- `secretlint` 用推荐规则扫描工作区里的凭据；`.env.example` 的占位符和测试夹具用
  `secretlint-disable-next-line` 标注，不要整文件忽略。
- GitHub 上另有 `security.yml`（CodeQL `security-extended`）。
  npm 和 Rust 依赖漏洞分别由 `npm audit` 和 `cargo deny` 检查。
  Secretlint 与策略审计仍在 `build.yml` 和 `android.yml` 里跑，本地与 CI 的命令一致。

`npm run cpd` 用 jscpd 按 `.jscpd.json` 检查 TS/JS/CSS/Rust/Kotlin/Swift 的重复代码，
只报告克隆位置，重复率超过 5% 才返回非零。默认设置（`min-lines 10`）当前基线是
53 个克隆 / 0.56%（按行）；加 `--min-lines 5` 可以看到 1.3% 左右的细碎片段（主要是
Rust 提供商样板）。重构按模块单独进行，不要求为了通过检查而拆散可读代码。

iOS 的 Swift 代码由 `ios-lint` 工作流运行 SwiftLint 和 SwiftFormat 检查，配置见
`.swiftlint.yml` 和 `.swiftformat`。本机装好工具后可运行工作流中的同一组命令。
SwiftLint 使用默认规则集，只为 `PlayerPlugin.swift` 这个单一插件对象
放开了文件/类型/函数长度与圈复杂度的上限（数值等于当前最大值，继续增长会失败）。
修改 `native/ios-player` 时还会触发 iOS 无签名归档构建，用来编译验证 Swift 改动。

Android 原生插件的 Kotlin 代码用 ktlint 官方规则检查，在生成工程后运行：

```bash
npm run android:init
cd src-tauri/gen/android
./gradlew :tauri-plugin-android-player:ktlintCheck
```

Android 的安全 lint 用 `npm run android:lint`，它同时分析 app 与播放器插件，并要求本次运行
产生新的报告；生成的 app 模块自带 `GestureBackNavigation`、`local.properties` 等与安全无关的
error，所以不沿用 Gradle 的“任何 error 都失败”，只让导出的组件、`UnsafeIntentLaunch`、
JavaScript 接口、SSL/TLS 校验等安全项阻塞。`SetJavaScriptEnabled` 出现在登录 WebView 中，
以 `NOTE` 报告但不失败。

HarmonyOS 的 ArkTS 代码用 DevEco Studio 自带的 Code Linter 检查（不需要先构建 HAP）：

```bash
npm run ohos:lint
```

脚本会把 `native/ohos-player/ohos`、`platforms/ohos/EntryAbility.ets` 和共享的
`src/domain/shuffle.ts` 复制到一个临时工程骨架里，用 `platforms/ohos/code-linter.json5`
的推荐规则集（性能、正确性、安全、跨设备）检查，发现任何问题都返回非零。工具链默认从
`D:/OHOS/DevEco Studio`、`/Applications/DevEco-Studio.app/Contents` 或 `DEVECO_HOME`
查找；没有 DevEco Studio 时打印提示并跳过。

联网提供商测试默认跳过，可用 `npm run test:rust -- -- --ignored` 单独执行。它们受平台风控与服务可用性影响，不作为普通 CI 的通过条件。

## 打包

```bash
# 在 macOS 上
npm run tauri build -- --bundles dmg
# 在 Windows 上
npm run tauri build -- --bundles nsis
# 在配置好 Android SDK、NDK 和签名的环境中
npm run android:init
npm run android:build
# 在安装 Xcode 的 macOS 上
npm run ios:init
npm run ios:build
```

桌面安装包输出到 `src-tauri/target/release/bundle/`，APK 输出到 `src-tauri/gen/android/app/build/outputs/apk/`，未签名 IPA 输出到 `src-tauri/target/ios-unsigned/`。仓库的 GitHub Actions 提供四端构建任务，公开 Android APK 使用固定签名以支持覆盖更新。

移动端构建入口通过 `scripts/mobile-version.mjs` 从根版本和 `BILIMUSIC_BUILD_NUMBER` 同步系统安装序号。Android 和鸿蒙的 `0.4.0` 构建 1、2 分别为 `40000`、`40001`，Apple 构建号分别为 `1004.0.50`、`1004.0.51`。覆盖安装须保留应用标识和签名，iOS 自签也需使用原有签名身份。

macOS 使用完整应用包的 ad-hoc 临时签名，并从最终 DMG 验证签名与资源封装。当前仍未配置 Apple Developer ID 签名、Apple 公证或 Windows 发布者签名；临时签名不能证明发布者身份。Android、大屏版与桌面端的应用内更新、签名构建和发布步骤见 [应用内更新](APPLICATION_UPDATES.md)。证书和账号密钥不要提交到仓库。

## 数据与架构

歌曲以 `bilibili:{bvid}:{cid}` 为身份，修改标题、歌手和封面不会改变收藏、歌单和歌词关联。

- `src/features`：按功能组织界面与状态；播放器为单一音频实例，并防止过期切歌请求覆盖新请求。
- `src/services`：原生命令边界与用户设置。
- `src-tauri/src/domain`：歌曲身份与领域契约。
- `src-tauri/src/infrastructure`：SQLite 仓储、平台提供商和媒体代理。
- `src-tauri/src/interface`：Tauri 命令、输入校验及错误映射。

收藏、metadata、歌单、歌词、历史与下载记录保存到应用数据目录的 SQLite；账号 Cookie 也保存在该本地数据库，尚未接入系统凭据库。Unix 系统限制数据库文件为仅当前用户读写。队列与播放偏好保存在 WebView 本地存储，下载音频保存在用户选择的目录。

媒体由随机令牌保护的本机代理提供，支持 HTTP Range 拖动；离线音频来自完成的下载记录。封面模式不会加载视频。

苹果平台长时长 AAC 的分段索引适配、各端验证结果和可复用系统播放器测试壳见 [长音频播放](LONG_AUDIO_PLAYBACK.md)。

随机轮次、历史回退和原生队列的共享规则与回归要求见 [随机播放](SHUFFLE_PLAYBACK.md)。


## HarmonyOS NEXT


鸿蒙构建直接使用同一份 `src` 前端和 `src-tauri/src` Rust 后端。页面、样式、SQLite、搜索、歌单、歌词以及账号统计／WebDAV 合并协议均在共享代码中修改；`native/ohos-player` 只负责 AVPlayer、AVSession、后台播放、Asset Store 凭据存储和系统 WebDAV 上传接口。移动端通用样式使用 `data-layout="mobile"`，系统差异仍通过 `src/services/platform.ts` 和统一播放器接口选择。

鸿蒙使用社区 Tauri OHOS 实验分支，官网提供未签名测试包。固定依赖见 `platforms/ohos/toolchain-pins.json` 和专用 `Cargo.lock`；鸿蒙原生运行时有独立的锁文件和构建命令。构建脚本从主 Cargo 清单提取公共依赖，在忽略的 `artifacts/ohos` 中生成配置并链接共享源文件，不维护前端或业务逻辑副本。社区运行时来自 [tauri-harmony 固定版本](https://github.com/LeenHawk/tauri-harmony)，各组件保留上游 MIT／Apache-2.0 等许可证；SDK 需自行安装和同意华为协议，不包含在源码中。

macOS ARM 环境需要 DevEco Studio、Rust、Python 3.12+ 以及 `npm ci`。默认 SDK 位于 `/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony`；其他安装位置可用 `DEVECO_HOME`（Studio 的 `Contents` 目录）和 `OHOS_HOME` 指定。

```sh
npm run ohos:tools    # 安装到项目内，不替换系统 Tauri CLI
npm run ohos:init     # 创建 DevEco 工程和原生适配入口
npm run ohos:check    # 共享 Rust 后端交叉编译检查
npm run ohos:build    # 共用前端构建 + ARM64 HAP
```

生成工程位于 `artifacts/ohos/workspace/src-tauri/gen/ohos`，HAP 位于其 `entry/build/default/outputs/default`。首次生成的是未签名包，本机官方模拟器可直接安装；真机需在 DevEco 中打开生成工程配置调试签名，脚本会保留有效的签名配置。维护者修改公共 Rust 依赖时，用 `node scripts/ohos.mjs update-lock` 更新专用锁文件，并检查四端回归与鸿蒙构建。模拟器可验证基本功能，后台调度、锁屏、蓝牙和音频焦点仍需真机验收。

## 平台说明

- [Android](ANDROID.md)
- [iOS 自签与构建](iOS-self-sign.md)
- [坚果云同步](CLOUD_SYNC_USAGE.md)
- [历史版本同步升级与回退](SYNC_HISTORICAL_UPGRADE.md)
- [听歌统计](PLAYBACK_STATISTICS.md)
- [播放状态所有权](PLAYBACK_STATE_OWNERSHIP.md)

## 后续设计原则

### 生命周期与异步操作

- 账号身份、逻辑播放会话、音源版本、单类操作版本与采样序号分别建模。歌曲 ID 相同不代表同一次播放，A→B→A 的旧请求仍需失效。
- 成功提交、失败回滚、错误提示、缓存失效都检查操作有效期。进度采样和队列排序不能让正常暂停、调速操作失效。
- 前端取消用于阻止旧界面回写；数据库写入还必须在持锁状态下验证原生账号会话。多步写操作逐步校验，不能在中途悄悄换成当前账号。
- `play`、`pause`、`resume` 明确表达意图。只更新队列不改变暂停状态；“确保播放”不使用 toggle。
- 合集检查点只决定恢复哪个 BV／分 P，时间进度仍使用单视频的续播开关与总时长阈值。只有用户主动拖动、点击歌词等显式跳转才绕过阈值；加载期间先显示 0，原生层另存请求位置用于失败重试。
- 同一时刻只有一个队列推进者。前台恢复通过权威快照恢复状态，不能重复切歌、记历史或计时。

### 数据与兼容

- 来源元数据、用户覆盖信息、显示标题分别处理；字段转换有往返测试，0 与未知值分开。转换规则放纯函数，不放页面或 IPC 包装里。
- 缓存正文恢复和用户选择分开。条件补全只能更新缓存列，不能改选择、人工标记与偏移。
- 本地操作直接依赖本地仓储，不通过全量同步导出验证实体。同步限制不能阻止本地整理。
- 本地写入标记和账号会话不进入云端。同步协议变更必须显式设计，不能随 DTO 重命名附带发生。
- schema 迁移必须事务化、幂等并测试旧库。回退构建仍须识别已发布的新 schema，不能只调低版本号。
- 保留当前协议的首次加入和故障恢复流程。不以“清理”为由删除未知数据或墓碑。

### 模块与平台

- 页面负责布局、导航和交互；共享用例负责业务编排；领域函数负责规则；服务负责 IPC/网络；仓储负责持久化。
- 通用按钮和编辑器不从页面模块导出供其他页面依赖。用实际 runtime import graph 检查循环，类型引用不作运行时循环处理。
- 普通版与车机入口共用依赖图检查。扩展功能从服务层调用平台能力，服务层已有的反向引用逐步迁出。仓储返回存储错误，由 IPC 边界映射用户提示。
- 手机、桌面、大屏共享业务用例，保留各自视图与焦点实现。系统音频焦点、后台任务与通知放各平台适配层，不复制搜索、续播、统计和同步算法。
- 临时兼容出口只转发到唯一实现；迁移完成删除旧实现，不长期维护双写和两套真源。
- 新增抽象必须对应真实重复或生命周期问题，不引入万能 controller、全局事件总线或只有一处用途的框架。

### 插件宿主边界

标准页只传递组件、受限属性和动作。宿主负责焦点、布局、安全区、图片调度与播放队列。目录排序、来源解析、刷新和缓存由提供方维护。改动入口、协议或权限时运行 `npm run plugins:contracts -- --check` 和 `npm run test:plugin-integration`。后者在仓库外安装实际 tarball 并运行官网示例。可用 `-- --help` 查看四套 Vite 模板和本机签名验证参数。参见[入口配置](plugin-platform/DEVELOPER.md#页面与内容入口)。

- 宿主管理运行隔离、生命周期、平台适配、界面容器和通用 SDK。读取、写入、同步、网络和账号能力都有明确的权限、资源范围、会话校验与取消语义。任何同等授权的插件均通过同一接口调用。
- 插件默认用一份源码和一个签名包覆盖各端。通用 SDK 在各端保持方法、类型、错误码及用户授权语义一致。系统和窗口差异由宿主适配。只有平台专有能力按平台声明，通过同一能力查询报告可用性。自定义页面沿用宿主的引擎基线，新增引擎要求按平台写入签名清单并在真实引擎验证。 [插件包兼容性](plugin-platform/PACKAGE.md#页面兼容性)
- 多个插件可复用的业务用例可以封装在宿主 SDK，例如曲目搜索与匹配、原子歌单写入、用来源补全曲目信息、恢复及同步记录。接口用领域对象、操作意图和明确输入描述。插件决定何时调用、选择哪个来源、如何组合这些流程。
- 插件包管理本插件的页面、业务流程、上游字段映射、推荐或匹配规则、缓存、数据迁移和同步策略。内置作者的插件也走市场安装和公开 SDK。宿主按资源归属、授权范围和平台能力做判断，禁止硬编码插件 ID、插件名称或具体插件功能来决定执行路径。
- 缺少接口时先明确对任意插件都成立的能力契约，例如按账号读取经过授权的命名数据集、通过签名服务描述发起受限请求、按命名空间读写同步数据。宿主保管密钥、凭据和底层协议，插件自行选择数据、解释结果和编排操作。
- 旧数据暴露由显式、只读、最小权限的迁移契约管理。解析、合并、去重和写入由插件执行。新增接口需验证第二个插件可按同一契约使用，越权访问会被拒绝，并验证只替换插件包即可改变该功能。

### 测试与验收

- 竞态测试控制请求完成顺序，覆盖迟到失败、ABA、切账号、重复及乱序响应。复现必须成为能挡住回归的测试。
- 跨语言边界使用共享 JSON fixture 与命令序列，原生系统能力另外编译和验证。mock 通过不能证明真机后台行为正确。
- 样式按组件归属合并最终生效规则；业务、文件移动、样式调整分开提交。浅深主题、窄窗、手机键盘、大屏焦点都需实际截图。
- 最低系统版本也约束 WebView 的内置 API；Vite 的语法编译不会补齐 `Array.at` 等方法。兼容入口先于应用模块执行，按能力检测补齐，并用缺失该能力的独立运行环境复现播放／恢复队列，不能仅修改 UA 代替旧引擎测试。
- 性能先测耗时、查询次数、字节与规模，再优化。同步压缩和墓碑回收必须单独证明最终一致性。
- WebDAV 请求必须经过共享逐请求准入，包含平台系统上传、目录创建、清理和失败重试。不得在页面、手动入口或清理循环绕过账号冷却；调速与冷却状态以服务登录主体为边界，不能随 B 站账号或目录切换清零。
- 目录缓存限定单轮观察；跨额度窗口只恢复未完成、基准相同的发现前缀，完整发现后立即清除。优化扫描次数不能跳过已确认水位、分叉或缺失依赖校验。

统一 Rust 入口 `npm run test:rust` 使用测试专用 Tauri 配置；生产打包仍使用平台生产配置。大屏前端检查使用 `npm run build:large-screen`，鸿蒙 Rust 检查使用 `npm run ohos:check`。

前端生产构建在输出目录生成 `frontend-build.json`，记录版型、构建平台、Vite 实际转译目标及输出文件的 SHA-256。共用桌面产物的打包流程校验下载的前端文件，并将其前端目标与各自的原生目标一并归档。

本次实现位置：播放操作守卫在 `operationScope.ts`，合集续播在 `listPlayback.ts`，纯来源转换在 `domain/videoMetadata.ts`；列表偏好持久化位于 Rust repository，interface 只包装命令。歌词 V6 的 write token 和 SQLite TEMP 账号会话均不参与云同步。

### 当前公共边界

- 隐藏偏好与来源目录、收藏成员分开；以稳定的 BV／CID 和作用域保存，列表与队列只做投影。恢复不改原始页码，隐藏续播改选不得继承旧进度。可选同步扩展不能改变旧核心协议，接收不产生上传回声；详见 [合集与分 P 的隐藏偏好](CONTENT_VISIBILITY.md)。

- 内容显示名与匹配查询词分别派生；原始 BV／分 P 标题、合集上下文和用户覆盖不能混用。队列、歌单、统计、歌词与系统播放信息遵循 [内容标题规则](SOURCE_TITLES.md)，本地来源缓存不参与个人同步。

- 歌单、歌词与歌曲信息的文本识别统一在 `domain/songIdentity.ts`；查询编排与功能评分分开。新增识别规则不得在页面或平台层复制，功能的置信度与保存规则独立，详见 [共用歌曲识别](SONG_RECOGNITION.md)。

- 外部歌单的原始歌曲是稳定的导入条目，所选视频是可替换绑定；播放器、喜欢、历史、下载继续使用 BVID＋CID。原歌曲资料只用于该条目展示和匹配，不把显示投影传回全局 Track 写入。自动匹配与人工视频搜索共用请求准入，但人工结果不经过自动歌曲资格过滤。后台自动绑定须比较条目版本，不能覆盖人工选择。

- 领域 DTO 位于 `src/domain/{account,bilibili,comments,downloads,library,lyrics}.ts`；歌词解析及时间轴也在 `domain`。新代码直接引用领域类型，`desktopApi` 的旧类型转导出只用于兼容既有引用，不新增实现。
- 私有 React Query 键使用 `accountQueryKey`；异步任务已捕获会话时用 `accountKeyAt`。取消与账号切换由统一入口处理，不能只把 UID 拼入少量页面。纯公开元数据可保留公开缓存键。
- 原生快照四种身份独立：驱动实例、逻辑播放、音源版本、采样序号。事件排序不把播放控制动作保存成快照，否则重新绑定会重放“下一首”。同曲重播产生新逻辑会话，音质切换保留原会话。
- 队列所有者和版本用于拒绝旧 WebView 的迟到镜像；验证完成后才替换。原生响应直接返回原生层，不能依赖前端转发，不能在同一个串行任务中等待其响应。
- 坚果云使用 V2。0.3.1 及更早版本的云端快照不再探测或导入。已有 V2 快照、首次加入材料与历史因果身份继续可读；本机资料仍可加入并同步。独立的 BiliMusic 云实现位于 `cloud_transport.rs`。
- 组件修饰样式在 `src/styles/components`，`editor-polish.css` 仅声明导入顺序。移动规则要对照固定资料的前后截图和计算样式；浏览器预览应加载与产品入口相同的基础样式。
- 坚果云不按假定设备数分配固定请求上限。共享准入负责平滑发送和服务端反馈退避；扫描复用、合批、空闲退避负责降低日常次数。测试中注入的预算只用于故障模拟。

本轮原生检查可复用 `npm run android:local -- test`、`npm run ohos:check`；iOS 插件可使用 Xcode SDK 对 `native/ios-player/ios` 执行 Swift Package 编译。鸿蒙 ArkTS 在 `ohos:prepare` 生成工程后，使用 DevEco 环境执行 `hvigorw --mode module -p product=default -p module=entry@default -p buildMode=debug default@CompileArkTS`；该命令只编译，不生成安装包。环境相关 Rust 忽略项共 22 项：19 项需要联网／专用服务，另外 3 项分别需要可丢弃数据库、FFmpeg、解码基准素材；不得当作通过或直接对用户资料执行。

### 歌词与系统媒体信息

- 曲名等非媒体文字动画使用独立的前台帧时钟，不依赖歌词切句、原生进度采样或 React 重渲染。滚动文字共用 `useMarquee`：后台停止、恢复时重建帧请求并拒绝迟到回调，保留可见阶段；字体、宽度、减少动态效果和鼠标悬停变化分别处理。逐字歌词与桌面歌词仍跟随媒体时钟，不混用标题计时。
- 进度拖动共用 `SeekRange`：拖动期间仅预览，松手提交一次；曲目变化和手势取消使旧操作失效，遥控器与键盘保留各自的交互。
- 字幕按文件字节限制读取，不按条数静默截断。区分客户端丢失与上游未提供的字幕，缺失后段不能复制末句冒充完整字幕。
- 自动对齐使用单调匹配链估计整体偏移，比较时统一繁简体并排除制作信息；原文和逐字时间保持不变。否决证据必须在两条时间轴上符合相同的前后锚点，且不能复用已解释的歌词或字幕，避免把其他遍副歌当成段落漂移。稀疏 ASR 依据有效正文、独立内容和时间跨度判断；不能为了提高通过率接受真实速度变化或同等可信的重复段落，详见 [自动歌词对齐](LYRIC_ALIGNMENT.md)。
- 系统标题歌词的设置、数据来源和文字清理跨端复用。Android 和鸿蒙按开关和原生时钟发布当前曲目标题，蓝牙输出也使用同一开关。队列保留真实曲目信息。此偏好只保存在当前设备。

## UI 控件与主题规范

### 界面检查

新增页面和弹层先看[视口、焦点与弹层接入](UI_VIEWPORT.md)和[公共控件与列表](UI_CONTROLS.md)。

首次执行 `npx playwright install chromium --only-shell`，也可设置 `CHROMIUM_PATH`。`npm run storybook` 预览独立控件。`npm run check:ui -- --all` 构建普通版、大屏版和 Storybook，在 Chromium 中检查实际产物。`npm run check:ui -- --surface search` 局部复查。`--built` 仅适用于同一工作区刚完成的构建。CI 通过 `--base <完整提交哈希>` 追踪依赖，修改公共层或无法确定影响范围时跑全量。

1. 新增页面、窗口、弹层、主题注入、插件模板和原生容器时，在 [入口清单](../tests/ui/surfaces.json) 登记文件职责、输入方式、主题和用例。文件、路由和声明的静态检查每次覆盖全部入口。
2. 新控件补充 [Storybook](../tests/ui/) 的各状态和 [浏览器操作](../scripts/ui/browser.mjs)。`inventory` 仅登记入口，原生设备行为另行验证。共享故事与完整应用的样式分别运行。
3. 业务样式限定在所属组件。复用语义色和公共控件。检查 [历史声明](../tests/ui/legacy.json) 时逐项核对文件、规则、选择器、属性、值和用途。删除旧声明时一并删除对应行。新增例外需要写明用途，例如二维码静区或系统窗口测量。检查会拒绝变值、重复及失效记录。
4. `artifacts/ui-plugin/check/coverage.json` 记录运行范围和布局，截图供人工复核，失败的浏览器操作保留布局及 trace。用 `npx playwright show-trace <文件.zip>` 排查。更改输出目录可设置 `UI_RESULTS`。

- 普通、主、次级、幽灵和危险操作复用 `.ui-btn` 系列或现有同类组件。保留全局低优先级按钮重置。
- 背景、边框与文字使用 `--base`、`--panel`、`--panel-raised`、`--line`、`--ink` 等语义变量。必须为白色的二维码静区和开关圆钮用 `theme-white` 注释标明。
- 默认品牌色强调使用 `--brand-accent`，启用插件主题时它跟随 `--cyan`。插件主题下实心主按钮使用主题指定的 `--extension-accent-foreground`，危险、失败、红心和未读提示保留语义色。
- 选择列表使用共享 `Select`，提供可访问名称。车机入口使用稳定的 `data-focus`。
- 列表排序、搜索和多选使用列表工具栏。保留键盘焦点与移动端原生文本编辑能力。
- 修改控件后检查默认明暗与插件主题，以及桌面窄窗、手机和适用的车机布局。运行 `npm test` 验证控件守护测试。
