# 视口、焦点与弹层接入

普通版与大屏版在入口挂载一次 `ViewportProvider`。原生容器按 CSS 像素写入窗口与键盘数据。`safe-area.css` 合成设备边距与用户偏移，`mobileKeyboard.ts` 归一化键盘和可见高度。视口层取得已经合成的四边距离，与可见范围及可选宿主矩形求交。布局不再自行扣减原生键盘高度或手动偏移。

| 场景 | 组件或接口 | 使用方式 |
| --- | --- | --- |
| 全屏详情页 | `MobilePage` → `PageFrame` | 固定页头，正文用 `mobile-page-content` 滚动。保留滑动返回和前一页滚动状态 |
| 收藏、确认、设置、视频选择 | `CollectionDialog` → `OverlayRoot` + `Dialog` / `Sheet` | 有底栏时传入 `scrollLayout`，标题和按钮放在滚动区外。需要独立滚动的列表设置 `min-height: 0` |
| 最近搜索 | `SearchHistoryStrip` | 短记录按内容高。手机上限取布局高度的 72% 和可用高度中较小者。底部安全区只用作面板内边距 |
| 歌单选择 | `PlaylistPicker` | 标题与选中歌曲保持可见，只滚动歌单和新建表单 |
| 登录、创建歌单、编辑元数据、歌词、导入、评论、插件命令与提示 | `OverlayRoot` + `useOverlayDismiss` + `useModalFocus` | 复用同一层的 ref，支持表单、内容区域和自定义手势。背景和其他弹层随栈顶切换不可交互 |
| 选择列表和菜单 | `Select`、`ActionMenu` | 从 `viewportBounds` 取得边界。浮动键盘场景按遮挡矩形选择可用空间 |
| 独立插件 WebView | `childViewport` | 视图与页面区域求交后再按设备比例向内取整。已裁掉的边距不再传给子页面重复使用 |

入口按钮提供可访问名称。列表项用 `data-row-id` 保留稳定身份，大屏按钮用 `data-focus`。弹层关闭时依次尝试原控件、相同条目标识的控件、列表容器。列表容器可以标记 `data-focus-list`。窗口快捷键将 Esc 与系统返回派发到同一栈，键盘可见时优先关闭键盘。新弹窗不用额外监听全局返回。

运行 `npm run check:ui -- --surface search` 会在完整构建样式下走最近搜索、二次确认、歌单选择和新建输入。输出的 `geometry.json` 分别记录外框、列表末行、清空按钮、输入框及标题范围。键盘用例覆盖 WebView 已缩小和窗口仅收到遮挡高度两种输入。系统合成与实际输入法行为由设备体验确认。
