# BiliMusic Plugin Tools

1.3.0 使用 SDK 1.5.0 校验主题材质配置，可构建带有材质声明的纯主题包。参见[主题材质与迁移示例](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/THEME_MATERIALS.md)。

1.2.0 可分别构建业务入口、标准页和 HTML。标准页的 `uiEntry` 引用输出路径，例如 `code/ui.js`，可从 `code/ui.tsx` 编译。项目安装 `@bilimusic/plugin-ui` 并按框架安装依赖。详见[入口配置](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/DEVELOPER.md#页面与内容入口)。

使用 Node.js 22 或更新版本和 npm。

```sh
npm install --global @bilimusic/plugin-tools
bilimusic-plugin init my-plugin --id myname.chapter-editor
cd my-plugin
npm install
bilimusic-plugin test
bilimusic-plugin validate
bilimusic-plugin build
```

`build` 生成 `.bmplugin` 并打印 SHA-256。esbuild 支持 `.ts`、`.tsx`、`.jsx` 源码以及 npm 依赖。清单填写构建后的包内 `.js` 路径。

将包上传到 GitHub Release 后，通过已登录的 GitHub CLI 投稿。工具执行本机校验、测试和确定性构建，比对远端包，并提交包含新版本条目的元数据 PR。

```sh
npx @bilimusic/plugin-tools publish . --release-url https://github.com/owner/repo/releases/download/v1.0.0/plugin.bmplugin
```

可用 `--repo owner/name` 选择收录仓。省略 `--release-url` 时自动查找 GitHub origin 的版本 Release。加 `--dry-run` 离线预览文件与 PR 摘要，加 `--registry-dir <本机收录仓路径>` 可预览合并后的历史。审核通过后由市场维护者签发目录。

运行 `bilimusic-plugin dev` 启动签名的回环开发目录，文件保存后重新打包。保持工具进程运行，在新终端进入已安装依赖的 BiliMusic 宿主源码根目录，复制 CLI 打印的 macOS/Linux 或 Windows PowerShell 命令。调试宿主使用独立应用标识和临时目录公钥。桌面开发入口适用于 macOS、Windows 和 Linux。

[插件开发者指南](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/DEVELOPER.md) · [SDK 文档](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/SDK.md) · [投稿仓库](https://github.com/licpp/BiliMusic-Plugins)

For the locate-current-playback action, map the `locate-fixed` slot to the source icon (for example, `{"locate-fixed":"lucide:locate-fixed"}`). An identically named SVG is picked up automatically.

## 共享 core

`@bilimusic/plugin-tools/core` 提供构建、校验和发布共用的纯 Node API，不加载 esbuild：

```js
import {buildPluginArchive, readPluginArchive, validateManifestObject} from '@bilimusic/plugin-tools/core'
```

该入口附带 TypeScript 类型声明、声明映射和 source map；实现由 `tsc` 从 `core/*.ts` 与 `src/*.mts` 构建到 `dist/`，CLI 入口为 `dist/cli.mjs`。

市场图片用 `validateMarketplaceAssets(projectDirectory, id)` 发现并校验 `marketplace/icon.*` 与最多 8 张 `marketplace/screenshots/*`（单图 ≤3 MiB），返回可直接加入 registry 提交的二进制文件。把结果传给 `publishArtifact` 的 `options.marketplace` 后，图片与写有 `icon`/`screenshots` 的 `plugin.json` 一起提交；dry-run 只打印图片大小预览。

权限契约由 `core/permissions.ts` 只读转发 SDK 的 `permissions.mjs`：`PERMISSIONS`、`INTRODUCED_IN`、`platformRules` 及 `PermissionName` 等类型从 core 导出，不生成第二份定义。

契约与平台常量同样从 core 只读转发，供 Vite 适配器和作者 lint 读取：

```js
import {HOST_CONTRACTS, METHODS, PACKAGE_FORMAT, PLUGIN_PLATFORMS, PLUGIN_VIEW_TARGETS} from '@bilimusic/plugin-tools/core'
```

`HOST_CONTRACTS` 登记宿主消费的标准 provider 契约及其版本（例如 `catalog.video-search` → `1`）；`ContractName` 类型表示开放的跨插件契约命名空间。值与 SDK 是同一份冻结对象，不复制定义。
