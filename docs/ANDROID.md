# Android 预览版

Android 8.0（API 26）及以上，提供 ARM64 APK。启动还需要基于 Chromium 91 或更新版本的 Android System WebView。旧版 WebView 会在载入界面前显示升级提示。应用 ID 为 `app.bilimusic.mobile`，与桌面客户端独立保存数据。

## 已接入

- 共用 Rust 后端：B 站搜索、分 P 展开与独立收藏、歌单、历史搜索、metadata 编辑与手动补全、歌词选择/导入/偏移持久化、视频与弹幕、评论/回复/点赞。
- 手机布局：此刻/搜索/音乐库/歌单/我的底部导航、紧凑播放栏、触控歌曲操作、歌词/视频/评论、浅色与深色主题（系统支持时可选「跟随系统」），适配安全区域与键盘。
- 音频由 Android MediaPlayer 前台服务播放，独立于 WebView；接入系统 MediaSession、通知和锁屏控制、音频焦点、耳机断开暂停、播放唤醒锁。视频仍然按需加载并静音，跟随原生音频时钟。
- 系统返回键优先关闭弹窗、评论、视频全屏、歌词和队列；主页返回进入后台，播放继续。
- Android 10 及以上默认将歌曲保存到系统“下载/BiliMusic”，也可在设置或下载面板中使用系统文件夹选择器指定目录；Android 8/9 需先选择目录。使用 MediaStore / SAF，无需 root 或全盘文件权限。应用内另存离线副本，卸载会删除应用资料与离线副本，已导出的文件仍保留。
- 网络安全配置只允许本机 `127.0.0.1`/`localhost` 媒体代理使用 HTTP，其余连接使用 HTTPS。不开放任意明文网络访问。

## 桌面小组件

桌面小组件有 2×2、2×4 和 5×1 三种尺寸，播放状态与应用内同步。5×1 左侧显示封面，右侧从上到下显示歌名、进度条以及收藏、上一首、播放或暂停、下一首和循环模式。它使用单行尺寸，安装位置由桌面的网格决定。

2×2 和 2×4 在绑定前按宿主选布局。vivo 使用 `*_vivo` 变体（宿主把组件画成约 0.82 倍，尺寸按 1.22 倍预乘），其余宿主按「我的 → 外观 → 桌面小组件」里的密度档位选择紧凑（1:1）、标准（1.2 倍）或舒展（1.46 倍）。

`values/dimens.xml` 与 `layout/widget_music_2x2.xml`、`widget_music_2x4.xml` 是两种密度版式的编辑入口。带 `_standard`、`_roomy` 后缀的尺寸与布局由脚本生成。

```sh
python tools/android-widget/mk-density.py --scale 1.2 --suffix standard
python tools/android-widget/mk-density.py --scale 1.46 --suffix roomy
```

改了源布局或源尺寸后按上面的命令重新生成，两个变体会一起对齐；生成结果随仓库提交，构建不依赖脚本。

## 本地构建

