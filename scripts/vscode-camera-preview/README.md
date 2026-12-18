# Local Camera Preview

在 macOS 的 VS Code 桌面版预览本机摄像头。通过 FFmpeg AVFoundation 打开设备，视频帧经 VS Code 扩展宿主在本机送到编辑器页签。视频画面不写入磁盘。

## 使用

1. 安装支持 AVFoundation 的 FFmpeg，例如 Homebrew 的 `brew install ffmpeg`。
2. 安装 VSIX 后，在命令面板运行「摄像头预览：打开（Camera Preview）」。
3. 选择设备、输入分辨率和预览帧率，点「开始预览」。首次使用时，macOS 可能提示允许 VS Code 访问摄像头。
4. 可以在预览中从下拉切换摄像头。修改输入分辨率或预览帧率前先停止。关闭或切走预览页签会释放设备。

两个 SHUNCCM 同时接入时，下拉会附上 USB 位置，例如 `USB 2110`、`USB 2120`。确认画面后可为当前端点标记「广角」或「常规角度」，标记随 VS Code 用户配置保存。换插 USB 口后，按画面重新确认位置和标记。

SHUNCCM 可先用 1920×1080 和 15 帧/秒预览。设置的帧率用于预览输出，输入按 30 帧/秒请求。画面旋转、镜像和放大只改变显示。中心指标取原始画面中央 40%×40%，高光和暗部是亮度阈值的像素占比。对焦比较时固定镜头位置、照明和样品。使用数码放大可以看清条带，增加实际卡面像素需调整物理距离。

## 本机打包

```sh
cd scripts/vscode-camera-preview
npx @vscode/vsce package --no-dependencies
code --install-extension local-camera-preview-0.1.1.vsix
```
