# 插件开发者指南

[返回设计目录](README.md) · [SDK 接口契约](SDK.md) · [包格式与分发](PACKAGE.md)

本指南适用于 BiliMusic 0.5.0 起的可执行插件。使用本机开发宿主和测试目录验证安装与运行。

## 选择插件形态

| 要做的功能 | 作者提供的内容 |
| --- | --- |
| 成套主题 | 配色、字体、图标和背景声明，以及包内资源。仅含主题贡献的包可以使用 `entry: null`。 |
| 查看器、编辑器或计算工具 | 清单入口、JS 处理程序和自定义页面。自己的算法、组件和界面依赖随包提供。 |
| 内容来源或定期查询 | 插件定义刷新规则、上游响应解析、缓存和页面。宿主提供任务、网络、账号和入库操作。 |
| 文件或音频处理 | 插件调用经用户授权的选取、导出、解码和短时采样能力，自己处理数据、展示或保存结果。 |

作者通过公开的 `@bilimusic/plugin-sdk` 与宿主交互。Vite 适配器和官方 CLI 均支持 TypeScript、TSX、JSX 和 npm 依赖。代码入口和页面入口分别编译，包内清单引用生成的 JavaScript，页面使用 `@bilimusic/plugin-sdk/view` 的视图消息连接本插件的逻辑进程。 [SDK 接口契约](SDK.md)

`manifest.platforms` 由作者填写。可用平台标识是 `macos`、`windows`、`linux`、`ios`、`android`、`car` 和 `harmony`。只做桌面工具时可以仅列桌面平台。支持手机、平板或车机的插件沿用同一个包格式和 SDK，并按实际使用的原生能力声明必需或可选权限。可选能力的可用性和授权状态通过 `host.getInfo()` 查询。