参考 [Tauri Android 环境要求](https://v2.tauri.app/start/prerequisites/#android)，安装 JDK 17、Android SDK 36 和 37.0、Build Tools 36.0.0、NDK 27.2.12479018，并设置 `JAVA_HOME`、`ANDROID_HOME`、`NDK_HOME`。Tauri 2.12 生成的应用使用 `platforms;android-37.0`，Android 原生插件使用 `platforms;android-36`。

macOS 可以使用项目内的环境入口，自动查找用户目录下的 JDK 17 和 Android SDK，仅为本次命令设置环境，不修改全局 Java：

```sh
npm run android:local -- doctor  # 检查组件与 Rust ARM64 目标
npm run android:local -- build   # 首次自动生成工程，再构建 Release APK
npm run android:local -- test    # 原生播放器与界面组件单元测试
```

大屏版默认构建一个包含 ARM64 和 ARMv7 的 APK，由 Android 选择设备支持的 ABI。排查特定设备时可以单独构建一个架构：

```sh
rustup target add aarch64-linux-android armv7-linux-androideabi
npm run android:large-screen                  # ARM64 + ARMv7
npm run android:large-screen -- --target armv7 # 单架构诊断包
```

输出位于 `artifacts/BiliMusic-版本号-Android-LargeScreen/`，通用包文件名包含 `universal`。APK 的最低系统版本为 Android 8.0，界面的兼容基线为 Chromium 66 的 Android System WebView。官网显示一个通用下载项，发布清单保留 ARM64、ARMv7 两条更新记录，供旧版客户端覆盖更新。

车机版启动时由原生界面读取系统实际启用的 WebView 版本。明确低于 66 时，弹窗提示当前版本和最低要求，关闭弹窗后退出本次启动。66 及以上直接进入应用。系统未提供可识别的版本号时，照常尝试启动。

遇到首页可显示但切页空白时，用 `adb shell dumpsys webviewupdate` 检查实际启用的 WebView 版本，并用 `adb logcat -v brief -s chromium AndroidRuntime` 区分前端异常、渲染进程退出和原生崩溃。平台覆盖更新需要同一应用 ID 和发布签名。

### 旧版车机回归

Android 系统版本、系统 WebView 和应用 ABI 分别核验。车机回归使用下列 Google SDK AOSP 镜像。

| AVD | 系统 | 实际 WebView | 分辨率 |
| --- | --- | --- | --- |
| `BiliMusicCarLegacy28` | Android 9 | 66.0.3359.158 | 1280 × 800 |
| `BiliMusicCarLegacy29` | Android 10 | 74.0.3729.185 | 1280 × 720 |

两套镜像均为 `system-images;android-<API>;default;arm64-v8a`，只运行 ARM64。官网旧包在两套镜像上均停留在启动画面。兼容包在两套镜像上通过覆盖安装、原生数据库调用和页面切换。使用搜索框查找 `BV1v5wyzBESJ`，进入详情并播放，原生播放器进度均超过 1 秒。

Android 9 镜像还复现了部分 B 站 AAC 音频播放进度停在 0 的问题。旧系统把分片 MP4 中的空编辑列表解释成了整首歌的填充数据。Android 8／9 车机在播放响应中将这种空编辑列表替换成同长度的填充块，原始缓存仍可按原字节范围读取。

比亚迪 DiLink 4.0 涵盖多种固件。公开实车记录中，2023 款秦 PLUS DM-i 冠军版低配车机为 Android 9，2022 款汉 DM-i 的测试固件为 Android 10。排查具体车机时记录车型年款、车机固件完整版本号、实际 WebView 和 ABI。[秦 PLUS 实车记录](https://github.com/andersonlucasg3/dilink-auto-android/blob/develop/docs/setup.md) · [汉 DM-i 实车记录](https://github.com/kakamatong/DiPlay-Lynk/blob/main/docs/EXISTING_WIFI.md)

```sh
# 在仓库根目录启动已准备好的回归镜像。
sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
ANDROID_AVD_HOME="$PWD/artifacts/android-car-compat/avd" \
  "$sdk/emulator/emulator" -avd BiliMusicCarLegacy28 -port 5584 -no-snapshot-save -noaudio
# 另开终端执行
"$sdk/platform-tools/adb" -s emulator-5584 shell getprop ro.product.cpu.abilist
"$sdk/platform-tools/adb" -s emulator-5584 shell dumpsys webviewupdate
"$sdk/platform-tools/adb" -s emulator-5584 install -r /path/to/signed-universal.apk
```

可用脚本覆盖安装签名测试包并验证启动、浏览切页和原生数据库调用。传入 BV 号时，还会通过应用搜索起播，检查原生播放进度、视频解码与进出全屏。脚本需要独立的 `BiliMusicCar…` AVD 和允许 WebView 调试的测试包。测试记录保存实际系统、WebView、装载 ABI 和关键页面截图。

```sh
node scripts/android-car-smoke.mjs emulator-5584 /path/to/signed-universal.apk \
  arm64-v8a artifacts/android-car-compat/current BV1v5wyzBESJ
```

在 `ro.product.cpu.abilist` 包含 `armeabi-v7a` 的环境中，将 ABI 参数换成 `armeabi-v7a`，脚本会强制装载该库并核对 `primaryCpuAbi`。Apple Silicon 上的上述镜像仅提供 `arm64-v8a`。在 x86 主机上可使用支持 ARMv7 转译的 Android 9 系统镜像。比亚迪定制固件的渲染结果需结合实际设备验证。[Android 模拟器 ABI 说明](https://developer.android.com/studio/releases/emulator#30-0-0)

默认 SDK 在 `~/Library/Android/sdk`，JDK 在 `~/Library/Java/JavaVirtualMachines/`。自定义位置可设置 `ANDROID_HOME`、`NDK_HOME`、`BILIMUSIC_ANDROID_JAVA_HOME`。本地 Release 包仍需签名；要覆盖官网版本，必须沿用原发布签名。

```sh
npm ci
rustup target add aarch64-linux-android
npm run android:init
npm run android:dev
# 正式 release（发布前需要配置自己的签名）
npm run android:build
# 优化后的 Release APK（签名后可安装）
npm run tauri -- android build --apk --target aarch64
```

原生 Gradle 工程由 Tauri CLI 在 `src-tauri/gen/android` 生成，不提交含本机路径的生成物；`scripts/android-prepare.mjs` 补齐网络配置与图标。修改原生播放器请编辑 `native/android-player`。

升级到 Tauri 2.12 后，旧生成工程可能仍使用 Gradle 8 或旧的 wry JNI 调用，后者会导致启动闪退。CLI 重新执行 init 时会保留已存在的模板文件。若出现旧模板提示，请将 `src-tauri/gen/android` 改名备份，再执行 `npm run android:local -- init` 或 `npm run android:init`，并沿用原签名配置。车机脚本使用单独的生成工程。

Release APK 会经过 R8 压缩。Rust 通过 JNI 按类名和方法名调用 `gen/android` 里的 wry 胶水（`RustWebView`、`Ipc` 等），R8 看不到这些调用；wry 自带的 `proguard-wry.pro` 只按方法白名单保留，wry 0.55 新增的 `RustWebView.getCookies`（`cookies_for_url` 读取 Cookie 用）和 `clearAllBrowsingData` 不在名单里，会从 Release 包里被删掉，Android 的网易云网页登录第一次读 Cookie 就在主线程抛 `NoSuchMethodError` 闪退。`scripts/android-prepare.mjs` 生成 `app/proguard-bilimusic-jni.pro` 按类整体保留这些胶水，`android-build` 在签名前还会检查 dex 里仍有这些方法。

`getCookies` 本身还有一处平台差异：`CookieManager.getCookie` 在页面还没有 Cookie 时返回 null，而胶水声明的返回类型非空，Kotlin 的空检查会在 JNI 调用里直接抛异常。刚打开的登录页正是这种状态，所以第一次轮询就会闪退。`scripts/android-glue.mjs` 把胶水里的 `getCookie(url)` 补成 `?: ""`（wry 0.57 的上游修复），并在找不到预期代码时让构建失败，而不是悄悄跳过。

## 下载目录

设置 → 音乐资料 → 已下载音乐，展开后可选择保存文件夹。下载歌曲的底部面板也提供同一入口，选择会保存在本机，不参与云同步。取消选择不改变原目录；目录授权失效时需重新选择，不会悄悄改存其他位置。Android 11 及以上限制授权“下载”根目录，可在其中创建并选择子文件夹，或使用默认公共下载目录。

此前下载的歌曲可在下载列表点击“导出到下载目录”，无需重新联网下载。删除应用内下载仅移除离线副本，系统文件夹内的文件由用户通过文件管理器管理。为避免覆盖用户文件，导出同名文件时由系统文件提供器创建副本。写入失败会尝试移除本次未完成的导出文件，保留应用内源文件。

原生存储用例覆盖 Android 9/10/15 的目录授权、权限撤销、公共下载发布、部分写入清理及越界路径拒绝。参考 [Android 文档与文件访问](https://developer.android.com/training/data-storage/shared/documents-files)和 [MediaStore 共享媒体](https://developer.android.com/training/data-storage/shared/media)。

GitHub Actions 的 `android-build` 构建经过优化和符号剥离的 ARM64 Release 预览 APK，产物名为 `BiliMusic-Android-arm64-preview`，包含 APK 签名、体积及原生桥接类保留验证；避免发布包含大型调试符号的 APK。未运行模拟器或真机自动化测试。本仓库的预览包通过仓库 Secrets 使用固定预览签名，后续预览版可覆盖更新。早期 versionCode 10601 使用临时开发签名，首次更换为固定签名时需要卸载旧包，卸载会清除本地数据。Fork 仓库或未配置签名 Secrets 时会停止签名步骤，需配置自己的固定密钥；正式渠道必须妥善备份发布密钥。开发预览包不应直接替换官网正式发布版本。

## 体验时需留意

后台续播/切歌、锁屏控制、蓝牙耳机、通话音频焦点、系统省电限制，以及不同 WebView 版本的视频同步与弹幕，需要真机反馈。原生服务负责音频及队列，通过原生通道调用共享 Rust 解析下一首，不依赖后台 WebView；系统强行结束整个应用进程后不会自动重启播放。

B 站登录仍为二维码：可以用另一台设备扫码，或截图后尝试 B 站扫一扫的相册识别。未实现 B 站原生手机登录 SDK，不保证客户端支持相册识别。网页资源、登录权限和第三方内容授权限制与桌面一致，参见 [使用声明](../DISCLAIMER.md)。
