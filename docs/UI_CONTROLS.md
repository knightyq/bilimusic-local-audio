# 公共控件与列表

[页面清单](../tests/ui/surfaces.json) 的每个分组记录窗口、输入方式、主题、直接使用的控件、特殊行为和回归文件。`local` 表示该组没有直接引用注册表中的 JSX 控件。`regression` 是代码定位索引，运行测试仍使用各自的命令。新增公共控件在[注册表](../tests/ui/controls.json)中填写实现和示例路径，再补上调用页面和浏览器用例。`check:ui` 会找出未登记或已删除的直接引用及失效的文件路径。

## 选择控件

|用途|接入方法|核对内容|
|---|---|---|
|列表操作|在滚动容器内用 `.playlist-sticky-toolbar` 包住操作行。需要独立页头时提供 `--playlist-toolbar-top`。多 P 和创作者共用 `VideoPartsList` 的 `stickyToolbar`|多选只放在顶部，选择中改为完成。弹框内的子列表不要重复吸顶|
|搜索|`ListSearch` 与 `.library-select-action` 放在同一个 `.library-list-toolbar`。搜索字段用 flex 分配图标、文字和清除按钮|窄屏展开保留多选。Esc 清空并恢复触发按钮焦点|
|普通操作与表单|复用 `.ui-btn` 系列、原生文本框和 `Select`。图标按钮设置可访问名称。分段导航使用 `SegmentedTabs`|文本框可选择、粘贴和调整光标。方向键、Home 和 End 切换标签|
|菜单和弹层|`ActionMenu` 接收锚点或右键坐标。弹层容器按[视口约定](UI_VIEWPORT.md)接入|键盘关闭后回到触发按钮。独立歌词、解锁、迷你和托盘窗口使用各自容器|
|加载与错误|首屏用 `ListSkeleton`，返回时保留原列表。失败使用有明确动作的按钮和关联提示|[Storybook](../tests/ui/Tools.stories.tsx) 覆盖空、长文本、禁用、加载、已选、错误及重试|

普通版通过 `uiStandard.ts` 接入 React Aria 和 Floating UI。车机版使用 `uiAdapter.ts` 的原生按钮与方向键焦点，在页面保留稳定的 `data-focus`。从同级模块导入 `./uiAdapter`，由 Vite 切换实现。构建时核对打包模块图，输出的 `frontend-build.json` 记录适配器和依赖。

## 主题与验证

公共颜色、字号、间距、圆角、触控尺寸、层级和动效在 `src/styles/global.css` 定义。业务组件使用局部选择器或 CSS Modules。插件通过 `workspace.getAppearance()` 和 `appearanceChanged` 读取公开变量，包括 `--font-body`、`--font-control`、`--text-scale`、`--space-xs` 至 `--space-lg`、`--radius-control`、`--radius-panel`、`--control-height` 及 `--motion-feedback`、`--motion-panel`。减少动效模式下两个时长都为 `0ms`。

执行 `npm run check:ui -- --surface library`。浏览器用 80 条记录驱动真实列表，等待末项挂载后测量中点和末尾。查看 `artifacts/ui-plugin/check/library.json` 和同目录截图。工具栏偏移上限为 1 CSS 像素。执行 `npm run check:ui -- --all` 核对所有入口，再用 `npm test` 覆盖菜单去重、元数据编辑和快捷键。Chromium 66 的车机检查由 Linux 工作流执行。
