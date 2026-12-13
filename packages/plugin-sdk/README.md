# BiliMusic Plugin SDK

1.5.0 包含插件私有 Blob 存储、用量变更订阅和主题材质类型。参见[主题材质与迁移示例](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/THEME_MATERIALS.md)。

1.2.0 增加内容目录、标准页和按列表位置播放的契约。通过 `host.getInfo().protocols` 与 `capabilities` 检查能力与授权。列表中的同一首歌可以有多个 `sourceEntryId`，入队后使用 `queueEntryId` 区分。见[入口配置](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/DEVELOPER.md#页面与内容入口)。

用 `npm install @bilimusic/plugin-sdk` 安装。GitHub Releases 的 SDK tarball 可用 `npm install ./bilimusic-plugin-sdk-<版本>.tgz` 安装。

插件入口导出 `activate(sdk, context)`。各端宿主提供同一份 `sdk` 契约和激活条件。使用 `@bilimusic/plugin-sdk` 导入公开类型及 `PluginError`，自定义页面使用 `@bilimusic/plugin-sdk/view` 中的 `view`。可选能力通过 `host.getInfo()` 查询。

主题包可以不含程序入口。`@bilimusic/plugin-sdk/theme` 提供主题文档类型、公开令牌和资源槽位。

接口定义见 [插件 SDK 契约](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/SDK.md)，Vite 与 CLI 上手见 [插件开发者指南](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/DEVELOPER.md)，签名和迁移见 [插件平台文档](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/README.md)。本仓库提供 [作者 CLI](https://github.com/licpp/BiliMusic-Desktop/tree/main/packages/plugin-tools) 和 [独立示例](https://github.com/licpp/BiliMusic-Desktop/tree/main/packages/plugin-tools/examples)。

`createSdk` 和 `createViewClient` 用于宿主或测试环境，接受窄化的消息适配器。调用与事件以 [`contract.mjs`](contract.mjs) 为准，运行时宿主同时检查已签名清单、用户授权、平台和当前会话。
