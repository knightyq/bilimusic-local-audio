# 跨端插件 SDK 接口契约

各端共用公开的 SDK 类型、消息格式与错误码。代码包格式为 `bmplugin/1`，扩展名为 `.bmplugin`，当前 `hostApiVersion` 为 `2`。目录格式、包格式和 SDK 版本独立。 [SDK 类型](../../packages/plugin-sdk/sdk.d.mts) · [返回设计目录](README.md) · [权限管理](PERMISSIONS.md)

## 内容目录与按需解析

内容行可用正整数 `rank` 保留并列名次，未提供时按列表顺序编号。长署名用 `artistCredit` 展开查看，搜索使用精简的 `artists`。公开图片可在 `artworkUrls` 中按优先级提交最多三个 HTTPS 地址。每个地址都要符合本插件的 GET 授权，宿主只为可见或邻近行请求，播放队列不保存地址。窗口内的图片句柄不能跨页使用。

面向宿主提供列表时，在 `contributes.providers` 中声明 `bilimusic.content.browse` 版本 1，并在 `extensions.provide` 的 `scope.contracts` 中列出它。需要由来源解析播放目标时，另行声明和授权 `bilimusic.content.resolve` 版本 1。这两个契约限宿主消费。向其他插件提供数据时使用独立契约和对应授权。

`browse` 接收 `BrowseRequest`，返回 `BrowseResult`。例如请求 `{"directory":"songs","limit":100}` 可以返回

```json
{
  "directory": "songs",
  "listRevision": "v7",
  "reread": false,
  "total": 1,
  "items": [{"sourceEntryId": "row-7", "title": "晴天", "artists": ["周杰伦"], "playback": {"kind": "match", "title": "晴天", "artists": ["周杰伦"]}}]
}
```

- 同一查询版本中每个出现位置使用独立的 `sourceEntryId`。排序、筛选或列表改变后更换 `listRevision`，无法读取旧版本时返回 `stale_context`。同一首歌出现两次也要保留两个位置。
- 游标目录返回 `next`，最后一页省略它。有限列表在选歌时读完顺序，无界目录声明 `continuous: true` 并省略总数和顺序清单。
- 可按 ID 重读的固定目录首批提供 `reread: true`、`total` 和 `order: {offset: 0, ids, digest}`。后续按 `orderOffset` 返回同一版本的 ID 分块，每块最多 200 项，`items` 可以为空。每块摘要相同，取完整有序 ID 数组 `JSON.stringify` 后 UTF-8 字节的 SHA-256 小写十六进制值。收到 `entries` 时返回指定条目的轻量信息，每次最多 32 项。
- 封面、歌词和详情分别按 `artwork`、`lyrics`、`details` 读取。仅在需要播放、预取或手动选择时调用 `resolve`，其 `purpose` 分别为 `play`、`prefetch`、`manual`。浏览目录时保留 `match` 或 `resolve` 描述即可。

### 关页后的解析

队列使用来源插件的已验证版本。宿主按播放顺序解析当前项及紧随的两个位置，单曲循环只解析当前项。已绑定的位置复用原选择。插件可直接返回 `match` 或稳定的 B 站 `source`。需要自定义映射时，`resolve` 返回稳定来源或有序候选。宿主不会把页面句柄和临时 `TrackRef` 保存到磁盘。

队列在没有页面时也能启动提供者。此时激活参数或扩展调用的 `context.queueResolution` 为 `true`。回调可用 `storage.get` 或 `storage.scan` 读取本插件的设备分区和当前账号分区。按 ID 重读的目录应保留对应版本的条目或分片索引。仅在后台调用 bilimusic.content.browse 时，允许按当前 http.request 授权范围用 GET 读取 JSON 分片，不接受请求体和自定义请求头。后台调用没有用户手势，无法弹窗、写入、读取连接分区或调用页面。外部歌曲搜索和视频详情由宿主依据 `catalog.search` 授权处理。

## 1. 调用约定

- 逻辑入口导出 `activate(sdk, context)`，可选导出 `deactivate()`。清单验证通过后即可发现入口并展示，宿主在用户调用命令、打开视图、显示插件插槽、执行到期任务、选择已启用的扩展提供方或收到清单声明的激活事件时启动代码。安装及恢复启用状态先注册声明。每个插件同时只有一个活动实例，更新和停用先撤销旧实例的权限并取消它的请求。清理回调可以关闭自有资源，宿主负责最终回收。
- 逻辑入口可以导出 `migrateStorage(sdk, {previousVersion, version})`。安装或切换版本时，在候选包激活前运行。新安装的 `previousVersion` 为 `null`。迁移 SDK 仅能读取和提交此插件在设备及当前应用账号的暂存数据。请等待所有写入完成，并保证重复执行结果一致。候选安装或迁移失败时保留上次成功激活的包与数据。
- 每个异步调用均返回结果或结构化错误。SDK 支持通过调用选项传递 `AbortSignal`，在传输中变为宿主认可的取消请求。跨进程仅传输结构化数据。回调和信号由 SDK 管理，宿主不会为插件提供内部对象或内部命令名。
- `sdk.<namespace>.on(event, handler)` 仅用于本文列出的事件，并返回可释放的订阅。普通订阅只在当前实例活动时接收事件。顺序以单个订阅为单位，高频进度等可合并。需要一致快照时先订阅，再读取快照，以事件作为重新读取提示。以当前订阅内的序号去重，记录版本用于比较相等及条件写入。
- 时间点和时长使用毫秒。公开 ID、游标、账号连接和读取到的版本标识均为不透明字符串，音乐平台的稳定外部标识由带 `provider` 的明确字段表示。所有文本是数据，由相应界面安全渲染。兼容性通过版本和 `host.getInfo()` 的能力查询决定。

```ts
type Json = null | boolean | number | string | Json[] | {[key: string]: Json}
type Bytes = Uint8Array
type Platform = 'macos' | 'windows' | 'linux' | 'ios' | 'android' | 'car' | 'harmony'
type Cursor = string
type Revision = string
type Handle = string
type Page<T> = {items: T[]; next?: Cursor; revision?: Revision}
type Event<T> = {sequence: number; atMs: number; value: T}
type ActivationContext = {reason: 'command' | 'view' | 'slot' | 'task' | 'provider' | 'event'; event?: string}
type CommandContext = {
  trigger: 'menu' | 'shortcut' | 'view' | 'schedule' | 'extension' | 'programmatic'
  selection?: Handle
}
type PluginError = {
  code: ErrorCode
  message: string
  retryAtMs?: number
  field?: string
}
```

从宿主收到的句柄有用途、插件实例、有效期和会话范围。插件提供的 ID、`trigger` 字段和参数值不会变成凭据或用户操作证明。选中曲目、歌单、文件、采样及写入权限分别绑定其原始来源。账号切换、停用和撤回都会使对应句柄失效。需要确认的写入由宿主展示确认界面。

