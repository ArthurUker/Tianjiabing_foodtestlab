// The device row supplies the existing school and instrument binding.
export function initPathogenStationConfig({ api, notify }) {
    const dialog = document.createElement('dialog');
    dialog.id = 'pdStationConfig';
    dialog.className = 'rounded-lg shadow-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto';
    dialog.setAttribute('aria-labelledby', 'pdStationConfigTitle');
    dialog.innerHTML = `
        <section class="bg-white p-5 space-y-4">
            <header class="flex items-center justify-between gap-3">
                <h3 id="pdStationConfigTitle" class="text-lg font-semibold text-gray-800">联机设置</h3>
                <button type="button" data-station-action="close" class="px-3 py-1.5 text-sm rounded bg-gray-100">关闭</button>
            </header>
            <p data-station="binding" class="text-sm font-medium text-gray-800"></p>
            <dl class="space-y-2 text-sm rounded border border-gray-200 p-3 bg-gray-50">
                <div><dt class="font-medium">学校入口</dt><dd data-station="school" class="text-gray-600"></dd></div>
                <div><dt class="font-medium">联机密钥</dt><dd data-station="credential" class="text-gray-600"></dd></div>
                <div><dt class="font-medium">设备连接状态</dt><dd data-station="heartbeat" class="text-gray-600"></dd></div>
            </dl>
            <p class="text-sm text-gray-600">在连接检测仪的 Windows 电脑配置工作站程序。联机请求使用 X-Station-Key，由工作站主动访问平台。</p>
            <div class="space-y-2 text-sm">
                <label class="block">平台地址 <input data-station="base" readonly class="block w-full rounded border border-gray-300 px-2 py-1 font-mono"></label>
                <label class="block">联机心跳 · POST <input data-station="heartbeatUrl" readonly class="block w-full rounded border border-gray-300 px-2 py-1 font-mono"></label>
                <label class="block">连通性检查 · GET <input data-station="checkUrl" readonly class="block w-full rounded border border-gray-300 px-2 py-1 font-mono"></label>
                <label class="block">结果自动上传 · POST <input data-station="uploadUrl" readonly class="block w-full rounded border border-gray-300 px-2 py-1 font-mono"></label>
            </div>
            <div data-station="issued" hidden class="rounded border border-amber-200 bg-amber-50 p-3 text-sm">
                <label class="block font-medium">本次联机密钥 · X-Station-Key
                    <input data-station="key" readonly autocomplete="off" spellcheck="false" class="block w-full rounded border border-gray-300 px-2 py-1 font-mono mt-1">
                </label>
                <p class="text-gray-600 mt-1">关闭窗口后请从工作站配置中读取。平台仅在签发时显示明文。</p>
            </div>
            <p data-station="notice" role="status" class="text-sm text-gray-700"></p>
            <div class="flex flex-wrap gap-2">
                <button type="button" data-station-action="issue" class="px-3 py-1.5 rounded bg-blue-600 text-white text-sm" disabled>签发联机密钥</button>
                <button type="button" data-station-action="revoke" class="px-3 py-1.5 rounded bg-amber-50 text-amber-800 text-sm" disabled>撤销联机密钥</button>
                <button type="button" data-station-action="copy" class="px-3 py-1.5 rounded bg-gray-100 text-gray-700 text-sm" disabled>复制连接参数</button>
                <button type="button" data-station-action="refresh" class="px-3 py-1.5 rounded bg-gray-100 text-gray-700 text-sm">刷新状态</button>
            </div>
            <p class="text-xs text-gray-600">结果上报沿用设备的专用上传密钥（X-API-Key）。实际启动、停止和复位由现场工作站调用 VirusHunter。</p>
        </section>`;
    document.body.append(dialog);

    const $ = (field) => dialog.querySelector(`[data-station="${field}"]`);
    const button = (action) => dialog.querySelector(`[data-station-action="${action}"]`);
    const base = window.location.origin;
    $('base').value = base;
    $('heartbeatUrl').value = `${base}/api/open/pathogen-online/heartbeat`;
    $('checkUrl').value = `${base}/api/open/pathogen-online/connection`;
    $('uploadUrl').value = `${base}/api/open/pathogen-device/upload`;
    const statusLabel = {
        ready: '设备就绪', busy: '设备忙', host_not_running: '上位机未运行',
        device_disconnected: '检测仪未连接', chip_missing: '芯片未就绪',
        fault: '设备故障', checking: '工作站检查中',
    };

    let device = null;
    let config = null;
    let busy = false;
    let timer;
    let refreshVersion = 0;
    const path = () => `/${encodeURIComponent(device.id)}`;

    function render() {
        button('issue').disabled = busy || !config?.canIssue;
        button('issue').textContent = config?.keyConfigured ? '轮换联机密钥' : '签发联机密钥';
        button('revoke').disabled = busy || !config?.keyConfigured;
        button('copy').disabled = busy || !config;
        if (!config) return;
        $('school').textContent = config.schoolOnlineEnabled ? '已开放联机检测' : '隐藏 · 可在学校基本信息中开放';
        $('credential').textContent = config.keyConfigured ? '已签发' : '待签发';
        const when = config.lastSeenAt ? new Date(config.lastSeenAt).toLocaleString('zh-CN', { hour12: false }) : '';
        $('heartbeat').textContent = when
            ? `${statusLabel[config.connectionState] || '工作站已离线'} · 最近心跳 ${when}`
            : '未收到工作站心跳';
    }

    async function refresh() {
        if (!device || !dialog.open || busy) return;
        const version = ++refreshVersion;
        try {
            const result = await api(`${path()}/online`);
            if (version !== refreshVersion || !dialog.open) return;
            config = result;
            render();
        } catch (error) {
            if (version === refreshVersion && dialog.open) $('notice').textContent = error.message;
        }
    }

    async function changeKey(issue) {
        if (busy || !config || !device || (issue ? !config.canIssue : !config.keyConfigured)) return;
        if (config.keyConfigured && !window.confirm(issue
            ? '轮换会断开使用旧联机密钥的工作站。确认轮换？'
            : '撤销会断开联机工作站。确认撤销？')) return;
        busy = true;
        ++refreshVersion;
        $('notice').textContent = '';
        render();
        try {
            const result = await api(`${path()}/online-key`, { method: issue ? 'POST' : 'DELETE' });
            $('key').value = result.stationKey || '';
            $('issued').hidden = !result.stationKey;
            config = { ...config, keyConfigured: issue, lastSeenAt: null, connectionState: 'offline' };
            $('notice').textContent = issue ? '已签发，可复制连接参数。' : '已撤销联机密钥。';
        } catch (error) {
            $('notice').textContent = error.message;
        } finally {
            busy = false;
            render();
            void refresh();
        }
    }

    dialog.addEventListener('click', async (event) => {
        const action = event.target.closest('[data-station-action]')?.dataset.stationAction;
        if (action === 'close' && !busy) dialog.close();
        if (action === 'refresh') void refresh();
        if (action === 'issue' || action === 'revoke') await changeKey(action === 'issue');
        if (action === 'copy' && config) {
            const key = $('key').value;
            const settings = {
                deviceNo: config.deviceNo,
                platformUrl: base,
                heartbeatUrl: $('heartbeatUrl').value,
                connectionCheckUrl: $('checkUrl').value,
                resultUploadUrl: $('uploadUrl').value,
                ...(key ? { stationKey: key } : {}),
            };
            try {
                await navigator.clipboard.writeText(JSON.stringify(settings, null, 2));
                notify(key ? '已复制连接参数和本次联机密钥' : '已复制连接参数', 'success');
            } catch {
                $('notice').textContent = '浏览器未能复制，请选中所需字段手动复制。';
            }
        }
    });
    dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
    dialog.addEventListener('close', () => {
        clearInterval(timer);
        ++refreshVersion;
        $('key').value = '';
        $('issued').hidden = true;
        device = null;
        config = null;
    });

    return function open(row) {
        if (dialog.open) return;
        device = row;
        $('binding').textContent = `${row.device_no} · 学校 ${row.school_code}`;
        $('school').textContent = '正在查询';
        $('credential').textContent = '';
        $('heartbeat').textContent = '';
        $('notice').textContent = '';
        render();
        dialog.showModal();
        void refresh();
        timer = setInterval(refresh, 4000);
    };
}
