# 插件平台本机验证记录

2026-11-29，Mac ARM，macOS 27.2.1（26B131）。设计基线是本地提交 `5b20f04`。本机调试客户端使用独立应用标识、临时签名和回环目录。六个现有插件保留原 ID。临时窗口驱动和截图置于忽略的 `artifacts/plugin-platform-qa/`。原生调试期间曾临时仅生成 Rust rlib 以减轻磁盘压力，正式工程保留原有库产物类型。

## 已有本机证据

| 场景 | 验证记录 |
| --- | --- |
| 章节插件独立更新 | 在真实客户端安装外部作者的 1.0.0 并执行命令打开 WKWebView。服务切换至签名目录修订 2，保持同一客户端进程，升级至 1.0.1，看到新实例和窗口，再回退至 1.0.0。两版解析行为的差异另由作者工具测试验证。 |
| 现有插件迁移 | 六个原 ID 的 2.0.0 签名包均在 Mac 调试客户端安装并通过完整性校验。每日推荐和 B 站推荐窗口实际打开，并核对了未登录时的页面。三个热搜使用固定响应验证排序、标签、缓存和搜索词。每日推荐使用夹具验证换日、字段别名、旧快照、手选保留和空榜确认。 |
| 运行隔离 | 原生 WKWebView 夹具验证页面和私有消息通道，检查主应用的 Tauri bridge 在插件页不可见、直接回环网络未连接、伪造消息无法使用通道、取消单次请求后子进程仍可用。原生子进程用例另覆盖执行超时和另一插件继续响应。 |
| 主题 | Mac WKWebView 实测浅色与深色令牌、背景图、播放图标和字体。停用后恢复主题及资源。两种模式的对比度、主题选择竞态和旧主题兼容有自动用例。 |
| 目录和权限 | Rust 注册表用例覆盖包损坏、恢复、撤回、签名轮换、授权范围变化、回退及旧投影。作者 CLI 用临时签名验证两个目录修订和独立示例。授权行为仍需按设备、权限资料及界面逐组合验收。 |
| 启动预检与数据恢复 | 本机签名目录夹具覆盖候选迁移失败、安装时账号变化、准备期间旧版本修改私人数据，以及自动恢复旧包与旧数据。QuickJS 用例验证准备态仅可使用受限迁移接口。 |
| 音乐库事务 | SQLite 回归验证第二项失败时曲目和歌单一同回滚、成功后重试不重复写入、资料和歌词共用原始版本，以及跨歌单移动最后一处曲目引用时保留个性化字段。 |
| 区间统计 | 本机夹具验证日期边界、汇总、逐日、分曲目及歌手聚合。旧统计只有时长时返回未知播放次数，历史明细已压缩的局部区间返回资料范围限制。 |
| 后台任务 | 通过可控时钟验证休眠时错过的周期只触发一次、账号切换、撤销权限、并发限流，以及取消和替换后旧任务结果不再投递。 |
| 剪贴板和音频权限 | 原生剪贴板测试覆盖 PNG 含透明度的往返、大小限制和授权范围。音频测试覆盖文件类型授权、切歌使采样失效、采样提示的停止控件，以及取消后释放系统晚到的录音流。macOS 的使用说明和签名权限通过 plist 校验。 |
| 本轮原生窗口复验 | Mac 原生 WKWebView 再次验证请求通道、不可访问主程序 Tauri bridge、直接网络请求未连接、文件选择拦截和主题变量。真实插件子进程验证准备态、执行超时隔离及作用域调用。 |

## Mac ARM 独立插件安装包复验

- Mac 构建检查前端产物的模块清单。推荐、信息流和热搜的业务实现随独立插件发布，宿主提供通用授权调用与资料读取。
- 全新 Mac 配置先显示普通搜索，再通过临时签名目录实际下载、安装并运行六个 `2.0.0` 包。前端验证榜单标签、点击搜索、主题资源和停启用，原生插件窗口验证未登录与已登录视图、账号请求和 B 站推荐续页。上游账号和响应采用固定样本。
- 每日推荐校验七天快照、原来源偏好、手动绑定、后台匹配、播放／队列／歌单以及来源清理。Rust 测试校验三个热搜旧缓存的字段转换及损坏处理。

## 应用内插件页面与榜单布局复验