| 错误码 | 含义 |
| --- | --- |
| `invalid_argument` | 输入类型、范围或组合无效，可提供 `field` |
| `unsupported` | 当前平台或设备没有该能力 |
| `not_found` | 请求的对象已移除、隐藏或没有可用资源 |
| `permission_denied` | 权限未授权、已撤销或超出获准范围 |
| `user_cancelled` / `cancelled` | 用户取消确认或请求因主动中止、停用、超时前取消而结束 |
| `stale_context` / `conflict` | 账号、目标或句柄过期，或者记录版本已变化。应重新读取，可保留草稿 |
| `read_only` | 内容由平台或系统管理，当前操作仅可读取 |
| `auth_required` / `verification_required` | 需要重新连接服务，或需要用户在该服务完成验证 |
| `offline` / `upstream_error` / `rate_limited` | 链路不可用、上游请求失败或服务限流。可提供安全的重试时间 |
| `busy` / `limit_exceeded` / `timeout` | 操作冲突、超出配额或超过时限 |
| `storage_full` / `storage_too_large` | Blob 配额不足，或对象数、key、单次载荷超出上限 |
| `blob_revision_conflict` | `expected` 与当前 Blob revision 不符，应重新读取 |
| `storage_migrating` / `storage_insufficient_space` | Blob 根目录正在迁移，或目标磁盘空间不足 |
| `internal` | 宿主内部故障，可通过应用诊断查明 |

宿主按允许列表输出错误和诊断字段。消息不携带原始服务响应、凭据、请求头、绝对路径及宿主内部堆栈。

