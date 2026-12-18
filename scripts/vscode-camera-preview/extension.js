const { execFile, spawn } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const vscode = require('vscode');

const ffmpeg = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find(existsSync) ?? 'ffmpeg';
const resolutions = { '720p': '1280x720', '1080p': '1920x1080' };
const previewRates = new Set([10, 15, 24]);
const lensLabels = new Set(['', '广角', '常规角度']);
const jpegStart = Buffer.from([0xff, 0xd8]);
const jpegEnd = Buffer.from([0xff, 0xd9]);
const maxFrameBytes = 4 * 1024 * 1024;

function listCameras() {
    return new Promise((resolve, reject) => {
        const args = ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''];
        execFile(ffmpeg, args, { timeout: 5000 }, (error, _stdout, stderr) => {
            if (error?.code === 'ENOENT') return reject(new Error('找不到 FFmpeg。请先安装 FFmpeg。'));
            if (error?.killed) return reject(new Error('枚举摄像头超时，请刷新设备列表。'));
            // AVFoundation returns an input error after it prints the device list.
            const video = stderr.split('AVFoundation video devices:')[1]?.split('AVFoundation audio devices:')[0];
            if (!video) return reject(new Error('无法读取 macOS 摄像头列表。请确认 FFmpeg 支持 AVFoundation。'));
            const cameras = [...video.matchAll(/^.*?\[([0-9]+)\] (.+)$/gm)]
                .map(([, index, label]) => ({
                    index,
                    label: label.split('  [uid:')[0].trim(),
                    key: label.match(/\[uid:([^\]]+)\]/)?.[1] ?? `${index}:${label.trim()}`
                }))
                .filter(({ label }) => !/^Capture screen\s/i.test(label));
            resolve(cameras);
        });
    });
}

function describeCamera(device, devices, labels) {
    const lensLabel = labels[device.key] ?? '';
    const usbShunccm = device.label === 'SHUNCCM' && /^0x[\da-f]+0c45636b$/i.test(device.key);
    const identicalName = devices.some(other => other.key !== device.key && other.label === device.label);
    const identity = usbShunccm
        ? ` (0c45:636b) · USB ${device.key.slice(2, 6)}`
        : identicalName ? ` #${Number(device.index) + 1}` : '';
    return { ...device, lensLabel, displayLabel: device.label + identity + (lensLabel ? ` · ${lensLabel}` : '') };
}

function readFrames(stream, onFrame) {
    let pending = Buffer.alloc(0);
    stream.on('data', chunk => {
        pending = Buffer.concat([pending, chunk]);
        for (;;) {
            const start = pending.indexOf(jpegStart);
            if (start < 0) {
                pending = pending.subarray(-1);
                return;
            }
            const end = pending.indexOf(jpegEnd, start + 2);
            if (end < 0) {
                pending = pending.length - start > maxFrameBytes ? Buffer.alloc(0) : pending.subarray(start);
                return;
            }
            onFrame(pending.subarray(start, end + 2));
            pending = pending.subarray(end + 2);
        }
    });
}

