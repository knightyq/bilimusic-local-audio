# 主题材质

[官方示例「封面流光」](../../plugins/desktop/bilimusic-examples.cover-glass)包含完整清单和主题文件，最低宿主版本为 0.6.0。

把 [material.json](examples/material.json) 作为 `contributes.themes[].entry` 指向的主题文件，或把其中的 `material` 合并到已有主题。纯主题插件可以继续使用 `entry: null` 和 `permissions: []`。播放封面由宿主读取和绘制，插件不会因此获得播放信息、封面地址或宿主 DOM 的访问权。

## 从玻璃原型迁移

| 原型效果 | 主题声明 | 宿主行为 |
| --- | --- | --- |
| 跟随播放封面 | `material.background.source: "nowPlaying"` | 跟随当前歌曲切换，优先复用缩略图。没有封面、加载中或失败时显示 `backgrounds.app`，没有壁纸时使用主题底色 |
| 固定壁纸 | `material.background.source: "app"` | 使用包内 `backgrounds.app` 的 PNG，沿用[主题资源限制](SDK.md) |
| 模糊底图、调整饱和度 | `background.blur`、`background.saturation` | 只处理背景图层，文字和列表保持清晰 |
| 明暗渐变纱层 | `background.shade` | 以当前模式的 `background` 配色叠加遮罩，单个数值表示均匀遮罩，三个数值分别对应顶部、中间、底部 |
| 顶栏、主导航和播放栏 | `chrome` | 使用 `surface` 配色，保留播放器专属背景和沉浸歌词 |
| 首页卡片、侧栏、歌单卡片、设置分组 | `panel` | 只调整底色透明度，滚动列表不逐行模糊 |
| 队列、操作菜单、通用对话框 | `overlay` | 独立控制弹层底色和模糊 |

## 参数

所有字段从主题 JSON 的 `material` 开始。未声明的区域保留原样。只需在 `material.light` 或 `material.dark` 中填写对应模式要覆盖的字段，同一区域内的其他字段继续继承通用配置。例如 `"dark": {"background": {"shade": 0.8}}` 只改变深色遮罩，仍然跟随通用配置中的封面来源。

| 字段 | 允许值 | 已声明区域内的默认值 |
| --- | --- | --- |
| `background.source` | `app` 或 `nowPlaying` | `app` |
| `background.shade` | 0–1 或三个 0–1 的数值组成的数组 | 0.82 |
| `background.blur` | 0–64 CSS px | 0 |
| `background.saturation` | 0–2 | 1 |
| `chrome.opacity`、`chrome.blur` | 0–1、0–20 CSS px | 0.8、0 |
| `panel.opacity` | 0–1 | 声明 `panel` 时必填 |
| `overlay.opacity`、`overlay.blur` | 0–1、0–32 CSS px | 0.94、0 |

`opacity` 和 `shade` 的值越大，底色越实。数值不带单位，颜色仍为六位十六进制。校验器拒绝空配置、未定义的字段、超出范围的值和任意 CSS。宿主会根据最亮或最暗的背景提高不透明度，并调整文字和强调色以满足对比度要求。配置值是期望效果，最终显示以宿主适配为准。

## 降级与验证

- Android 保留模糊底图和半透明栏，固定栏不再叠加实时模糊，避免滚动内容被裁切。车机、TV、缺少背景滤镜支持的引擎，以及系统要求减少透明度或增强对比度时，回到普通主题。强制颜色模式下停用插件配色。
- 启动快照只保存受限配色和包内壁纸的取色结果，不保存播放封面。关闭主题时宿主移除背景层和材质变量。
- 旧版校验器会拒绝 `material`。开发时用已包含此功能的主分支宿主和仓库内工具链。对外发布时将 `minAppVersion` 对齐实际支持材质的宿主发行版，并保留旧版主题供旧客户端使用。

在仓库根目录构建工具链后可直接校验自己的插件，将示例路径换成插件目录。

```sh
npm run build:plugin-tools
node packages/plugin-tools/dist/cli.mjs validate /path/to/my-theme
node packages/plugin-tools/dist/cli.mjs build /path/to/my-theme
```

建议在浅色和深色下分别切换浅色封面、深色封面和无封面歌曲，再打开播放队列、歌词和设置检查文字、滚动边缘与返回行为。相关讨论见 [#101](https://github.com/licpp/BiliMusic-Desktop/issues/101)。
