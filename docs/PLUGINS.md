# BiliMusic 插件

BiliMusic 0.5.0 起提供跨端可执行插件平台。主题、交互页面、探索卡片、榜单、歌词源和工具均可随签名 `.bmplugin` 包独立更新。在应用内「设置 → 插件」搜索、安装、更新和评分，也可以随时停用插件或撤销权限。

同一份插件逻辑和响应式页面可在 macOS、Windows、Linux、iOS、Android 手机／平板、车机／TV 与 HarmonyOS 上按声明运行。宿主校验包、客户端版本、平台和所需能力，并在隔离环境中运行插件。联网、读写和账号操作需要对应的用户授权。

[官网插件市场](https://bilimusic.cn/plugins) · [开发者指南](plugin-platform/DEVELOPER.md) · [SDK 接口契约](plugin-platform/SDK.md) · [包格式与分发](plugin-platform/PACKAGE.md)

0.6.0 开发版支持直接提供歌曲目录、使用宿主控件的标准页和自定义网页。三种入口可共享同一套数据与列表播放能力。见[页面与内容入口](plugin-platform/DEVELOPER.md#页面与内容入口)及[官网示例](https://bilimusic.cn/plugins#examples)。

## 创建和提交新插件

常规和复杂插件首选官方推荐的 Vite 适配器 `@bilimusic/vite-bmplugin`，尤其是 TypeScript 项目和带自定义页面的插件。纯声明主题、图标包和轻量脚本可用零配置 CLI `bilimusic-plugin`。 [源码上手与 CLI 调试](plugin-platform/DEVELOPER.md#选择开发工具)

1. 构建并测试插件，在源码仓库发布 GitHub Release，显式上传公开的 `.bmplugin` 资产。
2. 使用已登录的 GitHub CLI，按构建工具选择投稿命令。Vite 使用已构建的包，官方 CLI 会执行自己的两次确定性构建。 [投稿命令与离线预览](plugin-platform/DEVELOPER.md#投稿流程)
3. 收录仓 CI 核对包和历史，按首次投稿、扩权或常规更新分级，并在 PR 中更新体检报告。首次投稿和扩权由维护者人工复核。请在 PR 补齐源码提交、依赖锁、权限用途和已验证的平台。
4. 维护者签发 v4 目录，将审核通过的包与目录同步至官网和 Gitee。作者继续在自己的 Release 中维护公开资产。

作者 ID 是插件命名空间。收录仓中的作者可填写 `maintainers`，插件可覆盖维护者并填写 `repository`、`supportUrl`。受控 `organization` 由维护者按白名单配置。官网 `index-v4.json` 展示这些归属及托管信息。签名载荷 `catalog-v4.json` 沿用 0.5.0 客户端严格校验的字段。

[投稿指南](https://github.com/licpp/BiliMusic-Plugins/blob/main/SUBMITTING.md) · [插件收录仓库](https://github.com/licpp/BiliMusic-Plugins)

## 维护与发布

### 签发 v4 目录

客户端经 `BILIMUSIC_PLUGIN_DESKTOP_RECOVERY_PUBLIC_KEY` 信任离线恢复根。维护者用离线恢复根签发 `trust-desktop.json` 授权在线密钥，在线密钥签发 `catalog-v4.json`。官网市场读取同批生成的 `index-v4.json`。隔离保存恢复和在线私钥，在客户端构建和目录验证环境使用对应公钥。

源码检出中，以下命令以及 `node --test scripts/tests/test_plugin_catalog.mjs` 依赖 `packages/plugin-tools/dist` 构建产物。首次运行或修改 `packages/plugin-tools/core` 后先执行 `npm run build:plugin-tools`；从 npm 安装的 `@bilimusic/plugin-tools` 已包含产物，无需此步。

```sh
node scripts/plugins/catalog.mjs trust-desktop --epoch <纪元> \
  --not-before <开始时间> --expires <授权到期时间> \
  --public-key <在线公钥.pem> --recovery-private-key <离线恢复私钥.pem> \
  --output <授权文件.json>
node scripts/plugins/catalog.mjs build-desktop-v4 --source <收录目录> \
  --private-key <在线私钥.pem> --recovery-public-key <离线恢复公钥.pem> \
  --trust <授权文件.json> --output <候选目录> \
  --previous <上一版v4目录> --revision <修订号> --expires <目录到期时间>
node scripts/plugins/catalog.mjs verify-desktop-v4 --directory <候选目录> \
  --recovery-public-key <离线恢复公钥.pem>
```

命令中的时间使用 ISO 8601。首次签发使用 `--first-release --revision 1`。同一纪元内递增修订号，轮换在线密钥时递增纪元。已发布的插件版本和包摘要保持固定。撤回记录随目录单调累积，修复通过新插件版本发布。

先让两个来源的包与资源可读，再发布同一份验签通过的目录。Gitee 用一次提交发布完整变更，官网通过原子切换版本目录的 `current` 链接发布。上线后分别核对签名、索引和包摘要。

```sh
node scripts/plugins/catalog.mjs verify-desktop-v4 --url https://bilimusic.cn/plugin-registry/ \
  --recovery-public-key <离线恢复公钥.pem>
node scripts/plugins/catalog.mjs verify-desktop-v4 --url https://raw.giteeusercontent.com/yoaker/BiliMusic-Plugins/raw/main/plugin-registry/ \
  --recovery-public-key <离线恢复公钥.pem>
```

### 90 天续签

维护者在配置了官网 SSH、Gitee Git 权限及 v4 本地签名材料的机器上运行 `npm run plugins:renew`。在线密钥授权默认有效 365 天。目录默认签发 90 天，剩余 30 天进入续签窗口，常规续签至少间隔 7 天。目录到期不得晚于在线密钥授权，签发窗口不足时先续发授权或轮换密钥。

本机命令优先使用 `PLUGIN_WEBSITE_SSH` 和 `PLUGIN_WEBSITE_ROOT`。缺少的值从 `~/.config/BiliMusic/plugin-signing/deploy.json` 读取，文件权限设为 `0600`。

```json
{"websiteSsh": "deploy@example.com", "websiteRoot": "/path/to/plugin-releases"}
```

续签保留现有包摘要和撤回集合，并递增目录修订号。脚本先验签并发布 Gitee，再切换官网并复验。官网复验失败会恢复原目录链接。若镜像已经发布而官网未切换，重跑可继续同一次续签。回环回归用 `node --test scripts/tests/test_plugin_catalog.mjs`。

自动续签工作流每 6 小时检查一次，由 `PLUGIN_V4_AUTO_RENEW` 启用，在 `plugin-catalog-publisher` runner 上运行。配置 `PLUGIN_WEBSITE_ROOT`、`PLUGIN_WEBSITE_URL`、`PLUGIN_MIRROR_GIT` 和 `PLUGIN_MIRROR_URL` 指定发布位置及公开验签地址，并用 `PLUGIN_V4_SIGNING_KEY_PATH` 和 `PLUGIN_V4_ROOT_KEY_PATH` 指定在线私钥与离线恢复根公钥的本机路径。

### 紧急撤回

在配置了官网 SSH、Gitee Git 权限及本机 v4 签名材料的机器上运行以下命令。工具将指定的已发布版本写入撤回集合，重签有效期 90 天的 v4 目录，并按续签流程更新和复验双源。

```sh
npm run plugins:revoke -- --id <插件ID> --version <已发布版本>
```

撤回记录随目录累积，后续从收录仓完整构建时也要保留上一版签名目录的撤回记录。修复后使用新版本重新投稿。回环测试覆盖撤回、镜像同步和验签。

### 发布 SDK 与工具包

`@bilimusic/plugin-sdk` 与 `@bilimusic/plugin-tools` 按包发布，入口是 `.github/workflows/release-npm.yml`，仅能从 `main` 手动触发（`workflow_dispatch`）。输入 `package` 选择包，`dist_tag` 选择 `next` 或 `latest`，`dry_run` 默认开启。工作流在受保护的 `npm-release` 环境运行，通过 OIDC Trusted Publishing 发布并附带 provenance（Node 22，发布前升级到 npm 11.5.1 及以上），仓库不保存 npm 令牌。npm 上的包需把同一工作流文件名 `release-npm.yml` 登记为 Trusted Publisher；首次绑定或更换维护者时，可先用维护者账号在本地发布一次，之后走工作流。

工作流先执行 `npm ci` 与 `npm run build:plugin-sdk`，并核对提交的运行时产物（`git diff --exit-code -- packages/plugin-sdk/*.mjs`），再运行 JavaScript 测试、前端构建和 `plugin_runtime` Rust 测试。SDK 的 `prepack` 在打包前重新生成声明文件。发布前用 `npm pack --silent --workspace <包> --dry-run --json` 生成文件清单，交给 `scripts/plugins/check-npm-pack.mjs` 校验白名单：测试、脚本和构建源码不得进入 tarball，TypeScript 生成的 `dist/*.map` 保留。`tests/workspace.test.mjs` 同时检查工作区内互相引用的版本与清单一致。发布前还会拒绝已存在的版本，以及把带预发布后缀的版本发到 `latest`。

正式发布会在步骤摘要中写入包名、版本、dist-tag、提交和是否 dry-run。发布后用 `npm view @bilimusic/plugin-sdk versions --json` 或 `npm view @bilimusic/plugin-tools dist-tags` 核对。版本有问题时先 `npm deprecate` 标记，修复后以补丁版本重新发布。`bilimusic-platform` 等下游仓库在发布后把依赖更新为新的固定版本，并重跑其测试。

## 下载量和评分

官网和应用内展示同一套统计。插件包通过校验并成功安装或更新后，客户端上报匿名凭证。官网暂时不可达时保存在本机，连接恢复后补报。服务端对重试凭证去重，下载量反映成功装入的包次数。

已安装插件可以在应用内评一到五星并修改评分。客户端为每个插件随机生成评分凭证，服务端仅保存凭证摘要，对外展示平均分和人数。重建本机资料会生成新凭证。