function activate(context) {
    let currentPanel;
    const savedLabels = Object.assign(Object.create(null), context.globalState.get('cameraLensLabels', {}));
    const open = () => {
        if (process.platform !== 'darwin') {
            vscode.window.showInformationMessage('摄像头预览需要在 macOS 的 VS Code 桌面版打开。');
            return;
        }
        if (currentPanel) {
            currentPanel.reveal(vscode.ViewColumn.Active);
            return;
        }

        const media = vscode.Uri.joinPath(context.extensionUri, 'media');
        const panel = vscode.window.createWebviewPanel(
            'localCameraPreview', '摄像头预览', vscode.ViewColumn.Active,
            { enableScripts: true, localResourceRoots: [media] }
        );
        currentPanel = panel;
        let generation = 0;
        let capture;
        let release = Promise.resolve();
        let closed = false;
        let devices = [];
        const post = message => !closed && panel.webview.postMessage(message);
        const status = (state, message) => post({ type: 'status', state, message });
        const publishDevices = () => post({
            type: 'devices', devices: devices.map(device => describeCamera(device, devices, savedLabels))
        });

        const stop = () => {
            generation++;
            if (capture) {
                const stopping = capture;
                capture = undefined;
                release = new Promise(resolve => {
                    stopping.once('close', resolve);
                    stopping.kill('SIGKILL');
                });
            }
            return release;
        };

        const refresh = async () => {
            try {
                devices = await listCameras();
                publishDevices();
                if (!devices.length) status('error', '未找到摄像头，请连接设备后刷新。');
                else status('idle', '已找到摄像头，可以开始预览。');
            } catch (error) {
                status('error', error.message);
            }
        };

        const start = async ({ key, mode, rate }) => {
            const stopped = stop();
            const run = generation;
            status('starting', '正在打开摄像头…');
            try {
                await stopped;
                if (run !== generation || closed || !panel.visible) return;
                // Re-enumerate before opening since device indices can change after unplugging a camera.
                const connected = await listCameras();
                const device = connected.find(device => device.key === key);
                if (run !== generation || closed || !panel.visible) return;
                if (!device) return status('error', '摄像头已断开，请刷新设备列表。');
                const args = [
                    '-nostdin', '-hide_banner', '-loglevel', 'error',
                    '-f', 'avfoundation', '-pixel_format', 'uyvy422',
                    '-framerate', '30', '-video_size', resolutions[mode], '-i', `${device.index}:none`,
                    '-an', '-vf', `fps=${rate}`, '-c:v', 'mjpeg', '-q:v', '5',
                    '-threads', '1', '-f', 'image2pipe', 'pipe:1'
                ];
                const child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
                capture = child;
                let errorReported = false;
                let diagnostic = '';
                let live = false;
                let awaitingFrame = false;
                const timeout = setTimeout(() => {
                    if (run !== generation || live) return;
                    status('error', '未收到画面。请检查 macOS「隐私与安全性 → 摄像头」或尝试 720p。');
                    stop();
                }, 15000);
                child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-1800); });
                child.on('error', error => {
                    if (run !== generation) return;
                    errorReported = true;
                    status('error', error.message);
                });
                child.on('close', () => {
                    clearTimeout(timeout);
                    if (run !== generation) return;
                    capture = undefined;
                    if (!errorReported) status('error', diagnostic.trim() || '摄像头已断开。');
                });
                child.on('frameDisplayed', id => {
                    if (id === run) awaitingFrame = false;
                });
                readFrames(child.stdout, frame => {
                    if (run !== generation || awaitingFrame) return;
                    if (!live) {
                        live = true;
                        clearTimeout(timeout);
                        status('live', describeCamera(device, connected, savedLabels).displayLabel);
                    }
                    // Keep one pending frame so a slow editor doesn't accumulate video frames.
                    awaitingFrame = true;
                    Promise.resolve(post({ type: 'frame', run, jpeg: frame.toString('base64') })).then(sent => {
                        if (!sent) awaitingFrame = false;
                    }, () => {
                        awaitingFrame = false;
                    });
                });
            } catch (error) {
                if (run === generation) status('error', error.message);
            }
        };

        panel.webview.onDidReceiveMessage(message => {
            switch (message?.type) {
                case 'refresh':
                    if (!capture) refresh();
                    break;
                case 'start':
                    if (devices.some(device => device.key === message.key) &&
                        Object.hasOwn(resolutions, message.mode) && previewRates.has(message.rate)) start(message);
                    break;
                case 'labelLens':
                    if (!devices.some(device => device.key === message.key) || !lensLabels.has(message.label)) break;
                    if (message.label) savedLabels[message.key] = message.label;
                    else delete savedLabels[message.key];
                    context.globalState.update('cameraLensLabels', { ...savedLabels }).then(publishDevices, () => {
                        vscode.window.showWarningMessage('镜头标记本次有效，保存到 VS Code 失败。');
                        publishDevices();
                    });
                    break;
                case 'stop':
                    stop();
                    status('idle', '已停止预览。');
                    break;
                case 'frameDisplayed':
                    capture?.emit('frameDisplayed', message.run);
                    break;
            }
        });
        panel.onDidChangeViewState(({ webviewPanel }) => {
            if (!webviewPanel.visible) stop();
        });
        panel.onDidDispose(() => {
            closed = true;
            stop();
            currentPanel = undefined;
        });
        const template = readFileSync(vscode.Uri.joinPath(media, 'preview.html').fsPath, 'utf8');
        panel.webview.html = template
            .replaceAll('{{cspSource}}', panel.webview.cspSource)
            .replace('{{style}}', panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'preview.css')).toString())
            .replace('{{script}}', panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'preview.js')).toString());
    };

    context.subscriptions.push(vscode.commands.registerCommand('localCameraPreview.open', open));
    context.subscriptions.push(vscode.window.registerUriHandler({
        handleUri(uri) {
            if (uri.path === '/preview') open();
        }
    }));
    context.subscriptions.push({ dispose: () => currentPanel?.dispose() });
}

module.exports = { activate };
