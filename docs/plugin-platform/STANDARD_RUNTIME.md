# 标准页运行时

插件把逻辑入口与 UI 入口分别打包成单文件 ES 模块。逻辑入口仍使用 `@bilimusic/plugin-sdk`，UI 入口将 `@bilimusic/plugin-ui` 和所选框架打入同一文件。`uiEntry` 必须指向签名包内声明的 `code/*.js`。标准页由主窗口驱动，界面代码不会加载进主窗口。

```js
import {h} from 'preact'
import {Button, preactView, Stack, Text} from '@bilimusic/plugin-ui/preact'

export default preactView(({state}) => h(Stack, {gap: 'small'},
  h(Text, {value: state.title}),
  h(Button, {label: '刷新', onPress: () => 'refresh'})
))
```

组件也可从 `components` 聚合读取。命名导出带有规范名 `displayName` 和 `Symbol.for('bilimusic.host-component')` 标记，构建期收集清单时不要依赖 `Function.name`。导入模块本身不创建 DOM，首次 `element()`/`defineView()` 时才注册 Remote DOM 自定义元素。

其他框架通过 `defineView((root, initial) => ({update, close}))` 挂载。`element('Text', {value: '标题'})` 创建节点，更新 `element.model` 修改数据。组合组件在插件侧展开，每次调用结束后只发送最终属性和结构变化。节点与事件定义由 `npm run plugins:contracts` 从组件表生成。

视图声明里的 `components` 是组件白名单。省略该字段时，宿主跳过这项检查。使用未声明的组件会导致整次更新被拒绝，页面显示“页面更新失败”。

打开标准页时，`views.open` 先返回页面句柄。之后的渲染错误由宿主处理，调用方无法通过捕获 `views.open` 的异常获知漏报的组件。排查时可在宿主控制台搜索 `plugin.standard.undeclared_component`，记录包含插件 ID、版本、视图 ID 和组件名。同一页面实例对同一组件只记录一次，重新同步和手动重试不会重复打印。

## 打开页面和读取目录

标准页需要 `views.open` 的 `scope.renderers` 包含 `standard`。清单中的 `registration` 对应逻辑入口 `sdk.views.handle` 的注册名。用户点击后，UI 函数可以返回动作名，或者返回 `{action, payload}`。宿主把动作交给这个注册名下的业务处理函数，将其非空结果作为新的 UI 状态。滚动范围通知不能触发要求用户手势的调用。

只需显示歌曲目录时，声明并授权 `bilimusic.content.browse`，再通过 `sdk.views.open('songs', {directory: 'weekly', ranked: true})` 打开。这里 `songs` 是 Provider 的 ID，`weekly` 是目录键。没有同名视图时宿主直接渲染目录，整个过程无需 UI 入口。目录契约见 [SDK 文档](SDK.md#内容目录与按需解析)。

标准页可以使用 `TrackList`，把当前插件的目录键传给 `snapshot`。宿主按来源、账号、权限和修订号固定实际快照。`onRange` 收到左闭右开的范围，`onPress` 收到条目的 `sourceEntryId`。取得 `catalog.search` 后可用行尾常驻按钮或嵌入式 `VideoPicker` 选择视频。手动绑定保留来源和分 P，浏览时不会执行匹配。

展开歌曲时，`ContentEntry.subtitle` 支持普通多行文本与三列明细。每行用两个制表符分隔名称、值和备注。以 `# ` 开头的表头行开启一组，紧跟至少一行数据。例如 `"# 来源\t名次\t榜期\n周榜\t第 3 名\t2026-12-11\n# 个人热门\t名次\t\n平台甲\t第 1 名\t"`。表头和数据的备注均为空时，最多三项短值可并排显示。保留行尾制表符，清理单元格内部的制表符和换行，按完整行控制在 512 个 UTF-16 码元以内。

分组内每行备注相同时，备注统一显示在标题右侧。备注不同时，各自显示在对应名称下。可通过 `contributes.icons` 为名称前缀声明图标。图标 ID 为 `field-` 加上用连字符分隔的 Unicode 码点，使用小写十六进制且不补零。例如前缀「来源」对应 `field-6765-6e90`。多个前缀匹配时选最长的一个。图标从插件自身的矢量资源加载，不影响旧版显示文字。

## 传输与回收

- 同一运行时的两个 QuickJS Context 共用 48 MiB 堆和执行时间限制。逻辑入口没有 DOM。只有 UI 包引入 Remote DOM polyfill，标准页没有 SDK 传输函数。
- 每个页面独立维护序号、基准修订和回调表。`open` 提交首棵树，`state` 推送业务数据，`event` 分发已校验的动作。每个分块携带 `batch`、`full`、`last`，最多 64 KiB。收到 `ack` 后再发下一块。单页最多 4,096 个节点，深度最多 32。
- 宿主在私有副本上验证结构、权限和动作归属，只有最后一块通过才提交给 `RemoteReceiver`。`resync` 使用宿主最后确认的序号重建，连续两次失败后允许手动重试。`close` 直接使订阅、动作和迟到的响应失效。
- `node --test tests/standard-tree.test.mjs` 回放单行更新、倒序、丢批、重试和回收。`npm run test:rust -- plugin_runtime::worker` 通过 esbuild 打包实际 Preact 入口，再交给 QuickJS 执行。
