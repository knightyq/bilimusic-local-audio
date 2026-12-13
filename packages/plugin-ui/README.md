# @bilimusic/plugin-ui

在插件的标准页入口默认导出一个视图工厂。宿主负责渲染、键盘焦点、列表滚动和安全区。视图在独立的 QuickJS 上下文中运行。

推荐用 Preact。下面的按钮将点击结果交给业务入口。

```tsx
import {Button, preactView} from '@bilimusic/plugin-ui/preact'

export default preactView<{title: string}>(({state}) => <Button label={state.title} onPress={() => 'refresh'} />)
```

也可以继续用 `components` 聚合：`const {Button} = components`。每个组件同时有命名导出、`displayName` 和 `Symbol.for('bilimusic.host-component')` 标记，构建工具据此收集组件清单，不依赖会被压缩改名的 `Function.name`。

导入 `@bilimusic/plugin-ui/preact` 不会创建 DOM 或注册自定义元素。首次调用 `element()`、`defineView()` 或渲染 Preact 视图时才初始化 Remote DOM polyfill。这样构建期在 Node 中 import 组件元数据不会产生全局副作用。

也可以使用原生 JavaScript。其他框架可以把渲染结果挂载到同一棵受限元素树，更新与关闭分别由 `update` 和 `close` 处理。

```js
import {defineView, element} from '@bilimusic/plugin-ui'

export default defineView((root, state) => {
  const render = value => root.replaceChildren(element('Button', {label: value.title, onPress: () => 'refresh'}))
  render(state)
  return {update: render}
})
```

清单中的 `renderer` 设为 `standard`，`uiEntry` 指向编译出的 `code/ui.js`，组件列表包含 `Button`。打包时标准页只保留对 `preact` 核心模块的引用。宿主在独立上下文提供 Preact 11.3.0，JSX 运行时、Hooks 和其他依赖随视图一起编译。网络、存储和播放请求经由业务入口及其已授权的 SDK 能力处理。

## 在标准页中打开子页

在业务入口读取 `(await sdk.host.getInfo()).protocols?.['standard-navigation'] === 1`，把结果作为 `canPush` 放进页面状态。需要打开详情时，可从标准组件的用户操作返回以下对象。

```ts
onPress: id => ({action: 'detail', payload: {id}, ...(state.canPush && {navigation: 'push'})})
```

业务处理函数返回新的页面状态后，宿主才记录上一级。顶部返回、系统返回和侧滑返回会恢复之前的页面状态及列表位置，回到根页面再次返回才退出。视图的 `update` 要能根据收到的完整状态重绘。普通动作仍在当前页更新，返回空值或动作失败不会新建层级。未声明导航协议的旧宿主可沿用页面内的返回按钮。

每个标准页最多保留 8 层历史，每层的状态和输入记录合计不超过 128 KiB。歌曲列表等大数据使用目录引用即可。