`host.getInfo().capabilities` 提供与调用同源的可用状态。`available` 表示设备具备能力，`granted` 表示插件也已取得授权。未向该平台开放时返回 `platform_excluded`，设备缺少实现时返回 `implementation_missing`。自定义页面的引擎未达到清单要求或无法识别时返回 `webview_incompatible`。已具备能力但尚无插件授权时返回 `permission_required`。依赖这些可选能力的操作可按状态显示。`capabilities['network.serve']` 只表达宿主的监听策略：v0 仅监听回环，`lan` 与 `public` 为 `false`，`reserved` 列出保留档位；它不是 `PermissionName`，插件不需要也无法申请。 [页面兼容性](PACKAGE.md#页面兼容性)

## 2. 清单贡献

清单使用唯一的 `contributes` 对象。声明负责描述入口、放置位置、页面和权限，功能由包内代码实现。局部 ID 由插件管理，宿主以 `<插件 ID>.<局部 ID>` 作为全局身份。

| 字段 | 对象字段 | 约束 |
| --- | --- | --- |
| `commands[]` | `id`、`title`、可选 `description`、`icon`、`shortcut`、`placements[]` | 命令入口和快捷键指向同一处理函数。快捷键可改绑，冲突由宿主处理 |
| `views[]` | `id`、`title`、`entry`、`presentation: 'page' \| 'panel' \| 'dialog'` | `page` 使用应用内返回栏及内容区。桌面 `panel` 和 `dialog` 使用独立的附属窗口。资源由包签名覆盖 |
| `slots[]` | `id`、`placement`、`template: 'card' \| 'rankedList'`、`title`、可选 `command`；榜单可加 `tabLabel` | 卡片放在 `explore.cards`，榜单放在 `explore.rankings`。`tabLabel` 最长 80 个 UTF-16 代码单元，省略时用 `title` |
| `settings[]`（SDK 1） | `id`、`title`、`type: 'boolean' \| 'number' \| 'string' \| 'enum'`、`default`、可选约束和描述 | 用户可在插件设置页修改，宿主按声明校验 |
| `themes[]` | `id`、`title`、`entry` | `entry` 为本包主题 JSON。主题型插件可只含资源 |
| `activationEvents[]` | `player.trackChanged`、`library.changed`、`accounts.connectionChanged`、`workspace.visibilityChanged` | 宿主按事件权限筛选并合并待投递事件。冷启动完成后投递给 `activate` 内建立的订阅 |

命令放置位置为 `commandPalette`、`player.toolbar`、`track.context`、`playlist.context` 或 `plugin.tools`。上下文菜单入口由宿主生成选择句柄，插件只能解析该次授权的选中对象。内容插槽采用与主题一致的宿主控件。插件发布结构化内容和操作，自定义交互页由插件视图承载。

```ts
type SlotStatus = 'loading' | 'ready' | 'empty' | 'stale' | 'error'
type SlotAction = {command: string; args?: Json}
type CardModel = {
  title: string; description?: string; label?: string; artwork?: ArtworkRef
  status?: SlotStatus; action?: SlotAction
}
type RankedListModel = {
  status: SlotStatus; message?: string
  rows: {
    id: string; title: string; subtitle?: string; artwork?: ArtworkRef
    badge?: {kind: 'hot' | 'new' | 'rising' | 'info'; label?: string}; action?: SlotAction
  }[]
  layout?: {maxColumns?: 1 | 2; initialVisibleRows?: number; span?: 'auto' | 'full'}
  retry?: SlotAction
  more?: SlotAction
}
```

只有状态或错误的榜单可发送空 `rows`。宿主按可用宽度选择布局。宽屏并排展示多个榜单，`span: 'full'` 让榜单独占整行，`'auto'` 由宿主分配宽度。`maxColumns` 只控制榜单内部的条目列数。省略 `span` 时，宿主沿用旧版双列榜单占整行的布局。手机端可用标签切换多个榜单，只显示当前选择的榜单。`tabLabel` 建议简短，`title` 仍用于榜单标题。

初次显示时，宿主按 `initialVisibleRows` 截取条目，插件可为“更多”提供命令更新榜单内容。卡片可直接使用声明中的命令，也可随状态更新操作。操作只引用本插件声明的命令。对首次可见的插槽，宿主启动插件并向已注册的 `views.slotVisibilityChanged` 订阅投递当前状态。插槽隐藏时通知实例，以便中止网络请求和计算。停用或撤回清除插槽内容。

主题文件包含 `light`、`dark` 两套配色，允许单套配色由宿主回退到同模式默认值。固定语义键包括 `background`、`surface`、`surfaceRaised`、`textPrimary`、`textMuted`、`border`、`accent`、`accentForeground`、`selection`、`focus`、`danger`、`warning`、`success`。可选资源包括 `fonts`（`ui`、`lyrics`、`mono`）、`icons`（由 SDK 发布的界面图标 ID）、`backgrounds`（`app`、`player`、`lyrics`）。资源均引用包内路径，宿主限制格式和大小，并处理对比度、高对比模式、禁用动画及缺项回退。主题作用在这些公开槽位，自定义视图继承主题变量并拥有自己的布局。

`@bilimusic/plugin-sdk/theme` 导出主题类型、令牌和资源槽位。颜色使用六位十六进制值。字体使用 WOFF2，每个最多 512 KiB。图标使用含透明通道的 PNG，按当前控件颜色着色，支持 `play`、`pause`、`previous`、`next`、`queue`，每个最多 128 × 128 像素、64 KiB。背景使用 PNG，每幅最多 2048 × 2048 像素、768 KiB。配置与资源分别限制在 16 KiB 和 2 MiB。

主题可在 JSON 中声明可选的 `material`，由宿主绘制播放封面、壁纸、固定栏、卡片和弹层。详见[主题材质与迁移示例](THEME_MATERIALS.md)。

## 3. 生命周期、界面和开发工具

下表签名省略 `Promise<…>`。注册处理函数和事件订阅在 SDK 侧返回清理函数。无显式权限的调用仍受实例、命名空间、限额和参数约束。

| 接口 | 输入与结果 | 范围 |
| --- | --- | --- |
| `host.getInfo()` | 返回 `{platform, appVersion, hostApiVersion, locale, capabilities, limits, protocols?, components?, features?}`。能力状态含 `granted`、`available` 和可选 `reason`。`reason` 取 `platform_excluded`、`implementation_missing`、`permission_required`、`system_permission_required`、`device_missing` 或 `session_required`。`capabilities['network.serve']` 是保留的 post-v0 标记，返回 `{loopback: true, lan: false, public: false, reserved: ['lan']}`，不在清单声明 | 能力查询只覆盖本插件 |
| `host.requestPermission(name)` | 由用户操作触发，请求清单中已声明的权限。返回 `granted \| denied` | 用户通过设置页撤销。已有权限范围改变后按新范围重新确认 |
| `commands.bind(id, handler)` | 绑定本插件清单命令。处理函数接收 `(args: Json, context: CommandContext)` | 同一 ID 只有一个处理函数 |
| `commands.execute(id, args?)` | 调用本插件的命令并返回 `Json` | 主程序导航通过 `workspace.open()`，跨插件调用通过 `extensions.call()` |
| `views.open(id, initialState?)` | 打开声明过的页面，返回 `Handle` | `views.open` |
| `views.close(instance)` | 关闭本插件的页面，取消页面请求及引用的会话句柄 | 页面拥有者 |
| `views.handle(id, handlers)` | 绑定 `{[action]: (payload: Json, window: Handle) => Json}` 到页面，与页面侧 `view.request(action, payload)` 配对 | 按视图实例校验发送者和输入 |
| `views.post(instance, event, payload)` | 向自己的页面发送命名事件，页面用 `view.on(event, handler)` 接收 | 支持页面挂载和关闭事件，宿主收到关闭后回收资源 |
| `views.createArtwork({bytes, mime})` | 将 PNG、JPEG 或 WebP 图像验证并转换为 `ArtworkRef`，供卡片、主题以外的控件或当前实例使用 | `views.open`；输入来源受网络、文件及剪贴板各自的读权限限制 |
| `views.referenceArtwork({url})` | 在当前页面操作中为已授权的 HTTPS 图像生成引用。使用页面 SDK 解析时才读取图像 | `views.open` 和 `http.request`，原生层检查已授权的域名和路径。仅使用无凭据的 GET |
| `views.publishSlot(id, model)` | 写入已声明卡片或榜单的结构化快照。传 `null` 撤下 | `views.contribute`，限本插件声明的槽位 |
| `workspace.open(target)` | `{kind:'search', query}`、`{kind:'track', track: TrackRef}`、`{kind:'video', source: SourceId}`、`{kind:'playlist', playlist: PlaylistRef}`、`{kind:'collection', collection: CollectionRef}`、`{kind:'settings', section:'account'}` 或 `{kind:'external', url}` | 应用内操作解析经过授权的引用。外链另需 `workspace.external`，由宿主显示目的地址 |
| `workspace.showActions({target, actions?})` | 用宿主菜单展示当前内容允许的动作。视频可包含打开视频、打开合集、播放、下一首播放、加入歌单、收藏合集及下载。返回用户操作结果或取消 | 复用各动作的权限检查、参数校验、确认和后端入口。视频下载由用户选择分 P 和目标目录 |
| `workspace.notify({severity, message, command?})` | 在应用内发送通知，命令必须是自己的声明 | `workspace.notify`，限制频次 |
| `notifications.send({title, body?})` | 通过系统通知中心显示通知。系统尚未授权时返回 `permission_denied`，可先调用 `host.requestPermission('notifications.send')` 由用户授权 | `notifications.send`。首次使用需用户在系统中允许通知；HarmonyOS 不提供此能力 |
| `workspace.prompt({kind, title, detail, options?})` | 由宿主展示确认、选项、输入或进度提示，返回用户选择或交互句柄 | 用户动作触发。宿主标注发起插件。敏感写入仍由对应能力完成授权 |
| `workspace.updateProgress(handle, {completed?, total?, message?, done?})` | 更新或完成由本插件发起的进度提示 | 用户取消时触发操作的取消信号 |
| `workspace.getAppearance()` | 返回当前主题标识、浅深色、减少动效和公开主题变量 | 系统外观只读；用户在主题设置里选择全局主题 |
| `settings.get(ids?)` / `settings.update(patch)`（SDK 1） | 读取或修改旧版声明设置 | 保留给采用旧 SDK 的开发包 |
| `settings.read()` / `settings.update({expectedRevision, patch})`（SDK 2） | 读取版本、写入修订和设置值；提交成功后返回新快照 | 仅可修改清单声明的键，修订不符时返回 `conflict` |

SDK 2 在 `contributes.configuration` 中声明 `settingsVersion` 和有序的 `fields`。每个字段指定 `key`、`label`、`scope: 'device' | 'account'`、`type` 和 `default`。布尔类型使用 `boolean`，枚举使用 `enum` 和 `values`，整数使用 `integer` 和 `min`、`max`，文本使用 `string` 和 `maxLength`。用户可从插件详情编辑设置。设置留在本机，账号切换后重新读取。调用 `settings.onChanged(handler)` 可订阅本插件的已保存快照。

设置结构变化时递增 `settingsVersion`，可从代码入口导出 `migrateSettings({from, to, values})`。每次仅传入一个作用域的已保存值。返回同一作用域的新键值，未设置的字段使用新清单默认值。迁移与候选版本一起提交。
| `diagnostics.log(level, event, fields?)` / `diagnostics.readOwn(cursor?)` | 写入和分页读取本插件脱敏日志 | 应用诊断显示插件 ID、版本、阶段和错误码，可启用诊断查看 |

页面代码从 `@bilimusic/plugin-sdk/view` 导入 `view`。通过 `view.getContext()` 获得初始状态和当前外观，通过 `view.request()` 与本插件逻辑交互。`view.resolveArtwork(ref)` 返回当前页面的图像 URL，图片不可用时返回 `null`。使用 `{metadata: true, size: 'preview', signal}` 可取得 `{url, width, height}`，不再显示该图片时用 `view.releaseArtwork(url)` 释放。列表可用 `createArtworkObserver()` 优先解析可见图片，离开缓冲区时取消待处理的请求。调用 `observe(target, references, {identity})` 时，使用稳定的条目标识可在替换封面解码完成前保留原图。列表行改为展示不同条目时同步更换标识。读取远程图片由原生执行。宿主可代理已有曲目封面，插件也可以提交经过授权获得的图像字节。页面生成的引用与资源地址受当前页面会话限制。已签名的包内页面资源继续用相对路径。逻辑代码从 `@bilimusic/plugin-sdk` 导入公开类型。

独立页可声明 `skeleton: 'list' | 'detail' | 'grid'`。弹层遮挡时保留原页，返回时由宿主等待当前显示代次的绘制确认。5 秒没有确认时用户可以关闭或重试。插件无需发送显示事件。

默认开启的「插件页面加速」复用通过校验的包资源。独立页关闭即销毁。页面可在滚动停止或切换页签后调用 `await view.savePosition({scrollTop: 510, index: 36, tab: 0})`。字段至少一个，值为 0 到 100000000 的整数。同一插件实例用相同初始参数重开相同页面时，从 `(await view.getContext()).position` 读取可选位置，数据就绪后再定位。宿主只在内存保留最近一页的位置，60 秒后失效。关闭加速、系统内存告警或插件实例失效后按首次打开处理。需要此接口的包声明最低应用版本 0.6.0。

同一运行实例、授权范围、来源地址和尺寸的图片请求可以合并。页面资源地址独立，关闭页面后失效。原生宿主每页、每插件和全局的并发上限依次为 3、4 和 8。只有公开媒体白名单内且响应允许缓存的图片可进入原生缓存。命中仍需当前授权。内存缓存按图片内容及解码尺寸计费，磁盘按最近使用淘汰，最多 64 MiB 或 2,048 项，有效期 10 分钟。切换账号、变更授权或替换插件时退役旧实例的缓存。

公开事件为 `host.on('permissionChanged')`、`workspace.on('appearanceChanged')`、`workspace.on('visibilityChanged')`、`settings.on('changed')`、`views.on('opened' | 'closed' | 'slotVisibilityChanged')`。它们分别携带权限名与状态、当前外观、应用可见性、变化键与新值、视图 ID 与实例句柄、插槽的 `{id, visible}` 变化，限定在本插件可以读取的范围。订阅 `opened`、`closed` 需要 `views.open`。订阅 `slotVisibilityChanged` 需要 `views.contribute`。开发模式使用相同的权限代理。

## 4. 播放和音乐数据

```ts
type TrackRef = Handle
type PlaylistRef = Handle
type CollectionRef = Handle
type ArtworkRef = Handle
type SourceId = {provider: string; videoId?: string; partId?: string; part?: number}
type CollectionId = {provider: string; kind: 'season' | 'series'; creatorId: string; collectionId: string}
type Track = {
  ref: TrackRef; title: string; artist?: string; album?: string
  artwork?: ArtworkRef; durationMs?: number
  source: SourceId
}
type PlayerState = {
  track: Track | null; status: 'idle' | 'loading' | 'playing' | 'paused' | 'error'
  positionMs: number; durationMs?: number; speed: number; volume: number
  queueRevision: Revision; mode: 'ordered' | 'repeat' | 'single' | 'shuffle'
}
type QueueItem = {entryId: Handle; track: Track; isCurrent: boolean}
type Playlist = {ref: PlaylistRef; name: string; itemCount: number; kind: 'local' | 'favorite' | 'linked'; revision: Revision}
type Collection = {ref: CollectionRef; source: CollectionId; title: string; itemCount?: number; artwork?: ArtworkRef}
type SongIdentity = {title: string; artists: string[]; album?: string; durationMs?: number}
type Chapter = {startMs: number; title: string}
type LyricLine = {startMs: number; endMs?: number; text: string; translation?: string; romanization?: string; words?: {startMs: number; endMs: number; text: string}[]}
type VideoCandidate = {candidate: Handle; source: SourceId; title: string; uploader?: string; artwork?: ArtworkRef; durationMs?: number; playCount?: number}
type RecordingCandidate = {candidate: Handle; song: SongIdentity; artwork?: ArtworkRef}
type LyricsCandidate = {candidate: Handle; song: SongIdentity; lines: LyricLine[]; instrumental?: boolean}
type SongMatch = {
  decision: 'matched' | 'review' | 'missing'
  candidates: {track: Track; score: number; evidence: string[]}[]
  chosen?: TrackRef
  enrichmentEvidence?: Handle
}
```

`catalog` 负责查找外部内容并生成引用，`player` 拥有播放和队列，`library` 拥有曲目及歌单事务，`metadata`、`lyrics` 各自提供结构化读取，`chapters` 走章节同步事务。搜索和读取永远不写库。插件音源请求交给已有播放器，不暴露媒体代理 URL、签名参数、数据库行或内部播放会话。`TrackRef`、候选和增补证据均属于当前授权实例。插件需要跨次启动保存 B 站匹配时，存储稳定的 `{provider, videoId, partId}`，再次使用时经 `catalog.resolve` 重新验证并获取当前实例的曲目引用。

| 接口 | 输入与结果 | 权限 |
| --- | --- | --- |
| `player.getState()` / `player.getQueue(cursor?)` | `PlayerState` 或 `Page<QueueItem>` | `player.read` |
| `player.playList({snapshot, sourceEntryId})` | 以快照中的一次出现为起点，返回 `QueuePosition` | 需 [player.queue-entries@1](PROTOCOLS.md) 和 `player.control` 的 play 动作 |
| `player.getQueueEntries(cursor?)` | `QueueEntries`，含尚未解析的队列项 | 需 [player.queue-entries@1](PROTOCOLS.md) 和 `player.read` |
| `player.run(action)` | 动作为 `play({tracks, startAt?, collection?, enrich?})`、`resume`、`pause`、`seek({positionMs})`、`skip({direction})`、`setVolume({volume})`、`setSpeed({speed})`、`setMode({mode})` | `player.control`。可选 `collection` 为 `CollectionRef`，有权且确认属于当前曲目时沿用现有合集队列续播。可选 `enrich` 为本次播放的 `track.enrich` 动作列表，复用同一授权及事务 |
| `player.editQueue({revision, edit})` | `add({tracks, where?, enrich?})`、`remove({entryIds})`、`reorder({entryIds})`、`clear`。宿主提供 `player.queue-entries@1` 时还支持 `addList`、`moveEntry`、`removeEntries`，按队列项引用操作。返回新队列版本。新增时可使用与播放相同的曲目补全凭据 | `player.queue.write`，补全需对应的字段写权限 |
| `catalog.search(input)` | `{kind:'video' \| 'recording' \| 'lyrics', query, cursor?, provider?}`。视频查询类型为字符串，其余为 `SongIdentity`。分别返回 `Page<VideoCandidate>`、`Page<RecordingCandidate>`、`Page<LyricsCandidate>` | `catalog.search`，共享请求调度 |
| `catalog.resolve(input)` | `{candidate:Handle} \| {url:string} \| {source:SourceId}`，返回 `{tracks: Track[], collection?: Collection}`。未限定分 P 时可返回多个曲目，包含合集归属的音源可返回合集引用 | `catalog.search`，解析不写库 |
| `catalog.readCollection(input, cursor?)` | 输入 `CollectionRef` 或 `CollectionId`，返回 `{collection: Collection, tracks: Page<Track>}` | `catalog.search`，分页读取受支持的公开或授权合集 |
| `catalog.matchExternal(identity, options?)` | 输入 `SongIdentity`，可附 `{origin?: {provider, recordId, connection?}, candidate?: TrackRef}`，返回 `SongMatch`。补全证据来自已验证来源和候选；手动选择可指定候选，宿主仍验证所选曲目及来源。缓存恢复可根据获准来源中的稳定 ID 和重新解析的候选重新申请证据 | `catalog.search`，复用现有匹配策略和限流 |
| `library.listPlaylists(cursor?)` / `library.listTracks(query)` | 返回分页。曲目查询可指定 `kind: 'saved' \| 'favorites' \| 'recent' \| 'playlist'` 及明确的歌单引用 | `library.read` |
| `library.resolveSelection(selection)` | 读取由宿主交给当前上下文操作的所选曲目或歌单。返回最小字段和目标引用 | 限于该次选择，扩大读取范围需 `library.read` |
| `library.choosePlaylist(options?)` | 打开系统维护的歌单选择器，返回选中歌单或用户取消 | 宿主控制数据范围，返回目的引用 |
| `library.commit(request)` | 单次写入或受控批量写入。支持歌单创建、重命名、增删／移动条目、删除，收藏、最近播放删除，以及曲目元数据和歌词修改 | 宿主按每个动作检查 `library.write`、`metadata.write`、`lyrics.write` |
| `metadata.read(track)` | 读取当前显示元数据、原来源与手动修改标识，携带版本 | `metadata.read` |
| `lyrics.read(track)` | 读取 `{selection, lines: LyricLine[], offsetMs, instrumental?, revision}` 或空。歌词搜索复用 `catalog.search` | `lyrics.read` |
| `chapters.readCurrent()` | 返回 `{track, origin:'official' \| 'custom' \| 'none', entries: Chapter[], editToken?, limits:{durationMs?, maxCount, maxTitleLength}}`；无当前曲目时报 `not_found` | `chapters.read`；可编辑时向已获 `chapters.write` 的实例发放令牌 |
| `chapters.commit({editToken, entries})` | 写入 `Chapter[]`；传 `null` 清除用户章节。返回更新后的快照和新令牌 | `chapters.write`，重验当前账号、分 P、官方来源、时长和版本 |
| `statistics.query(input)` | 指定开始、结束时间、聚合维度 `summary \| day \| track \| artist` 和游标，返回聚合播放次数与总时长 | `statistics.read`，沿用现有本账号统计范围 |

听歌统计按账户日历 `Asia/Shanghai` 保存。查询使用半开区间 `[startMs, endMs)`，触及的日期按整日统计，响应的 `coverage` 回传实际区间与日精度。旧统计未记录播放次数时，该行返回 `plays: null`。归档月份保留全月曲目和歌手聚合以及逐日总量。缺少逐日明细的部分月份无法按曲目或歌手拆分，返回 `unsupported`。游标绑定查询范围与当前结果，结果变更后需要重读第一页。

`library.commit` 接受 `{operationId, actions}`。操作 ID 在插件及账号范围内幂等；目标有版本时，动作必须提供版本。动作及载荷定义如下。

| 动作 `kind` | 载荷 |
| --- | --- |
| `playlist.create` | `{name, mode:'local' \| 'linked', tracks?: TrackRef[]}`，允许将已确认的歌曲作为初始内容 |
| `playlist.rename` / `playlist.delete` | `{playlist, revision, name?}`，重命名必须传名称 |
| `playlist.add` / `playlist.remove` | `{playlist, revision, tracks, position?}`，位置仅用于新增 |
| `playlist.reorder` | `{playlist, revision, tracks}`，曲目顺序由当前快照给出 |
| `collection.bookmark` | `{target: CollectionRef \| SourceId, enabled}`，管理宿主收藏中的视频或合集 |
| `track.favorite` / `history.remove` | `{track, revision?, enabled?}`，收藏必须提供显式目标状态 |
| `track.metadata` | `{track, revision, patch:{title?, artist?, album?, artwork?}}`，每字段的空值表示移除手工覆盖 |
| `track.lyrics` | `{track, revision, change:{kind:'select', candidate} \| {kind:'replace', lines} \| {kind:'offset', offsetMs} \| {kind:'clear'}}` |
| `track.enrich` | `{track, revision, evidence: Handle, fields: ('metadata' \| 'lyrics')[], skipIfChanged?}`，通过宿主查找结果的短期证据回填缺项，需对应字段写权限。具有手改、手选或主动清空标识的字段继续沿用用户选择。设置 `skipIfChanged` 后，提交前发现曲目版本更新时，这项补全在 `rejected` 中返回 `conflict`，其余动作继续提交 |

结果包含 `operationId`、已应用项、拒绝项及最新版本。宿主按提交前的同一份快照校验本地歌单、歌曲资料和歌词，任何本地动作失败都会回滚整组本地写入。已成功的本地操作在当前资料库记录回执，重试只返回结果。回收个性化信息以批次完成后的引用为准，同一事务内跨歌单移动歌曲会保留编辑。

B 站关联收藏夹遵循远程视频级规则，按 BV 去重，在 `applied[].items` 返回每个视频的成功或错误码。涉及历史同步的删除沿用宿主同步流程。远程动作在本地批次成功后执行，服务拒绝或网络中断按动作报告。用户在宿主确认界面接受目标和范围后可批准一个批次，后续旧会话不能沿用授权。曲目补全可以随用户发起的播放、入队或添加歌单动作执行，宿主在写入事务中校验查找证据、曲目身份及版本。经过验证的封面变更由宿主存储可重新读取的资源，下次查询发放新的 `ArtworkRef`。

<a id="chapters"></a>

章节编辑的 `editToken` 仅在宿主确认当前分 P 可编辑时返回。读取会跟随播放器当前显示的自定义或 B 站章节。存在官方目录时插件仍无法取得编辑令牌，用户可以在宿主中保存独立的自定义目录。时间必须在时长内，按开始时间严格递增。现有上限由宿主快照提供，编辑器无需复制规则。保存以现有会话、版本和同步范围为准。

### 以列表顺序播放

`snapshot` 填入当前插件内容提供者的目录键，`sourceEntryId` 对应页面里被点中的那一次出现。标准列表没有声明按下事件时，宿主直接处理这次点击。自定义事件可在用户操作内调用 `await player.playList({snapshot, sourceEntryId})`。有限列表先核对全部位置和版本，成功后才替换队列。连续来源只追加已确认的页面。需要匹配视频时还要授予 `catalog.search` 的 bilibili 与 video 范围。

读取 `player.getQueueEntries()` 后用 `next` 取下一页，每页最多 50 项。当前项用 `queueEntryId === current` 判断。同一视频多次入队会得到不同的 `queueEntryId`。移动、移除和插入列表都传最近读取的 `revision`，如 `await player.editQueue({revision, edit: {kind: 'moveEntry', queueEntryId, where: 'next'}})`。遇到 `conflict` 重新读取队列。旧 `getQueue` 仅返回已绑定的可见曲目，队列含未显示项时无法用旧接口整表重排。

`player.on('trackChanged' | 'stateChanged' | 'positionChanged' | 'queueChanged')` 分别发送曲目、状态、带时间戳的进度、队列版本，均需 `player.read`。`library.on('changed')` 需 `library.read`，发送可见变更域和对应引用。`chapters.on('changed')` 需 `chapters.read`，发送当前分 P 的章节版本。账号切换后重新申请引用。 [播放状态与写入边界](../PLAYBACK_STATE_OWNERSHIP.md) · [外部歌曲匹配](../EXTERNAL_PLAYLIST_MATCHING.md) · [章节保存事务](../../src-tauri/src/sync/chapters.rs)

## 5. 下载、文件、剪贴板和音频

| 接口 | 输入与结果 | 权限 |
| --- | --- | --- |
| `downloads.list({cursor?, status?})` | 页数据含句柄、曲目、状态、已下载和总字节数、可公开错误码。绝对目标路径由宿主管理 | `downloads.read`，当前账号范围 |
| `downloads.request({target})` | `target` 为明确的 `{tracks: TrackRef[]}` 或 `{video: SourceId}`。宿主复用分 P 选择、音质和目标目录界面，由用户确认后返回任务引用与不可用项 | `downloads.request`，下载源和目标由现有客户端服务校验 |
| `downloads.manage({action, items})` | `action: 'retry' \| 'remove'`，操作宿主返回的任务引用。删除时由宿主确认范围，返回每项结果 | `downloads.manage`，复用下载目录清理和离线状态通知 |

`downloads.on('changed')` 需 `downloads.read`，发送获得授权的下载状态和字节进度。记录移除后，事件携带上次观察到的状态和 `removed: true`。下载文件要由用户重新授予读取句柄才可交给插件处理。

| 接口 | 输入与结果 | 权限 |
| --- | --- | --- |
| `files.pick({mode, types?, multiple?, suggestedName?})` | 通过宿主文件选择器选入或选出，返回 `{file: Handle, name, size?, mime?}[]` | 打开需 `files.read`，导出需 `files.write`。句柄限定到用户选择的文件 |
| `files.read(file, {offset?, length?})` | 按段读取 `Bytes`，单块上限为 `host.getInfo().limits.fileChunkBytes`，目前为 512 KiB | `files.read` |
| `files.write(file, bytes, options?)` | 写入用户选择的目标，返回 `{size, committed}`。支持带偏移的分块写入，最后一次显式提交。失败或取消时清理临时文件 | `files.write` |
| `files.release(file)` | 关闭引用，移除尚未提交的临时内容 | 文件句柄所有者 |
| `clipboard.read({type})` / `clipboard.write({type, value})` | 用户操作时读取或写入已支持的文本或图像，返回文本或 `Bytes`。类型 `text` 或 `image` | `clipboard.read` / `clipboard.write` |
| `audio.probe({file})` | 获取所选音频的时长、声道和采样率，按平台支持返回 | `audio.decode`，且需可读文件句柄 |
| `audio.sample(request)` | 输入为 `{source:'microphone', durationMs}`、`{source:'current', durationMs, startMs?}` 或 `{source:'file', file, durationMs, startMs?}`。返回 `{bytes, encoding:'pcm-s16le', sampleRate, channels, durationMs}` | 麦克风需 `audio.capture` 和系统授权，当前播放需 `audio.current`，文件需 `audio.decode` 和可读句柄 |

七端通过系统选择器取得只读文件授权。宿主向插件发放临时句柄。释放句柄、关闭其所属页面或停止插件后，不能继续读取该句柄。文件导出在桌面可用。剪贴板的文本和 PNG 图像在桌面与 iOS 可用，iOS 由系统处理粘贴授权。调用前通过 `host.getInfo().capabilities` 区分平台未声明、当前引擎不兼容、宿主缺少能力和插件尚未取得授权。视图拖放事件尚待实现。

`types` 可填写文件后缀或宿主支持的 MIME 类型，例如 `txt`、`text/csv` 和 `audio/*`。宿主将授权范围和本次请求解析为后缀集合，文件选取和音频解码都按集合校验。使用工具特有的文件格式时可以直接声明后缀。

麦克风采样需要宿主 WebView 提供麦克风访问和 AudioWorklet。缺少其中任一接口时，`host.getInfo()` 报告 `implementation_missing`。系统麦克风授权仍由用户在首次使用时确认。

音频采集由明确的前台用户操作发起。宿主在采集前说明插件、来源、时长和已授权的网络目的地，显示采集状态并提供停止操作，限制时长、数据量和同时运行数。样本默认留在内存。字节一旦交给代码，插件可以自行复制、处理或保存在它的私有空间。宿主限制每条出站接口的权限，导出文件要求用户选择目标，网络请求要求目标域授权。授权提示以这一实际数据边界为准。系统音源、解码能力和设备状态由 `host.getInfo()` 报告。

## 6. 网络和服务账号

| 接口 | 输入与结果 | 权限 |
| --- | --- | --- |
| `http.request(request)` | `{url, method, headers?, body?, responseType:'json' \| 'text' \| 'bytes'}` → `{status, headers, data}`。响应头仅返回允许字段 | `http.request`，按 HTTPS 目的、路径、方法和响应大小限额 |
| `accounts.list(provider)` / `accounts.connect(provider)` | 列出用户授权给本插件的连接，或经宿主交互完成连接。返回 `{ref: Handle, provider, label, state}` | `accounts.connect`，按服务授权。显示名供界面使用 |
| `accounts.disconnect(connection)` | 解除这个插件对连接的授权，取消该连接上的请求 | `accounts.connect`，由宿主确认；服务的全局登出在应用账号页操作 |
| `accounts.request({route, connection?, params?, query?, body?})` | 使用获准的服务路由返回 `{status, data, retryAtMs?}`。标记允许访客的路由可省略连接 | `accounts.request`。路由限制服务、请求参数和可返回的字段 |

公开事件为 `accounts.on('connectionChanged')` 及 `accounts.on('sessionChanged')`。前者需 `accounts.connect`，只发送本插件已授权的连接引用和状态。后者向具有账号范围数据权限的插件发送应用音乐库当前会话代际。B 站和网易云等既有服务沿用现有认证、请求签名和限流。插件自行选择路由及参数，处理上游业务响应。请求代理负责校验目标地址、DNS 结果、重定向、方法和大小，公共请求不接受 `Cookie` 或 `Authorization`。认证凭据、签名参数及认证响应头由宿主管理。

第三方可在签名目录的 `serviceDescriptors` 加入受审核的 OAuth2 公共客户端或用户提供 API 密钥的服务。一个服务描述包含 `id`、`label`、`auth` 和 `routes`。

| 字段 | 约定 |
| --- | --- |
| `auth.kind: 'oauth2-pkce'` | 提供 HTTPS `authorizeUrl`、`tokenUrl`、公开 `clientId` 和 `scopes`。宿主管理标准授权码 + PKCE S256、一次性 state、桌面 loopback 回调、凭据加密存放、刷新和撤回 |
| `auth.kind: 'api-key'` | 定义 `promptLabel` 及审核过的凭据附加方式，支持 `Authorization: Bearer` 或一个指定的服务头。用户在宿主弹窗录入，包中无私钥 |
| `routes[]` | `{id, origin, pathTemplate, method, guest?, parameters, response}`。参数只可填入已验证的路径或查询及正文，`response` 声明允许转发的 JSON 字段，响应过滤由宿主执行 |

插件通过审核后的 `provider` 和 `route` ID 请求能力。目录变更授权地址、服务范围或访问操作时，宿主使旧授权失效并提示用户确认。第三方描述走通用连接器。应用原有的专用网页登录、Cookie 和签名操作由原连接器处理，供获准的路由使用。

应用提供的只读服务和旧数据集也走 `accounts.request`。宿主按已登记的资源、账号连接和授权范围过滤响应，同等授权的插件使用同一入口。插件通过 `storage` 维护自己的迁移标记和数据，决定何时读取或合并旧数据。字段白名单只描述经过批准的接口数据，不携带插件的缓存规则或推荐策略。

| 内置服务路由 | 认证与返回约定 |
| --- | --- |
| `bilibili.hotsearch` | 支持访客。走共享限流，转发榜单原始词条字段及经允许的标签数据。 |
| `bilibili.personalized-feed` | 需要 B 站账号连接。宿主完成签名、会话校验和限流，插件提供允许的分页参数，接收结构化的分页数据和视频字段。 |
| `netease.daily-songs` | 需要网易云连接。宿主校验当前会话并附加凭据，转发允许的歌曲列表字段及安全的错误码。插件解析响应并负责日期、快照及匹配策略。 |

### 网易云只读服务

使用下表新增路由的插件需设置 `minAppVersion: "0.6.0"`。在 `accounts.connect` 中声明 `providers: ["netease"]`，在 `accounts.request` 的 `routes` 中逐项声明需要的路由。用户可单独核对相应的数据范围。调用时传入用户在插件内选择的连接 `ref`，宿主从登录态填入账号 UID。插件只需提交资源 ID 和表格内的参数。

```js
async function cloudPage(sdk, ref, offset = 0) {
  const {data} = await sdk.accounts.request({
    connection: ref,
    route: 'netease.cloud-songs',
    params: {limit: 50, offset}
  })
  return data
}
```

| `route` | `params` | `data` 内的主要字段 |
| --- | --- | --- |
| `netease.account-profile` | 无 | `profile.userId / nickname / avatarUrl` |
| `netease.cloud-songs` | 分页，默认 100 | `data[]` 的 `simpleSong` 或 `songId / songName / artist / album`，`count / hasMore` |
| `netease.user-playlists` | 分页，默认 200 | `playlist[] / more` |
| `netease.liked-songs` | 无 | `ids[]` |
| `netease.recent-songs` | `type` 为 0 总榜（默认）或 1 周榜 | `allData[]` 或 `weekData[]` 的 `song / score / playCount` |
| `netease.sub-artists`、`netease.sub-albums` | 分页，默认 50 | `data[] / count / hasMore` |
| `netease.playlist-detail` | 歌单 `id` | `playlist.trackIds[].id`、`playlist.tracks[]`，请求前 200 条详情 |
| `netease.song-detail` | `c` 为 1 至 200 项数组，如 `[{id: 42}]`，每项只含一个正安全整数 `id` | `songs[]` |
| `netease.album-detail` | 专辑 `id` | `album / songs[]` |
| `netease.artist-songs` | 歌手 `id`，`order` 为 `hot`（默认）或 `time`，分页默认 100 | `songs[] / total / more` |
| `netease.daily-playlists` | 无 | `recommend[]` |
| `netease.personal-fm` | 无 | `data[]` |
| `netease.similar-songs` | `songid`，分页默认 20、最多 50 | `songs[]` |
| `netease.toplist` | 无 | `list[]` |
| `netease.search` | `s` 为 1 至 100 个字符的关键词，`type` 为 1 单曲、10 专辑、100 歌手或 1000 歌单，分页默认 30、最多 100 | `result` 中对应的歌曲、专辑、歌手或歌单及数量 |

- 分页参数是 `limit`（1 至 200，表中另有限制的以表格为准）和 `offset`（0 至 100000，默认 0）。资源 `id` 和 `songid` 接受正安全整数或对应的十进制字符串。批查时直接传数组，由宿主编码。内置远端服务拒绝未声明的参数和请求体。原有 B 站推荐仍使用 `query.page`。
- [路由清单](../../src/services/applicationServiceRoutes.json) 列出了每个接口允许返回的字段。网易云单次原始响应上限为 2 MiB，返回数组最多 2000 项。大歌单可用 `trackIds` 按当前视图分批查询 `song-detail`。遇到 `rate_limited` 请按 `retryAtMs` 等待，遇到 `auth_required` 或 `verification_required` 请提示用户重新连接或在服务端完成验证。
- 有 `musicRecords` 的路由会在每个连接保留最近 500 条来源记录。`catalog.matchExternal` 的 `origin` 使用同一连接、`provider: 'netease'` 和字符串 `recordId`。云盘优先使用 `simpleSong.id`，缺少时使用 `songId`。内层文字空白或歌手列表没有可用名称时，按配置依次尝试外层的 `songName`、`artist`、`album`。请使用记录中的原始歌名和歌手进行匹配。执行补全仍需对应的元数据或歌词写权限。
- 宿主维护者在 `paramParameters` 定义表单或查询参数，在 `pathParameters` 定义路径中的整段占位符。缺省值来自 `parameters`，没有缺省值的参数必填。`accountParameters` 中的 `providerUid` 仅由已验证的连接提供。新增路由须同步市场的 `scripts/plugins/lib/applicationServiceRoutes.json`。本地回归使用模拟账号和回环 HTTP 服务。网易云实测范围见[本机验证记录](LOCAL_VERIFICATION.md#网易云只读账号路由)。

## 7. 私有数据、任务和插件协作

| 接口 | 输入与结果 | 权限 |
| --- | --- | --- |
| `storage.get(keys, options?)` / `storage.scan({prefix?, cursor?, partition?})` | 包读取自身命名空间的 `{key, value: Json, revision}` 或分页项。分区可按设备、当前应用账号或获准的连接 | 本插件；分区目标由宿主绑定 |
| `storage.commit({partition?, set?, delete?, expected?})` | 批量比较版本后原子更新，返回新版本或冲突。更新包时可执行幂等迁移 | 本插件；配额及迁移失败回滚 |
| `blob.put({key, bytes, contentType?, cache?, expected?})` / `blob.get({key, offset?, length?})` | 读写本插件私有的不透明字节。`put` 单次写入不超过 1 MiB，覆盖写产生新 revision；`get` 支持按 offset 和 length 读取，单次实际返回超过 1 MiB 时抛出 `storage_too_large`，大对象可用 `openRead` 和 `read` 分块读取。成功时返回 `Uint8Array` 或 `null` | `storage.blob`，按插件隔离并受配额约束 |
| `blob.openRead({key})` / `blob.read({readId, offset, length?})` / `blob.closeRead({readId})` | 打开、读取与关闭读租约。`openRead` 固定打开时的 revision 并返回 `{id, sizeBytes, contentType?}`（key 不存在时返回 `null`）；租约期间覆盖或删除不影响已打开的读取，GC 也不会回收被租约固定的 chunk。`read` 支持任意 offset，单次最多返回 1 MiB，省略 `length` 读取下一块；租约空闲 2 分钟后释放，每插件最多同时打开 8 个 | `storage.blob` |
| `blob.stat({key})` / `blob.list({prefix?, cursor?, limit?})` / `blob.delete({key, expected?})` / `blob.usage()` | 查询元数据、按键前缀分页、幂等删除，以及逻辑/物理用量。`expected` 不匹配返回 `blob_revision_conflict` | `storage.blob` |
| `blob.createUpload({key, sizeHint?, contentType?, cache?, expected?})` / `blob.write({uploadId, offset, bytes})` / `blob.finish({uploadId})` | 流式写入大对象：`write` 的 `offset` 必须等于已接收字节数，重试同一 offset 会失败而不是重复写入；`finish` 逐块哈希落盘后一次性提交，中断或超额不产生对象。单次 `write` 不超过 1 MiB，未完成上传 24 h 后回收 | `storage.blob` |
| `tasks.schedule({id, command, args?, atMs, repeatMs?})` | 安排声明的本插件命令，返回任务 ID；同 ID 更新同一任务。长任务用取消信号和存储保存可恢复进度 | `tasks.background`，按任务数量、频次和资源预算 |
| `tasks.list()` / `tasks.cancel(id)` | 管理自己的任务和执行状态。应用恢复时调度仍有效任务 | `tasks.background` |
| `extensions.provide({contract, version}, handler)` | 注册显式版本化的可协作服务。处理函数接受 `{method, input: Json}`，返回经过契约校验的 `Json` | `extensions.provide`，限定契约名 |
| `extensions.list(contract)` / `extensions.call({provider, contract, version, method, input})` | 枚举已启用且可见的提供方，按版本调用其公开接口 | `extensions.call`，限定契约和提供方。调用方权限不从提供方继承 |

插件可用 `blob.onChanged(handler)` 订阅 `storage.changed`，需 `storage.blob`。`blob.put` 或 `blob.finish` 成功时触发 `write`，`blob.delete` 实际移除对象时触发 `delete`；用户在宿主设置页授予或清理时触发 `quota` / `cleanup`，后台 GC 回收数据块或存储位置迁移完成后触发 `gc` / `migration`。宿主只向当前订阅实例推送 `{kind, limitBytes, usedBytes, objectCount, physicalBytes}`。连续变更可能合并为一次通知，`kind` 取最后一次变更的类型。需要主动刷新时可调用 `blob.usage()`。没有订阅者时不额外查询用量。

### Blob 配额、上限与错误码

每个插件默认有 20 MiB 配额。用户在宿主设置页主动选择 50 / 100 / 200 / 512 MiB 档位；插件不能自行扩容，也不应把档位写进业务假设，只按 `blob.usage().limitBytes` 决定是否继续写入。桌面端可选 512 MiB，移动端默认不提供该档。

| 边界 | 值 | 超出时 |
| --- | --- | --- |
| 单次 `put` / `write` 载荷 | 1 MiB | `storage_too_large` |
| 单次 `read` 返回 | 1 MiB | `storage_too_large`，改用更小的 `length` |
| 对象数 | 10,000 | `storage_too_large` |
| key | 256 字节（UTF-8） | `invalid_argument` |
| 未完成上传 | 24 h 后回收 | 重新 `createUpload` |
| 读租约 | 每插件 8 个，空闲 2 min | 最久未用的租约被回收 |

| 错误码 | 含义与处理 |
| --- | --- |
| `permission_denied` | 未获授 `storage.blob`，或用户撤销了能力权限 |
| `storage_full` | 逻辑用量超过当前配额。可删除不需要的对象或缓存；非缓存对象不会被宿主自动回收 |
| `storage_too_large` | 超出对象数、key 或单次载荷上限；缩小单次写入或拆分对象 |
| `invalid_argument` | key、offset 形状不合法，或 `write` 的 offset 不连续；按返回值重新定位 |
| `blob_revision_conflict` | `expected` 与当前 revision 不符；重新 `stat`/`get` 后重试 |
| `storage_migrating` | 用户正在迁移存储位置；退避后重试，不要清理或重写数据 |
| `storage_insufficient_space` | 迁移目标盘空间不足；由用户在设置页处理 |
| `storage_unavailable` | 当前存储位置不可用；提示用户重新连接磁盘或恢复默认位置 |
| `not_found` | 对象或上传不存在；`get`/`openRead` 对不存在的 key 返回 `null`，不抛该错误 |

宿主设置页可复制一份脱敏诊断：用量汇总、存储位置状态与管理审计（授予、清理、迁移及失败码）。导出不含插件数据、key、chunk 哈希或文件系统路径，插件无需自行拼装诊断。

`blob` 的键按 UTF-8 字节计长，最多 256 字节；键不能为空，不能包含 `..`、`\`、`:`，也不能以 `/` 开头。`prefix` 是普通字符串前缀，长度同样按字节限制。`revision` 是不透明令牌，只用于相等比较和并发校验，不保证可排序或可解析。`list` 按 UTF-8 字节序升序返回，默认 100 项、最多 1000 项，`cursor` 传上一页最后一项的键。每个插件默认 20 MiB 配额，超出时写入返回 `storage_full`。

`tasks.on('changed')` 和 `extensions.on('providersChanged')`，分别需 `tasks.background` 和 `extensions.call`，提供本插件的任务状态和可见提供方。定时任务保存在当前设备的应用账号分区，每个插件可保留 32 项。启用插件且命令仍获授权时，运行中的应用按时间调度任务。应用恢复时，每项重复任务将错过的触发合并为一次，任务的开始时间至少间隔一秒。取消或替换影响后续调度，已经开始的命令仍受宿主执行预算约束。私有数据默认保留在本机，停用时保留，卸载时按用户选择清理。写入音乐库的数据按现有同步和移除规则管理。插件间服务消息经过大小、调用次数、嵌套深度和超时限制。协作接口不会转发原调用的用户动作或授权令牌。

宿主可消费以下标准来源契约。第三方来源使用 `extensions.provide` 注册，由用户启用并在搜索来源选择器选择。外部结果以公开来源标识进入宿主查找或匹配流程。

| 契约（版本 1） | 方法及输入 | 结果 |
| --- | --- | --- |
| `catalog.video-search` | `search({query:string, cursor?:Cursor})` | `Page<{source:{provider:string, videoId:string, partId?:string}, title:string, uploader?:string, durationMs?:number}>` |
| `catalog.recording-search` | `search({query:SongIdentity, cursor?:Cursor})` | `Page<{id:string, song:SongIdentity, releaseDate?:string}>` |
| `catalog.lyrics-search` | `search({query:SongIdentity, cursor?:Cursor})` | `Page<{id:string, song:SongIdentity, lines:LyricLine[], instrumental?:boolean}>` |

提供方 ID 随结果附加并与其候选身份绑定。宿主只从受支持且能验证的音源生成可播放引用。读取外部结果不会直接更改音乐库或已选歌词。

这些标准契约由 `@bilimusic/plugin-sdk/contract` 的 `HOST_CONTRACTS` 登记（名字 → 版本），`ContractName` 类型表示开放的跨插件契约命名空间；工具链通过 `@bilimusic/plugin-tools/core` 读取同一份表，不复制定义。

## 8. 权限清单格式

每项权限声明采用 `{name, required?, platforms?: Platform[], scope?}`。`required` 省略时为 `true`。`platforms` 省略时适用该版本声明的全部平台，填写时只允许该版本声明的目标平台。当前平台不在权限范围内时，该权限不可请求。适用于当前平台的必需能力如果缺少系统实现，该版本不兼容；可用能力所需设备暂时缺失时，通过能力查询和调用错误报告。用户拒绝必需权限后可以保留已安装状态，启用与更新须等待授权或选择兼容版本。可选权限可以在遇到对应用户操作时请求。一个权限名在清单中只出现一次，多项授权范围合并在同一项中。

| 权限组 | `name` 值 | `scope` |
| --- | --- | --- |
| 界面 | `views.open`、`views.contribute`、`workspace.notify`、`workspace.external` | 分别用于自定义页面、应用内槽位、消息和外链。外链可限定到 HTTPS 来源 |
| 系统 | `notifications.send` | 发送系统通知。插件授权之外，还要求用户在操作系统中允许 BiliMusic 发送通知 |
| 播放 | `player.read`、`player.control`、`player.queue.write` | 控制和队列支持按上文动作白名单声明。宿主控制时效和上下文 |
| 音乐数据 | `catalog.search`、`library.read`、`library.write`、`metadata.read`、`metadata.write`、`lyrics.read`、`lyrics.write`、`chapters.read`、`chapters.write`、`statistics.read` | 曲库查询和写入可限定对象类型、目标和动作。章节能力固定为当前分 P，实际目标由令牌约束 |
| 下载 | `downloads.read`、`downloads.request`、`downloads.manage` | 管理按动作授权，宿主按账号和任务句柄限制范围 |
| 用户资源 | `files.read`、`files.write`、`clipboard.read`、`clipboard.write`、`audio.capture`、`audio.current`、`audio.decode` | 按声明的文件或内容类型、音源和最长样本限制，加上本次用户授权 |
| 服务 | `http.request`、`accounts.connect`、`accounts.request` | 分别为 `{allow:[{origin, pathPrefix, methods}]}`、`{providers: string[]}`、`{routes: string[]}` |
| 后台与协作 | `tasks.background`、`extensions.provide`、`extensions.call` | 后台任务声明允许的本地命令；协作声明允许的契约及调用目标 |

每项调用由权限、授权范围、平台能力、实例状态和本次上下文共同决定。权限新增或范围扩大时重新确认，原签名权限声明和用户的实际授予分别存放。仓库内部绑定层统一使用上述字段，与页面桥接共享输入校验、会话校验和调用统计。
