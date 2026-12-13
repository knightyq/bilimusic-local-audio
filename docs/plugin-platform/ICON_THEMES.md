# 图标主题

主题插件可通过 `contributes.iconThemes` 声明一到多个图标风格，最多 25 项。每项包含插件内唯一的 `id`、显示用的 `title` 和 `entry`。入口是 `themes/` 或 `icons/` 下的 JSON，原始 UTF-8 文件最多 256 KiB。

```json
{
  "iconThemes": [{"id": "rounded", "title": "圆角图标", "entry": "themes/rounded.json"}]
}
```

将这段声明放在清单的 `contributes` 下。纯图标主题可使用 `entry: null` 和 `permissions: []`，目录元数据的 `category` 填 `theme`。插件配色使用单独的 `contributes.themes`。同一个包可提供两者。用户从「设置 → 外观 → 图标风格」选择本机使用的图标，也可在插件详情预览。

## vector-v1

```json
{
  "format": "vector-v1",
  "defaults": {"viewBox": "0 0 24 24", "mode": "stroke"},
  "icons": {
    "play": {"mode": "fill", "paths": ["M8 5v14l11-7Z"]},
    "pause": ["M9 5v14M15 5v14"],
    "heart": {
      "paths": [{"d": "M12 20C8 17 4 13 4 9a4 4 0 0 1 8-1a4 4 0 0 1 8 1c0 4-4 8-8 11Z", "fill": "none", "stroke": "#B82963", "darkStroke": "#FF8FB8", "strokeWidth": 2}],
      "filled": [{"d": "M12 20C8 17 4 13 4 9a4 4 0 0 1 8-1a4 4 0 0 1 8 1c0 4-4 8-8 11Z", "fill": "#B82963", "darkFill": "#FF8FB8"}]
    }
  }
}
```

- `icons` 使用小写连字符语义名，最长 64 字符。未提供的槽位使用默认图标。配色主题的五个 PNG 槽位可继续使用，矢量包覆盖对应图标时优先渲染矢量。
- 图标可简写为路径数组，也可使用带 `paths` 的对象。数组含 1 到 16 条路径，每条是字符串或带 `d`、可选 `fillRule` 和 `opacity` 的对象。填充规则为 `nonzero` 或 `evenodd`，透明度为 0 到 1。
- `filled` 使用相同的路径格式。宿主在实心或激活状态下用这组路径，缺省以当前颜色填充。
- `defaults` 和各图标可指定 `viewBox`、`mode`、`strokeWidth`、`strokeLinecap` 和 `strokeLinejoin`。缺省使用 `0 0 24 24`、`fill`、线宽 2、圆头和圆角。描边宽度使用图标坐标单位，必须为正数。端点可为 `butt`、`round`、`square`，连接处可为 `miter`、`round`、`bevel`。视口必须为四个有限数字，后两个数字必须大于 0。
- `d` 每条最多 8192 个字符。只允许 SVG 路径命令字母、数字、标点 `.,+-` 和空白。旧版路径在省略颜色字段时继续沿用图标的绘制方式和控件前景色。
- 路径可用 `fill`、`stroke` 覆盖填充与描边，用 `darkFill`、`darkStroke` 覆盖深色模式下的对应颜色，用正有限数 `strokeWidth` 覆盖描边宽度。缺省深色值继承普通值。颜色仅接受 `none`、`currentColor`、`#RGB`、`#RRGGBB` 或 `#RRGGBBAA`，颜色字段不接受函数、变量或外链。实心强调按钮使用控件前景色替代固定颜色以保证辨识度。彩色图标主题应将 `minAppVersion` 设为 `0.5.2` 或更高。

## 从 SVG 制作插件

1. 选择允许再分发的图标库，保存其许可证与归属信息。
2. 取出 `viewBox` 与各 `path` 的 `d`。将几何变换预先应用到路径，必要时把线段和其他形状转换为路径。将指数写法展开为普通十进制，沿用素材的描边和填充规则。
3. 按语义槽位保存 JSON。相同视口的图标共用 `defaults`。给高频切换的图标提供 `filled` 可在详情页预览实心效果。
4. 使用仓库的 `node packages/plugin-tools/dist/cli.mjs build <插件目录>` 构建，并使用 `node scripts/plugins/catalog.mjs validate` 校验目录。源码检出中先运行 `npm run build:plugin-tools`。

[L0 自动技术审查](PACKAGE.md)适用于仅贡献图标主题的包。清单入口须为 `null`，权限与依赖为空。包内仅包含清单、声明引用的 JSON 和图标目录下的 `LICENSE.txt` 或 `NOTICE.txt`。目录投稿仍通过现有作者归属、版本、摘要和托管资源校验。官方示例的目录归属采用既有 `bilimusic-examples` 发布命名空间，源元数据将 BiliMusic 标为作者。

目录线格式与既有版本兼容。安装图标主题包需要包含 `iconThemes` 支持的客户端构建。

