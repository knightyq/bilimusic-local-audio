# 独立作者工程验收样板

所有样板直接依赖公开 SDK。构建在作者工程内运行，临时输出可进入签名目录验证。分别保留宿主的 Git 提交和二进制摘要，并在同一宿主上观察换包前后的行为。

在 BiliMusic 源码检出中运行下列命令前，先执行 `npm run build:plugin-tools`；CLI 与目录脚本依赖 `packages/plugin-tools/dist` 构建产物。

- 命令 `node packages/plugin-tools/dist/cli.mjs init <空目录> --id test-author.chapters` 创建章节编辑器 `1.0.0`。建立临时目录、安装、选择含可编辑章节的分 P 并验证保存。将 [新版时间轴解析](chapters-update/timeline.js) 复制到 `code/timeline.js`，把清单版本升到 `1.0.1`。再安装后，粘贴 `0:01.250|序曲` 应将起点保存为 1250 毫秒。回退验证旧版解析与此前已保存的章节。
- [文件转换](file-converter/manifest.json) 从宿主选择 TSV 文件，插件解析并显示转义后的 CSV，可复制或导出。覆盖取消选取、拒绝剪贴板权限和重选导出路径。
- [音频波形](audio-waveform/manifest.json) 通过文件、正在播放曲目或麦克风获取 PCM，插件独立计算峰值并绘图。验证首次授权、无设备、拒绝、结束后释放和仍可持续播放。样板平台当前只声明 macOS。

作者可用 `node packages/plugin-tools/dist/cli.mjs validate <工程目录>` 验证包、`test` 运行工程测试、`dev` 启动回环签名目录。`dev` 等待源码变化并原子生成新签名目录，同时打印宿主配置所需的本机 URL 和临时公钥。主站、镜像及统计地址均指向同一个本机服务器。
