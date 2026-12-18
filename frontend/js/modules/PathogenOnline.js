import { authService } from '../services/AuthService.js';
import { permissionService } from '../services/PermissionService.js';

const CONNECTION = {
    unregistered: '等待现场联机服务接入',
    offline: '与现场联机服务的通信已中断',
    host_not_running: 'VirusHunter 上位机未启动',
    device_disconnected: '上位机已连接，检测设备未连接',
    chip_missing: '检测设备已连接，芯片未识别',
    ready: '检测设备已就绪',
    busy: '检测设备正在运行或复位',
    fault: '检测设备报告故障',
    checking: '正在核对设备和芯片',
};
const RUN = {
    queued: '开始指令已提交，等待工作站领取',
    starting: '指令已领取，等待设备确认启动',
    running: '检测进行中',
    cancel_requested: '中止指令待现场确认',
    reset_pending: '设备已停止，正在等待复位',
    awaiting_result: '设备已完成，等待结果入库',
    completed: '检测结果已入库',
    aborted: '任务已中止',
    failed: '检测未完成，请查看设备提示',
    expired: '开始指令已过期，请确认设备就绪后再开始',
};
const ACTIVE = new Set(['queued', 'starting', 'running', 'cancel_requested', 'reset_pending', 'awaiting_result']);
const STOPPABLE = new Set(['queued', 'starting', 'running']);
const TARGET = 'pathogen-online-test';