- Mac 调试客户端从临时签名目录安装插件。每日推荐和 B 站推荐共用主窗口内容区，保留侧栏及播放器。进入和返回均测到渐显中间帧，返回后恢复原卡片焦点。宽窗播放队列旁可继续查看插件页面，模态弹窗弹出时会让出原生显示区域。
- 宽窗与窄窗同时显示多个榜单。三个热搜独立启停，关闭一个后其余仍可用。手机尺寸的浅色和深色浏览器用例验证一个榜单直接显示、多榜单切换标签、标签不溢出，以及只加载当前榜单。热搜和推荐上游使用固定样本。
- 额外的榜单用例验证第三方插件可以自行声明标签和榜单宽度。桌面新增 `page` 路由时复用应用内导航和过渡。普通版、车机版和桌面前端构建均通过，桌面可执行插件宿主在实际 Mac 客户端验证。

## 验收缺口

- Windows WebView2 按安排暂缓。iPhone、iPad、Android 手机／平板、车机 WebView 66／74 及鸿蒙 7 已用签名包验证可执行插件页面。Android 8／8.1 的隔离页面、移动与车机的实机覆盖仍待补充。 [M3 验收记录](OPTIMIZATION_PROGRESS.md#m3-已取得的证据)
- Mac 上还需完成真实账号的推荐、手动匹配、歌词回填及账号切换，文件转换、剪贴板、麦克风、音频采样及第三方 OAuth 也要完成真实设备和服务联调。
- Linux 第三方账号凭据目前保留在本次应用进程，系统凭据库的持久化及重启恢复待补齐。
- 自动恢复已由注册表和工作进程夹具验证，仍需在实际客户端做一次故障升级及界面恢复演练。
- 远程收藏夹联合操作和历史同步删除仍需用真实授权账号验收。后台任务的实际系统休眠和长时间运行还需测试。
- 尚无同数据集的基线和新版常驻内存及启动计时，亦未完成逐接口及逐事件的全平台用例覆盖。

验收依据是 [平台验收矩阵](ACCEPTANCE.md)。iOS 和 Android 的可执行插件验收记录见 [全端验收进度](OPTIMIZATION_PROGRESS.md#m3-已取得的证据) 及下文的原生页面复验说明。原生验收脚本依赖 `packages/plugin-tools/dist`；源码检出中先运行 `npm run build:plugin-tools`。

## 桌面签名与 WebView 回归

在目标系统上准备项目依赖、Rust 工具链和原生桌面运行库。运行以下命令。Windows 需要桌面会话与 WebView2。Linux 可在桌面会话中运行，或使用 `dbus-run-session -- xvfb-run -a node scripts/plugins/native-acceptance/runner.mjs`。

```sh
npm ci
npm run build:plugin-tools
node scripts/plugins/native-acceptance/runner.mjs
```

脚本在独立应用配置中运行 Tauri 调试程序，使用临时密钥和回环镜像。它记录 WebView 版本、源码和二进制摘要，并检查页面导航、系统权限、旧目录过期、目录续签与轮换、撤回以及工作进程异常退出。macOS 和 Linux 额外挂起调试进程，使其跨过签名目录的有效期。每次运行的记录保存在 `artifacts/plugin-framework-optimization/m3/native/`。

## iPhone 与 iPad 原生页面复验

在已安装项目依赖、Xcode 和 ARM64 模拟器 Rust 目标的 Mac 上，启动指定模拟器。将其 UUID 传给 `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer node scripts/plugins/native-acceptance/ios-runner.mjs <模拟器 UUID>`。脚本只向指定的模拟器安装调试应用，使用独立应用标识和临时签名目录。它验证安装授权、按需激活、应用内嵌入页面、主应用桥隔离和停用回收。报告、截图和构建文件位于 `artifacts/plugin-framework-optimization/acceptance-fixes/ios-simulator-*/`。

## Android 原生插件页面复验

在安装锁定版本的前端依赖、JDK 17、Android SDK、NDK 和 ARM64 Rust 目标后，启动 Android 9 或更新的专用模拟器。运行 `node scripts/plugins/native-acceptance/android-runner.mjs <模拟器序列号>`。平板验收先将模拟器配置为至少 600 dp 宽，再追加 `--tablet`。车机验收追加 `--large-screen`，需要使用未安装正式车机应用的专用模拟器。

夹具从本机 v4 签名目录安装测试插件，检查按需激活、原生触控、页面缩放后保留状态、主应用桥隔离、独立渲染进程、外部请求拦截和停用回收。报告和截图位于 `artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-*/`。在目录签名有效期内，可将上一次的 `android-emulator-*` 目录名加在 `--large-screen` 之后，用同一调试 APK 和签名插件复验其他系统版本。

## 鸿蒙原生插件页面复验

本机 DevEco Studio 及项目锁定的鸿蒙依赖就绪后，启动 HarmonyOS ARM64 专用模拟器。用 `hdc list targets` 读取本机的模拟器地址，再运行 `node scripts/plugins/native-acceptance/harmony-runner.mjs <本机模拟器地址>`。夹具使用独立应用标识和临时签名目录，验证安装、按需激活、原生触控、缩放、隔离和停用。运行结束后移除测试应用。报告与截图位于 `artifacts/plugin-framework-optimization/acceptance-fixes/harmony-emulator-*/`。

## 网易云只读账号路由

2026-12-13，在 macOS 用独立的官方登录窗口临时扫码验证 [#140](https://github.com/licpp/BiliMusic-Desktop/issues/140)。测试程序复用宿主的登录、账号读取和响应过滤代码，使用无痕 WebView 和内存数据库。每条路由串行读取一次，间隔 1.8 秒，未重试。以下仅列状态和投影后的字段名，不保存账号标识、凭据、资源 ID 或响应样本。

17 条路由均返回业务成功，16 条得到可供插件使用的字段。表中省略共同前缀 `netease.`。

| 路由 | 实测可见字段举例 |
| --- | --- |
| `account-profile` | `profile.userId`、`profile.nickname`、`profile.avatarUrl` |
| `cloud-songs` | `count`、`hasMore`、`data[].songId`、`songName`、`artist`、`album`、`simpleSong.id`、`simpleSong.name`、`simpleSong.dt`、`simpleSong.al.picUrl` |
| `user-playlists` | `more`、`playlist[].id`、`name`、`coverImgUrl`、`trackCount`、`subscribed` |
| `liked-songs` | `ids[]` |
| `sub-artists` | `count`、`hasMore`、`data[].id`、`name`、`picUrl`、`albumSize` |
| `sub-albums` | `count`、`hasMore`、`data[].id`、`name`、`artists[].name`、`size` |
| `playlist-detail` | `playlist.trackIds[].id`、`playlist.tracks[].id`、`name`、`ar[].name`、`al.name` |
| `song-detail` | `songs[].id`、`name`、`dt`、`ar[].name`、`al.name`、`al.picUrl` |
| `album-detail` | `album.id`、`album.name`、`album.artists[].name`、`songs[].id`、`songs[].name` |
| `artist-songs` | `total`、`more`、`songs[].id`、`name`、`duration`、`artists[].name`、`album.picUrl` |
| `daily-songs` | `data.dailySongs[].id`、`name`、`dt`、`ar[].name`、`al.picUrl` |
| `daily-playlists` | `recommend[].id`、`name`、`picUrl`、`trackCount`、`playcount` |
| `personal-fm` | `data[].id`、`name`、`duration`、`artists[].name`、`album.picUrl` |
| `similar-songs` | `songs[].id`、`name`、`duration`、`artists[].name`、`album.picUrl` |
| `toplist` | `list[].id`、`name`、`trackCount`、`updateFrequency`、`updateTime` |
| `search` 单曲 | `result.songCount`、`result.songs[].id`、`name`、`ar[].name`、`al.picUrl` |

听歌排行 `recent-songs` 周榜返回了可投影的结构，未见有效条目字段。非空周榜、总榜和搜索的专辑、歌手、歌单三类结果仅通过本地模拟。分页读取采用小样本，未实测大批量上限。实际云盘响应的内层歌手和专辑名可能缺失，来源记录按声明回退到外层元数据，已补空数组、空白名称和内层有效时优先使用的回归。

本地复验命令无需登录。真实联网测试保持跳过。

```sh
node scripts/rust-test.mjs -- infrastructure::plugins::service:: account_routes infrastructure::providers::netease::
node --test tests/extension-application-services.test.mjs tests/extension-player-enrichment.test.mjs tests/plugin-permission-consent.test.mjs
```