## 语义槽位

| 槽位 | 槽位 | 槽位 | 槽位 |
| --- | --- | --- | --- |
| `activity` | `album` | `arrow-down` | `arrow-down-to-line` |
| `arrow-down-up` | `arrow-left` | `arrow-right` | `arrow-up` |
| `arrow-up-circle` | `arrow-up-down` | `arrow-up-from-line` | `arrow-up-right` |
| `audio-lines` | `bookmark` | `bookmark-plus` | `calendar-days` |
| `captions` | `chart-no-axes-column` | `chart-no-axes-column-increasing` | `check` |
| `chevron-down` | `chevron-left` | `chevron-right` | `chevron-up` |
| `circle-alert` | `circle-check` | `clipboard-paste` | `clock` |
| `cloud` | `columns2` | `copy` | `disc` |
| `download` | `expand` | `external-link` | `eye` |
| `eye-off` | `file-audio` | `file-text` | `filter` |
| `flame` | `folder` | `folder-heart` | `folder-input` |
| `folder-open` | `folder-pattern-1` | `folder-pattern-2` | `folder-pattern-3` |
| `folder-pattern-4` | `folder-pattern-5` | `folder-pattern-6` | `folder-pattern-7` |
| `folder-pattern-8` | `folder-output` | `folder-plus` | `folder-sync` |
| `gauge` | `globe` | `grip-horizontal` | `grip-vertical` |
| `hard-drive` | `headphones` | `heart` | `history` |
| `home` | `image` | `image-plus` | `info` |
| `keyboard` | `languages` | `layers` | `library` |
| `link2` | `list-checks` | `list-music` | `list-ordered` |
| `list-plus` | `list-tree` | `list-video` | `loader` |
| `locate-fixed` | `lock` | `log-in` | `log-out` |
| `maximize` | `menu` | `message-circle` | `message-square-plus` |
| `message-square-text` | `minimize` | `minus` | `monitor` |
| `monitor-play` | `moon` | `more-horizontal` | `more-vertical` |
| `music` | `palette` | `panel-bottom-close` | `pause` |
| `pencil` | `picture-in-picture` | `play` | `plus` |
| `power` | `puzzle` | `qr-code` | `radio` |
| `refresh` | `repeat` | `repeat-1` | `rotate-ccw` |
| `rotate-cw` | `scan-search` | `search` | `search-x` |
| `send` | `settings` | `settings2` | `shapes` |
| `share` | `shield-check` | `shuffle` | `skip-back` |
| `skip-forward` | `sliders` | `smartphone` | `smile` |
| `sparkles` | `square` | `square-check` | `star` |
| `sun` | `theme-system` | `timer` | `trash` |
| `triangle-alert` | `tv` | `tv-minimal-play` | `type` |
| `unlink2` | `unlock` | `user` | `user-minus` |
| `user-plus` | `volume` | `volume-x` | `wand-sparkles` |
| `waves` | `move` | `x` | `zap` |

## 一键导入开源图标

在 BiliMusic 仓库执行以下命令。目录来源递归读取 SVG，优先用与语义槽位同名的文件，自动寻找同名 `-filled` 变体。图标重名时可在映射里使用相对于导入目录的路径。Iconify 来源可直接使用任意 `@iconify-json/*` 包内的 `icons.json`，映射值可写图标名或 `图标集:图标名`。

源码检出中先运行 `npm run build:plugin-tools`，下面两条命令依赖 `packages/plugin-tools/dist` 构建产物。

```sh
node packages/plugin-tools/dist/cli.mjs import-icons --from svg-dir ./heroicons/24/outline --map ./svg-map.json --output ./themes/outline.json
node packages/plugin-tools/dist/cli.mjs import-icons --from iconify ./node_modules/@iconify-json/tabler/icons.json --map ./tabler-map.json --output ./themes/tabler.json
```

映射文件以 BiliMusic 语义槽位为键，值为来源图标名，或者按顺序给出默认和实心图标名。例如 Tabler 可使用 `{"heart":["heart","heart-filled"],"search":"search","settings":"settings"}`。两个状态须共用视框，实心状态可使用带填充的彩色图形。文件夹徽章使用 `folder-pattern-1` 至 `folder-pattern-8`，跟随系统主题使用 `theme-system`，可以同样按槽位映射。定位当前播放使用 `locate-fixed`，例如 Lucide 映射 `{"locate-fixed":"lucide:locate-fixed"}`。

导入器把基础 SVG 几何转为路径并校验输出，随后显示槽位覆盖量。导入器保留实色填充、描边、线宽及透明度，支持单条路径混合填充和描边。未声明填充色的 SVG 使用宿主前景色。具有不同描边端点或连接方式的路径需先转换为填充轮廓。SVG 的滤镜、蒙版、渐变和外部资源超出 `vector-v1` 的表达范围。请按所选图标集的许可证附上相应声明。