async function request(path, method = 'GET', body) {
    const token = authService.getToken();
    if (!token) throw new Error('请登录后查看联机检测');
    const response = await fetch(`/api/pathogen-online${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        cache: 'no-store',
        signal: AbortSignal.timeout(6000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
        const error = new Error(data?.error || '联机服务暂时不可用，请刷新状态');
        error.status = response.status;
        throw error;
    }
    return data;
}

function updateOptions(select, items, emptyLabel) {
    const before = select.value;
    const options = items.map(([value, label]) => new Option(label, value));
    if (JSON.stringify(items) === select.dataset.options) return;
    select.dataset.options = JSON.stringify(items);
    select.replaceChildren(new Option(emptyLabel, ''), ...options);
    if (items.some(([value]) => value === before)) select.value = before;
    else if (!select.name && items.length === 1) select.value = items[0][0];
}

function duration(seconds) {
    if (seconds == null) return '待设备回报';
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    return `${hours ? `${hours} 小时 ` : ''}${minutes} 分 ${seconds % 60} 秒`;
}

export function initPathogenOnline({ signal, onCompleted }) {
    const section = document.getElementById(TARGET);
    const menu = document.querySelector(`[data-target="${TARGET}"]`);
    if (!section || !menu) return;
    const el = (part) => section.querySelector(`[data-online="${part}"]`);
    const deviceSelect = el('devices');
    const form = el('form');
    const projects = el('projects');
    const field = (name) => form.elements.namedItem(name);
    const canWrite = () => permissionService.hasPermission('records:create');
    const active = () => devices.find((device) => device.id === deviceSelect.value);
    const endpoint = (device) => `/devices/${encodeURIComponent(device.id)}`;
    const visible = () => !section.classList.contains('hidden');
    let devices = [];
    let online = false;
    let polling = false;
    let connectionError = '';
    let submitting = false;
    let pending = null;
    let pollTimer;
    let draftTimer;
    let draftWrite = Promise.resolve();
    let catalog = '';
    let autoChip = '';
    const completed = new Set();

    // 菜单可见性 = 学校开关（school.pathogen_online_enabled）；关闭时撤回入口并退回看板
    function setAvailable(enabled) {
        menu.classList.toggle('hidden', !enabled);
        if (enabled || !visible()) return;
        section.classList.add('hidden');
        const fallback = document.querySelector('.nav-btn[data-target="dashboard"]');
        if (fallback) fallback.click();
    }

    function formData() {
        return {
            ...Object.fromEntries(new FormData(form)),
            panel: active()?.station?.panel || '',
            projectIds: [...projects.querySelectorAll('input:checked')].map((input) => input.value),
        };
    }

    function renderProjects(device) {
        const station = device?.station;
        if (station?.state !== 'ready') {
            // Keep the last selections on a temporary disconnect.
            return;
        }
        const key = JSON.stringify([device.id, station.chipNumber, station.panel, station.selectable, station.projects]);
        if (key === catalog) return;
        catalog = key;
        const chip = field('chipNumber');
        if (!chip.value || chip.value === autoChip) chip.value = station.chipNumber;
        autoChip = station.chipNumber;
        projects.replaceChildren(...station.projects.map((project) => {
            const label = document.createElement('label');
            label.className = 'flex items-start gap-2 text-sm';
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.value = project.id;
            box.checked = true;
            box.disabled = !station.selectable;
            label.append(box, document.createTextNode(project.name));
            return label;
        }));
    }

    function renderRun(run, connectionFresh) {
        el('run').hidden = !run;
        if (!run) return;
        const { parameters, progress, receipt } = run;
        const isActive = ACTIVE.has(run.status);
        el('run-status').textContent = RUN[run.status] || run.status;
        el('run-context').textContent = [
            parameters.canteen,
            `样本 ${parameters.sampleId}（${parameters.sampleType}）`,
            `芯片 ${parameters.chipNumber}`,
            `${parameters.projects.length} 个项目`,
            parameters.inspector,
        ].join(' · ');
        const bar = el('progress');
        bar.hidden = !isActive && run.status !== 'completed';
        const percent = run.status === 'completed' ? 100 : progress?.percent;
        if (percent != null) bar.value = percent;
        else bar.removeAttribute('value');
        el('percent').textContent = bar.hidden || percent == null ? '' : `${Math.round(percent)}%`;
        const phase = connectionFresh ? progress?.phase : '';
        const estimateFresh = connectionFresh && progress?.at && Date.now() - Date.parse(progress.at) < 12_000;
        const elapsed = progress?.elapsedSeconds == null ? '' : `已运行 ${duration(progress.elapsedSeconds)}`;
        const remaining = run.status === 'running'
            ? `预计剩余 ${estimateFresh ? duration(progress?.remainingSeconds) : '等待读取最新进度'}` : '';
        el('timing').textContent = [phase, elapsed, remaining].filter(Boolean).join(' · ');
        el('result').textContent = receipt?.reportId
            ? `报告编号 ${receipt.reportId}${receipt.round ? ` · 第 ${receipt.round} 次检测` : ''}`
            : (progress?.message || '');
        if (receipt?.reportId && !completed.has(run.id)) {
            completed.add(run.id);
            onCompleted?.();
        }
    }

    function render() {
        const device = active();
        const station = device?.station;
        const run = device?.run;
        const operator = canWrite();
        const running = ACTIVE.has(run?.status);
        const ready = online && station?.state === 'ready';
        const fresh = online && !['offline', 'unregistered'].includes(station?.state);
        const connection = online
            ? (station ? (ready && running ? '检测设备已连接' : CONNECTION[station.state]) || '等待设备状态' : (devices.length ? '请选择检测设备' : '本校尚未配置联机设备'))
            : connectionError || '正在连接联机服务';
        el('connection').textContent = [connection, online && station?.message].filter(Boolean).join(' · ');
        el('last-seen').textContent = device?.lastSeenAt
            ? `工作站最近回报 ${new Date(device.lastSeenAt).toLocaleTimeString('zh-CN', { hour12: false })}` : '';
        el('panel').textContent = station?.panel
            ? `食源性 ${station.panel} 项 · 芯片实读 ${station.chipNumber}${station.selectable ? '' : ' · 固定项目'}`
            : '等待读取芯片型号';
        projects.hidden = !station?.panel;
        renderProjects(device);
        const retryPending = !!pending && pending.deviceId === device?.id;
        const chipMatches = ready && field('chipNumber').value.trim() === station.chipNumber;
        el('inputs').disabled = !operator || !device || running || submitting || retryPending;
        el('inputs').classList.toggle('hidden', running);
        // If the browser timed out, repeat the same command ID and frozen parameters.
        el('start').textContent = retryPending ? '确认或重试上次开始' : '开始检测';
        el('start').hidden = running && !retryPending;
        el('start').disabled = !operator || !device || submitting || !online ||
            (!retryPending && (!chipMatches || running || !projects.querySelector('input:checked')));
        el('stop').hidden = !operator || !STOPPABLE.has(run?.status);
        el('stop').disabled = !online || submitting;
        el('retry').disabled = submitting;
        el('retry').textContent = operator && station?.state === 'host_not_running' ? '调起上位机' : '刷新状态';
        deviceSelect.disabled = submitting || !!pending;
        renderRun(run, fresh);
    }

    async function refresh() {
        if (!visible() || polling || signal.aborted) return;
        polling = true;
        try {
            const data = await request('/devices');
            devices = Array.isArray(data.devices) ? data.devices : [];
            online = true;
            connectionError = '';
            updateOptions(deviceSelect, devices.map((device) => [device.id, device.name ? `${device.name}（${device.deviceNo}）` : device.deviceNo]), '选择设备');
            updateOptions(field('canteen'), (data.canteens || []).map((value) => [value, value]), '选择食堂／点位');
            updateOptions(field('sampleType'), (data.sampleTypes || []).map((value) => [value, value]), '选择样本类型');
            if (pending && devices.some((device) => device.id === pending.deviceId && device.run?.id === pending.body.id)) {
                pending = null;
                el('message').textContent = '';
            }
        } catch (error) {
            if (error.status === 401 || error.status === 403) setAvailable(false);
            online = false;
            connectionError = error.message;
        } finally {
            polling = false;
            if (visible() && !signal.aborted) render();
        }
    }

    function listen(target, event, handler, options) {
        target.addEventListener(event, handler, { signal, ...(options || {}) });
    }

    async function refreshAvailability() {
        if (signal.aborted) return;
        try {
            const { enabled } = await request('/availability');
            if (!signal.aborted) setAvailable(enabled === true);
        } catch {
            if (!signal.aborted) setAvailable(false);
        }
    }

    listen(window, 'focus', () => { void refreshAvailability(); });
    void refreshAvailability();
    // UIHelper.setupNavigation 的按钮监听负责切换 section 显隐；等它执行完再拉取数据并启动轮询
    listen(menu, 'click', () => {
        setTimeout(() => {
            if (!visible() || signal.aborted) return;
            field('inspector').value ||= authService.getUser()?.username || '';
            render();
            void refresh();
            if (!pollTimer) pollTimer = setInterval(refresh, 2500);
        }, 0);
    });
    listen(deviceSelect, 'change', () => {
        clearTimeout(draftTimer);
        el('message').textContent = '';
        render();
    });
    listen(form, 'input', () => {
        if (!visible()) return;
        render();
        const device = active();
        if (!canWrite() || !device || !online || ACTIVE.has(device.run?.status)) return;
        clearTimeout(draftTimer);
        const draft = formData();
        draftTimer = setTimeout(() => {
            draftWrite = draftWrite.then(async () => {
                if (!visible() || active()?.id !== device.id || submitting || ACTIVE.has(active()?.run?.status)) return;
                try {
                    await request(`${endpoint(device)}/draft`, 'PUT', draft);
                } catch (error) {
                    if (visible() && active()?.id === device.id) el('message').textContent = `参数同步失败：${error.message}`;
                }
            });
        }, 450);
    });
    listen(el('retry'), 'click', async () => {
        const device = active();
        try {
            if (canWrite() && online && device?.station?.state === 'host_not_running') {
                await request(`${endpoint(device)}/wake`, 'POST', {});
                el('message').textContent = '';
            }
            await refresh();
        } catch (error) {
            el('message').textContent = error.message;
        }
    });
    listen(form, 'submit', async (event) => {
        event.preventDefault();
        const device = active();
        if (!device || el('start').disabled) return;
        if (pending?.deviceId !== device.id) pending = { deviceId: device.id, body: { ...formData(), id: crypto.randomUUID() } };
        const job = pending;
        clearTimeout(draftTimer);
        submitting = true;
        el('message').textContent = '';
        render();
        try {
            const { run } = await request(`${endpoint(device)}/runs`, 'POST', job.body);
            device.run = run;
            pending = null;
        } catch (error) {
            if (error.status && error.status < 500 && error.status !== 429) pending = null;
            el('message').textContent = error.message;
        } finally {
            submitting = false;
            render();
            await refresh();
        }
    });
    listen(el('stop'), 'click', async () => {
        const device = active();
        const run = device?.run;
        if (!STOPPABLE.has(run?.status) || submitting) return;
        const confirmed = window.confirm('中止本次检测？已采集数据由现场工作站留档。');
        if (!confirmed || active()?.run?.id !== run.id || submitting) return;
        submitting = true;
        render();
        try {
            const updated = await request(`${endpoint(device)}/runs/${run.id}/stop`, 'POST', {});
            device.run = updated.run;
            el('message').textContent = '';
        } catch (error) {
            el('message').textContent = error.message;
        } finally {
            submitting = false;
            render();
            await refresh();
        }
    });
    signal.addEventListener('abort', () => {
        clearInterval(pollTimer);
        clearTimeout(draftTimer);
    }, { once: true });
}