共用能力在各端采用相同的接口名、参数、返回值及错误码，文件选择、系统权限、容器、布局和导航的差异由宿主实现。平台专有能力可按平台列入清单，其可用状态由宿主报告。插件含自定义页面并依赖新版引擎时，可以按需填写 `minWebView`。 [页面兼容性](PACKAGE.md#页面兼容性)

## 页面与内容入口

下列入口面向 0.6.0 开发版，使用宿主 API v2、SDK 和 CLI 1.2.0、标准页 UI 包 1.0.0。开发时可用本地构建的 tarball。发布前保留旧版本，市场按客户端版本、平台和 WebView 能力选择兼容包。应用和工具包分别发布。

| 需求 | 清单和入口 | 运行方式 |
| --- | --- | --- |
| 展示目录和歌曲 | 在 `contributes.providers` 注册 `{"id":"songs","title":"歌曲","contract":"bilimusic.content.browse","version":1}`，声明 `extensions.provide` 的 `scope.contracts` 包含该契约，并声明 `views.open` 的 `scope.renderers` 为 `["standard"]` | 在命令中调用 `sdk.views.open('songs')`。宿主提供列表，可省去页面文件。 |
| 标准页 | 在 `contributes.views` 注册下文的 home，声明 `views.open` 的 `scope.renderers` 为 `["standard"]` | 业务入口调用 `sdk.views.open('home', {title: '刷新'})`。标准页用宿主控件，业务入口通过 `sdk.views.handle('home', {refresh: () => ({title: '已刷新'})})` 回传数据。 |
| 自定义网页 | 视图使用 `entry: "views/home.html"`，页面引入 `@bilimusic/plugin-sdk/view` | 自行处理 DOM，页面从 `view.getContext()` 读取状态。仅用旧网页时可保留原清单。 |
| 混合入口 | 同时声明上述两种视图，ID 不同，`scope.renderers` 填 `["standard","webview"]` | 标准页的 `fallback` 指向同包的自定义页 ID。用 `minWebView` 描述网页的引擎要求。 |

标准页清单片段与[官网的六个示例](https://bilimusic.cn/plugins#examples)一起由独立工程测试。

```json
{"id":"home","title":"首页","presentation":"page","renderer":"standard","registration":"home","uiEntry":"code/ui.js","components":["Button"]}
```

标准页优先选 Preact，工具链中的 `standard-js`、`standard-svelte`（Svelte 5 store）、`standard-vue`（Vue 单文件组件中的响应式脚本）也输出同一套组件与动作。标准页只访问受限元素树。需要完整浏览器 API 时选择自定义页。标准页仅把 `preact` 核心交给宿主加载，Hooks 和 JSX 运行时跟随 UI 入口打包。业务入口单独打包，负责通过 SDK 发起授权调用。

目录中的每次出现都有稳定的 `sourceEntryId`。顺序、过滤条件或成员变化时更新 `listRevision`。整列播放前检查 `player.queue-entries` 和 `player.control`，按实际播放来源声明搜索或解析权限。权限不足时仍可浏览。发现页入口和命令均可使用 `{"kind":"plugin","id":"chart"}`，对应的 `icons/list.json` 可以写成 `{"format":"vector-v1","icons":{"bars":["M4 20V12H7V20Z","M10 20V4H13V20Z","M16 20V8H19V20Z"]}}`。资源解析限定在所属插件及安装版本中。详见[协议与上限](PROTOCOLS.md)和[列表播放](SDK.md)。

## 选择开发工具

BiliMusic 官方推荐常规和复杂插件优先使用 Vite 适配器 `@bilimusic/vite-bmplugin`，尤其是 TypeScript 项目和带自定义页面的插件。纯声明主题、图标包和轻量脚本可用官方零配置 CLI `bilimusic-plugin`。

### 用 Vite 预览和构建

`@bilimusic/vite-bmplugin` 和 `create-bmplugin` 尚未发布到 npm。使用 Node.js 24 和 pnpm 12.26.0，从源码体验。

个人插件「音乐榜」锁定了随源码提供的 Vite 适配器。克隆已上架的 0.1.3 版本，在项目目录安装依赖并构建。此前的 Vite 实装已在 macOS 宿主验证签名安装和开页。 [音乐榜源码](https://github.com/licpp/music-charts) · [0.1.3 发布](https://github.com/licpp/music-charts/releases/tag/plugin-licpp.music-charts-v0.1.3) · [实装记录](https://github.com/Sunsy30/bilimusic-plugin/pull/44)

```sh
git clone --depth 1 --branch plugin-licpp.music-charts-v0.1.3 https://github.com/licpp/music-charts.git
cd music-charts
pnpm install --frozen-lockfile
pnpm build
```

运行 `pnpm dev` 后，在浏览器打开 Vite 地址下的 `/src/views/home/`。要预览榜单数据，按音乐榜 README 准备预览快照。

Vite 生产构建默认输出到 `dist/plugin/production/<id>-<version>.bmplugin`。从本机临时签名目录安装包，在实际宿主验证授权、页面和原生能力。 [本机目录回归](#本机目录回归)

### 从 Vite 源码创建新项目

在独立目录克隆上游，先构建适配器和脚手架。用 `--no-install` 生成项目，再用本地 tarball 安装适配器。以下步骤使用已验证的 0.1.0 源码提交。 [上游源码与模板](https://github.com/Sunsy30/bilimusic-plugin/blob/main/README.md)

```sh
git clone https://github.com/Sunsy30/bilimusic-plugin.git
cd bilimusic-plugin
git checkout --detach 54a82278f301eaa76344b131493589b3374cc1b9
pnpm install --frozen-lockfile
pnpm --filter @bilimusic/vite-bmplugin build
pnpm --filter create-bmplugin build
pnpm --filter @bilimusic/vite-bmplugin pack --pack-destination ..
node packages/create-bmplugin/dist/cli.js ../my-plugin --template vanilla-ts --minimal --id author.my-plugin --no-install --no-git
cd ../my-plugin
pnpm add -D --allow-build=esbuild ../bilimusic-vite-bmplugin-0.1.0.tgz
pnpm build
```

最小模板生成 `dist/plugin/production/author.my-plugin-0.1.0.bmplugin`。在 `bmplugin.config.ts` 中填写稳定 ID、用途、入口、支持平台和所需权限。 [清单格式](PACKAGE.md#包格式) · [权限与平台](PERMISSIONS.md)

### 用官方 CLI 开发和调试

```sh
npm install @bilimusic/plugin-sdk @bilimusic/plugin-tools
npx bilimusic-plugin init my-plugin --id author.my-plugin --min-app-version 0.5.0
npx bilimusic-plugin validate my-plugin
npx bilimusic-plugin build my-plugin
```

构建成功后，用 `npx bilimusic-plugin dev my-plugin` 启动开发目录。

1. 使用 Node.js 22 或更新版本，在 BiliMusic 源码目录之外运行示例中的 `init` 命令。将 `author.my-plugin` 改为自己的稳定 ID，填写用途、主要入口和支持平台，逐项标记必需与可选权限。只随某个平台生效的权限在清单中标明平台。 [清单格式](PACKAGE.md#包格式) · [权限与平台](PERMISSIONS.md)
2. 运行 `bilimusic-plugin dev my-plugin`，在已安装依赖的宿主源码根目录复制 CLI 打印的 macOS/Linux 或 PowerShell 启动命令。回环地址、临时公钥和独立应用标识由工具生成。运行中的宿主显示插件使用的权限，可查看该插件自己的日志。保存代码或页面资源后，本地重载产生新实例，便于检查关闭前实例和恢复草稿。
3. 用 `bilimusic-plugin validate` 校验命令、菜单和页面引用、SDK 版本及权限申请。先在 `bilimusic-plugin test` 的模拟环境跑纯逻辑和边界，再在实际桌面宿主里走授权、页面和原生能力。
4. 用 `bilimusic-plugin build` 生成 `.bmplugin` 和内容摘要。从本机临时签名目录安装，重新验证表现，核对关闭开发模式之后仍可通过正常安装路径运行。

## 本机目录回归

使用 CLI 热重载时，用 `bilimusic-plugin dev` 输出的回环目录和宿主启动命令。验证构建后的包在实际宿主里的签名安装，以及更新、回退或目录失联时的行为，可使用 [平台验收矩阵](ACCEPTANCE.md) 和 [本机验证办法](LOCAL_VERIFICATION.md) 中的签名夹具。测试使用独立应用资料和临时密钥。

## 示例 · 章节编辑器

清单注册一个编辑命令和一个页面。权限申请使用 `views.open`、`chapters.read` 和 `chapters.write`。编辑器的时间输入、排序和错误提示由作者的 HTML、CSS 和 JS 实现。

插件逻辑绑定命令和页面操作。

```js
export function activate(sdk) {
  sdk.commands.bind('edit', async () => {
    await sdk.views.open('chapter-editor')
    return null
  })

  sdk.views.handle('chapter-editor', {
    load: () => sdk.chapters.readCurrent(),
    save: ({editToken, entries}) => sdk.chapters.commit({editToken, entries})
  })
}
```

页面打开后调用 `view.request('load', null)` 取得当前分 P、章节和编辑令牌。保存请求由页面发送给插件逻辑，最终通过 `chapters.commit` 交给宿主。收到版本冲突或上下文失效时，页面保留草稿并提示重新读取。宿主的编辑授权、同步及写入规则见 [章节接口](SDK.md#4-播放和音乐数据)。

在固定宿主上出两个插件版本。第一个版本手动编辑章节，第二个版本增加一种时间轴粘贴格式。通过市场测试接口更新包，观察实际输入解析变化，然后回退和卸载。插件停用后，已经保存到歌曲上的章节仍属于音乐库。

## 测试记录

- 为每个所用能力测试成功、用户取消、缺少授权和宿主上下文切换。页面同时检查浅色、深色、窄窗口和键盘操作。重载、关闭和停用要清理订阅、任务及临时资源。
- 用 SDK 模拟器复现网络返回和确定性数据。账号或设备依赖用实际宿主验证。提交截图时使用示例资料，日志中保留错误码和阶段。

## 投稿流程

递增插件版本，先构建并测试，再在源码仓库发布 GitHub Release，显式上传公开的 `.bmplugin` 资产。使用已登录的 GitHub CLI，按所用构建工具发起收录 PR。

- **Vite 项目**在 `bmplugin.config.ts` 的 `marketplace` 中填写 `category`、`name`、`description`、`repository` 和 `supportUrl`。进入插件项目目录，运行 `pnpm exec vite-bmplugin publish --repo licpp/BiliMusic-Plugins`。命令使用现成产物，构建和上传需事先完成。默认根据 GitHub `origin`、标签 `plugin-<id>-v<version>` 和文件名 `<id>-<version>.bmplugin` 定位 Release 资产。地址不同时用 `--release-url <资产HTTPS地址>` 指定。
- **CLI 项目**运行 `npx @bilimusic/plugin-tools publish ./my-plugin --release-url <资产HTTPS地址>`。CLI 校验项目、运行测试、重新构建两次并比对摘要和远端包。也可通过 GitHub `origin` 自动查找同版本 Release 资产。项目根目录可放投稿用的 `plugin.json`，填写名称、描述、分类、关键词和该版本的 `changelog`。用 `--author-name`、`--repository`、`--support-url` 补充归属。
- 两种命令都支持 `--dry-run` 离线查看文件和 PR 摘要。加 `--registry-dir <本机收录仓路径>` 可预览与既有记录合并后的结果。
- 在 PR 补充源码提交号、依赖锁、实际构建和测试步骤、权限用途与已验证的平台。收录仓 CI 比对权限和归属变化，将首次上架或扩权提交交给维护者复核。通过审核的插件由维护者签入 v4，并同步官网和 Gitee。紧急撤回由维护者运行 `npm run plugins:revoke -- --id <插件ID> --version <版本>`。 [投稿仓库](https://github.com/licpp/BiliMusic-Plugins) · [签发与撤回](../PLUGINS.md#维护与发布)
