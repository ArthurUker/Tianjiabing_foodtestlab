import { authService } from '../services/AuthService.js';
import { permissionService } from '../services/PermissionService.js';
import { escapeHtml } from '../utils/schoolCustomization/shared.js';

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
const PROCESS_STATE = {
    queued: '待开始',
    starting: '启动中',
    running: '检测中',
    cancel_requested: '中止中',
    reset_pending: '复位中',
    awaiting_result: '结果回传中',
};
const ACTIVE = new Set(['queued', 'starting', 'running', 'cancel_requested', 'reset_pending', 'awaiting_result']);
const STOPPABLE = new Set(['queued', 'starting', 'running']);
const TARGET = 'pathogen-online-test';
const RECORDS_API = '/api/test-records?test_type=pathogen&limit=50';
const INTERNAL_CONTROL_RE = /内标|内参|内控|internal\s*control|(^|[^a-z])ic([^a-z]|$)/i;
const RISK_STYLE = {
    '高风险': 'bg-red-50 border-red-300 text-red-700',
    '中风险': 'bg-orange-50 border-orange-200 text-orange-800',
    '低风险': 'bg-amber-50 border-amber-200 text-amber-800',
    '极低风险': 'bg-green-50 border-green-200 text-green-700',
    '无风险': 'bg-blue-50 border-blue-200 text-blue-700',
};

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

function formatClock(seconds) {
    if (seconds == null || !Number.isFinite(Number(seconds))) return '—';
    const total = Math.max(0, Math.round(Number(seconds)));
    const minutes = Math.floor(total / 60);
    const rest = total % 60;
    return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

/** 芯片点位卡片（运行前/运行中：靶标清单；完成后：点位的阳性/阴性与 Ct） */
function normalizeProjects(list) {
    return (Array.isArray(list) ? list : []).map((item, index) => {
        if (item && typeof item === 'object') {
            return { key: String(item.id || item.key || index + 1), name: String(item.name || item.id || '未命名靶标') };
        }
        return { key: String(item || index + 1), name: String(item || '未命名靶标') };
    });
}

function processTilesHtml(projects, run) {
    const stateText = PROCESS_STATE[run?.status] || '检测中';
    return projects.map((project, index) => `
        <div class="rounded border border-blue-200 bg-blue-50 p-3">
            <div class="flex items-center justify-between text-xs text-gray-500">
                <span>点位 ${index + 1}</span>
                <span class="font-mono">${escapeHtml(project.key)}</span>
            </div>
            <div class="text-sm font-medium text-gray-800 mt-1" style="word-break:break-word">${escapeHtml(project.name)}</div>
            <div class="text-xs text-blue-700 mt-2 flex items-center gap-1">
                <i class="fas fa-circle-notch fa-spin text-xs" aria-hidden="true"></i>${escapeHtml(stateText)}
            </div>
        </div>`).join('');
}

function idleTilesHtml(projects) {
    return projects.map((project, index) => `
        <div class="rounded border border-gray-200 bg-gray-50 p-3">
            <div class="flex items-center justify-between text-xs text-gray-500">
                <span>点位 ${index + 1}</span>
                <span class="font-mono">-</span>
            </div>
            <div class="text-sm font-medium text-gray-800 mt-1" style="word-break:break-word">${escapeHtml(project.name)}</div>
            <div class="text-xs text-gray-500 mt-2">待检测</div>
        </div>`).join('');
}

/** 从结果 rawDetection 归一点位：{ channel, name, positive, ct, internal } */
function pointsFromRaw(raw) {
    const parms = raw?.parms && typeof raw.parms === 'object' ? raw.parms : {};
    const resultList = raw?.resultList || {};
    const ctList = raw?.ctList || {};
    return Object.keys(parms)
        .filter((key) => parms[key] && parms[key] !== '-' && parms[key] !== '—')
        .map((key) => ({
            channel: key,
            name: String(parms[key]),
            positive: resultList[key] === true,
            ct: ctList[key],
            internal: INTERNAL_CONTROL_RE.test(String(parms[key])),
        }));
}

/** 复测轮次（同档案新芯片）仅有判读项 allTestItems，无原始荧光曲线 */
function pointsFromRound(round) {
    return (Array.isArray(round?.allTestItems) ? round.allTestItems : [])
        .filter((item) => item && item.pathogen && item.pathogen !== '-' && item.pathogen !== '—')
        .map((item) => ({
            channel: item.channel || '',
            name: String(item.pathogen),
            positive: /阳性/.test(String(item.result || '')),
            ct: item.ct ?? '-',
            internal: item.isInternalControl === true || INTERNAL_CONTROL_RE.test(String(item.pathogen)),
        }));
}

/** 当前任务回执对应的结果视图：初检读记录 rawDetection；第 N 次复测读 recheckReports 对应轮次 */
function resolveResultView(detail, run) {
    const roundNo = Number(run?.receipt?.round) || 1;
    if (roundNo > 1) {
        const rounds = Array.isArray(detail?.recheckReports) ? detail.recheckReports : [];
        const round = rounds.find((item) => item && Number(item.roundNo) === roundNo);
        if (round) {
            return {
                roundNo,
                raw: round.rawDetection || null,
                points: pointsFromRound(round),
                riskLevel: round.riskLevel || '',
                positiveItems: round.positiveItems || '无',
                internalControlStatus: detail.internalControlStatus || '',
                reportFile: round.reportFile || detail.reportFile || '',
                roundLabel: round.roundLabel || `第 ${roundNo} 次检测（复测）`,
            };
        }
    }
    const raw = detail?.rawDetection || detail?.raw_detection || null;
    return {
        roundNo,
        raw,
        points: pointsFromRaw(raw),
        riskLevel: detail?.riskLevel || '',
        positiveItems: detail?.positiveItems || '无',
        internalControlStatus: detail?.internalControlStatus || '',
        reportFile: detail?.reportFile || '',
        roundLabel: '',
    };
}

function resultTilesHtml(points) {
    if (!Array.isArray(points) || !points.length) return '';
    return points.map((point, index) => {
        const { channel, name, positive, internal } = point;
        const ctRaw = point.ct;
        const ct = ctRaw === undefined || ctRaw === null || ctRaw === '' || ctRaw === '-' ? '—' : String(ctRaw);
        const tone = internal
            ? { box: 'border-purple-200 bg-purple-50', state: 'text-purple-700', ct: 'text-purple-700' }
            : positive
                ? { box: 'border-red-300 bg-red-50', state: 'text-red-700', ct: 'text-red-700' }
                : { box: 'border-gray-200 bg-white', state: 'text-gray-500', ct: 'text-gray-600' };
        const stateText = internal ? `内参 · ${positive ? '阳性' : '阴性'}` : (positive ? '阳性' : '阴性');
        return `
        <div class="rounded border ${tone.box} p-3">
            <div class="flex items-center justify-between text-xs text-gray-500">
                <span>点位 ${index + 1}</span>
                <span class="font-mono">${escapeHtml(channel)}</span>
            </div>
            <div class="text-sm font-medium text-gray-800 mt-1" style="word-break:break-word">${escapeHtml(name)}</div>
            <div class="mt-2 flex items-center justify-between text-xs">
                <span class="${tone.state} font-medium">${stateText}</span>
                <span class="${tone.ct} font-mono">Ct ${escapeHtml(ct)}</span>
            </div>
        </div>`;
    }).join('');
}

/** 单点位荧光曲线 SVG（Ct 用设备上报值画竖线标注） */
function curveCardHtml(raw, key, index) {
    const odl = raw?.optimizationDataLists?.[key];
    if (!Array.isArray(odl) || odl.length < 2) return '';
    const values = odl.map((value) => Number(value)).filter((value) => Number.isFinite(value));
    if (values.length < 2) return '';
    const name = raw?.parms?.[key] ? String(raw.parms[key]) : '未使用通道';
    const positive = raw?.resultList?.[key] === true;
    const internal = INTERNAL_CONTROL_RE.test(name);
    const ctRaw = raw?.ctList?.[key];
    const ctValue = ctRaw === undefined || ctRaw === null || ctRaw === '-' ? NaN : Number.parseFloat(ctRaw);
    const hasCt = Number.isFinite(ctValue) && ctValue > 0;
    const tone = internal
        ? { card: 'border-purple-200 bg-purple-50', text: 'text-purple-700', stroke: '#7c3aed' }
        : positive
            ? { card: 'border-red-200 bg-red-50', text: 'text-red-700', stroke: '#dc2626' }
            : { card: 'border-gray-200 bg-white', text: 'text-gray-600', stroke: '#2563eb' };

    const W = 240;
    const H = 110;
    const PL = 26;
    const PR = 8;
    const PT = 8;
    const PB = 16;
    const plotW = W - PL - PR;
    const plotH = H - PT - PB;
    let minV = Math.min(...values);
    let maxV = Math.max(...values);
    if (minV === maxV) { minV -= 0.5; maxV += 0.5; }
    const x = (i) => PL + (i / (values.length - 1)) * plotW;
    const y = (v) => PT + plotH - ((v - minV) / (maxV - minV)) * plotH;
    const points = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');

    let ctLine = '';
    if (hasCt) {
        const clamped = Math.min(values.length, Math.max(1, ctValue));
        const cx = x(clamped - 1);
        ctLine = `
                <line x1="${cx.toFixed(1)}" y1="${PT}" x2="${cx.toFixed(1)}" y2="${(PT + plotH).toFixed(1)}" stroke="#7c3aed" stroke-width="1" stroke-dasharray="3 2"></line>
                <text x="${(cx + 2).toFixed(1)}" y="${(PT + 8).toFixed(1)}" font-size="8" fill="#7c3aed">Ct ${escapeHtml(String(ctRaw))}</text>`;
    }
    const stateText = internal ? `内参 · ${positive ? '阳性' : '阴性'}` : (positive ? '阳性' : '阴性');
    const ctText = ctRaw !== undefined && ctRaw !== null && ctRaw !== '' && ctRaw !== '-' ? String(ctRaw) : '—';
    return `
        <div class="rounded border ${tone.card} p-2">
            <div class="flex items-center justify-between gap-1 text-xs mb-1">
                <span class="font-medium truncate ${tone.text}">点位 ${index + 1} · ${escapeHtml(name)}</span>
                <span class="font-mono text-gray-500">${escapeHtml(key)}</span>
            </div>
            <svg viewBox="0 0 ${W} ${H}" class="w-full" style="height:110px" role="img" aria-label="${escapeHtml(name)} 荧光扩增曲线">
                <rect x="${PL}" y="${PT}" width="${plotW}" height="${plotH}" fill="none" stroke="#e5e7eb" stroke-width="1"></rect>
                <line x1="${PL}" y1="${(PT + plotH / 2).toFixed(1)}" x2="${(PL + plotW).toFixed(1)}" y2="${(PT + plotH / 2).toFixed(1)}" stroke="#f1f5f9" stroke-width="1"></line>
                <polyline fill="none" stroke="${tone.stroke}" stroke-width="${positive ? 1.8 : 1.3}" stroke-linejoin="round" stroke-linecap="round" points="${points}"></polyline>${ctLine}
                <text x="${PL}" y="${H - 4}" font-size="7" fill="#9ca3af">循环 1</text>
                <text x="${(PL + plotW - 14).toFixed(1)}" y="${H - 4}" font-size="7" fill="#9ca3af">${values.length}</text>
                <text x="2" y="${(PT + 7).toFixed(1)}" font-size="7" fill="#9ca3af">RFU</text>
            </svg>
            <div class="text-xs mt-1 flex items-center justify-between">
                <span class="${tone.text} font-medium">${stateText}</span>
                <span class="font-mono ${tone.text}">Ct ${escapeHtml(ctText)}</span>
            </div>
        </div>`;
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
    let waking = false;
    let wakeTimer = null;
    let pending = null;
    let pollTimer;
    let liveTimer;
    let draftTimer;
    let draftWrite = Promise.resolve();
    let catalog = '';
    let autoChip = '';
    const completed = new Set();
    // 联机结果（同一条 TestRecord）图形化所需：点位靶标 / Ct / 荧光曲线
    let resultDetail = null;
    let resultDetailFor = '';
    let resultAttemptedFor = '';
    let resultLoading = false;
    let resultError = '';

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

    function liveTiming(run) {
        const progress = run?.progress || null;
        let elapsed = progress?.elapsedSeconds ?? null;
        let remaining = progress?.remainingSeconds ?? null;
        if (run?.status === 'running' && progress?.at) {
            const drift = Math.max(0, Math.floor((Date.now() - Date.parse(progress.at)) / 1000));
            if (elapsed != null) elapsed += drift;
            if (remaining != null) remaining = Math.max(0, remaining - drift);
        }
        return { phase: progress?.phase || '', elapsed, remaining };
    }

    function renderTiming(run) {
        const t = liveTiming(run);
        el('phase').textContent = t.phase || (run?.status === 'running' ? '检测中' : '—');
        el('elapsed').textContent = t.elapsed == null ? '—' : formatClock(t.elapsed);
        if (t.remaining != null) el('remaining').textContent = formatClock(t.remaining);
        else el('remaining').textContent = run?.status === 'running' ? '等待计算' : '—';
    }

    function renderRun(run) {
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
        renderTiming(run);
        el('result').textContent = receipt?.reportId
            ? `报告编号 ${receipt.reportId}${receipt.round ? ` · 第 ${receipt.round} 次检测` : ''}`
            : (progress?.message || '');
        if (receipt?.reportId && !completed.has(run.id)) {
            completed.add(run.id);
            onCompleted?.();
        }
    }

    /** 读取联机结果对应的检测记录（同一条 TestRecord），取 rawDetection / 复测轮次 点位/Ct/荧光曲线 */
    async function ensureResultDetail(cacheKey) {
        if (!cacheKey || resultDetailFor === cacheKey || resultLoading || resultAttemptedFor === cacheKey) return;
        const reportId = String(cacheKey).split('#')[0];
        resultAttemptedFor = cacheKey;
        resultLoading = true;
        resultError = '';
        try {
            const token = authService.getToken();
            if (!token) throw new Error('登录已过期，请重新登录');
            const resp = await fetch(RECORDS_API, {
                headers: { Authorization: `Bearer ${token}` },
                cache: 'no-store',
                signal: AbortSignal.timeout(8000),
            });
            const json = await resp.json().catch(() => null);
            if (!resp.ok) throw new Error(json?.error || `读取检测结果失败（HTTP ${resp.status}）`);
            const rows = Array.isArray(json?.data) ? json.data : (Array.isArray(json) ? json : []);
            const record = rows.find((row) => row && row.record_code === reportId);
            if (!record) throw new Error('结果记录未找到（可能已被删除）');
            resultDetail = record;
            resultDetailFor = cacheKey;
        } catch (error) {
            resultError = error.message || '读取检测结果失败';
        } finally {
            resultLoading = false;
            if (visible() && !signal.aborted) render();
        }
    }

    function renderResultSummary(view) {
        const summary = el('resultSummary');
        if (!view) {
            summary.hidden = true;
            summary.innerHTML = '';
            return;
        }
        const risk = view.riskLevel || '';
        const riskCls = RISK_STYLE[risk] || 'bg-gray-100 border-gray-200 text-gray-600';
        const positive = view.positiveItems || '无';
        const hasPositive = positive && positive !== '无';
        const internal = view.internalControlStatus || '';
        const positiveCls = hasPositive
            ? 'bg-red-50 border-red-200 text-red-700'
            : 'bg-green-50 border-green-200 text-green-700';
        summary.hidden = false;
        summary.innerHTML = `
            ${view.roundNo > 1 ? `<span class="px-2 py-1 rounded border border-indigo-200 bg-indigo-50 text-indigo-700">${escapeHtml(view.roundLabel || `第 ${view.roundNo} 次检测（复测）`)}</span>` : ''}
            <span class="px-2 py-1 rounded border ${riskCls}">风险分级：${escapeHtml(risk || '—')}</span>
            <span class="px-2 py-1 rounded border ${positiveCls}">阳性项：${escapeHtml(positive)}</span>
            ${internal ? `<span class="px-2 py-1 rounded border border-purple-200 bg-purple-50 text-purple-700">${escapeHtml(internal)}</span>` : ''}
            ${view.reportFile ? `<span class="px-2 py-1 rounded border border-gray-200 bg-gray-100 text-gray-600">报文：${escapeHtml(String(view.reportFile))}</span>` : ''}
            ${view.roundNo > 1 && !view.raw ? '<span class="px-2 py-1 rounded border border-gray-200 bg-gray-100 text-gray-600">复测轮次仅保存判读 Ct，无原始荧光曲线</span>' : ''}`;
    }

    function renderCurves(view) {
        const curves = el('curves');
        const grid = el('curveGrid');
        const raw = view?.raw;
        if (!view || !raw || !raw.optimizationDataLists) {
            curves.hidden = true;
            grid.innerHTML = '';
            return;
        }
        const keys = Object.keys(raw.optimizationDataLists).filter((key) => Array.isArray(raw.optimizationDataLists[key]));
        const ordered = Object.keys(raw.parms || {});
        const list = (ordered.length ? ordered : keys).filter((key) => keys.includes(key));
        const html = list.map((key, index) => curveCardHtml(raw, key, index)).filter(Boolean).join('');
        if (!html) {
            curves.hidden = true;
            grid.innerHTML = '';
            return;
        }
        curves.hidden = false;
        grid.innerHTML = html;
    }

    function renderGraph() {
        const device = active();
        const station = device?.station;
        const run = device?.run || null;
        const chipmap = el('chipmap');
        const hint = el('graph-hint');
        const fresh = online && station && !['offline', 'unregistered'].includes(station.state);

        if (run && run.status === 'completed' && run.receipt?.reportId) {
            const reportId = run.receipt.reportId;
            const roundNo = Number(run.receipt.round) || 1;
            const cacheKey = `${reportId}#${roundNo}`;
            ensureResultDetail(cacheKey);
            if (resultDetailFor === cacheKey && resultDetail) {
                const view = resolveResultView(resultDetail, run);
                const tiles = resultTilesHtml(view.points);
                chipmap.innerHTML = tiles || '<div class="text-sm text-gray-500 py-4 text-center" style="grid-column:1 / -1">该结果未包含芯片点位数据</div>';
                hint.textContent = `检测完成${view.roundLabel ? ` · ${view.roundLabel}` : ''} · 报告 ${reportId}`;
                renderResultSummary(view);
                renderCurves(view);
                return;
            }
            renderResultSummary(null);
            renderCurves(null);
            if (resultError) {
                chipmap.innerHTML = `<div class="text-sm text-red-700 py-4 text-center" style="grid-column:1 / -1">结果读取失败：${escapeHtml(resultError)}（点击「刷新状态」重试）</div>`;
                hint.textContent = '检测完成，但结果图形加载失败';
            } else {
                chipmap.innerHTML = '<div class="text-sm text-gray-500 py-4 text-center" style="grid-column:1 / -1">检测完成，正在读取结果点位与曲线…</div>';
                hint.textContent = '检测完成 · 正在加载图形化结果…';
            }
            return;
        }

        renderResultSummary(null);
        renderCurves(null);

        if (run && ACTIVE.has(run.status)) {
            const list = normalizeProjects(run.parameters?.projects?.length ? run.parameters.projects : station?.projects);
            chipmap.innerHTML = list.length
                ? processTilesHtml(list, run)
                : '<div class="text-sm text-gray-500 py-4 text-center" style="grid-column:1 / -1">等待工作站上报检测点位…</div>';
            hint.textContent = `运行状态：${RUN[run.status] || run.status}${run.progress?.phase ? ` · ${run.progress.phase}` : ''}`;
            return;
        }

        if (fresh && station?.state === 'ready' && Array.isArray(station.projects) && station.projects.length) {
            chipmap.innerHTML = idleTilesHtml(normalizeProjects(station.projects));
            hint.textContent = `设备就绪 · 芯片 ${station.chipNumber} · 食源性 ${station.panel} 项`;
            return;
        }

        chipmap.innerHTML = `<div class="text-sm text-gray-500 py-4 text-center" style="grid-column:1 / -1">${escapeHtml(
            device
                ? (station ? (CONNECTION[station.state] || '等待检测设备就绪') : (devices.length ? '请选择检测设备' : '本校尚未配置联机设备'))
                : '等待检测设备就绪…',
        )}</div>`;
        hint.textContent = device?.run ? (RUN[device.run.status] || device.run.status) : '等待检测设备就绪';
    }

    function render() {
        const device = active();
        const station = device?.station;
        const run = device?.run;
        const operator = canWrite();
        const running = ACTIVE.has(run?.status);
        const ready = online && station?.state === 'ready';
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
        // 工作站离线 / 上位机未运行时，允许先唤醒（Agent 下发 WAKE_SOFTWARE，等设备心跳就绪后再入队）
        const wakeable = ['offline', 'unregistered', 'host_not_running'].includes(station?.state);
        const requiredFilled = ['canteen', 'sampleId', 'sampleInfo', 'sampleType', 'inspector', 'chipNumber']
            .every((name) => String(field(name)?.value || '').trim() !== '');
        const hasProjects = !!projects.querySelector('input:checked');
        const canStartNow = ready && chipMatches && hasProjects && !running;
        const canWakeStart = operator && online && wakeable && requiredFilled && !running;
        el('inputs').disabled = !operator || !device || running || submitting || retryPending;
        el('inputs').classList.toggle('hidden', running);
        // If the browser timed out, repeat the same command ID and frozen parameters.
        el('start').textContent = retryPending ? '确认或重试上次开始' : '开始检测';
        el('start').hidden = running && !retryPending;
        el('start').disabled = !operator || !device || submitting || !online ||
            (!retryPending && !canStartNow && !canWakeStart);
        el('stop').hidden = !operator || !STOPPABLE.has(run?.status);
        el('stop').disabled = !online || submitting;
        el('retry').disabled = submitting;
        el('retry').textContent = operator && station?.state === 'host_not_running' ? '调起上位机' : '刷新状态';
        deviceSelect.disabled = submitting || !!pending;
        renderRun(run);
        renderGraph();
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
            if (!liveTimer) {
                liveTimer = setInterval(() => {
                    if (!visible() || signal.aborted) return;
                    const run = active()?.run;
                    if (run && ACTIVE.has(run.status)) renderTiming(run);
                }, 1000);
            }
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
        if (resultError) {
            // 结果图形读取失败时允许手动重试一次
            resultAttemptedFor = '';
            resultError = '';
        }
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
    function setMessage(text, tone = 'error') {
        const node = el('message');
        node.textContent = text || '';
        node.classList.toggle('text-red-700', tone === 'error');
        node.classList.toggle('text-blue-700', tone === 'info');
    }

    function stopWakeTimer() {
        if (wakeTimer) {
            clearTimeout(wakeTimer);
            wakeTimer = null;
        }
    }

    /**
     * 看板开始流程（V0.2 评审确认）：
     *   工作站离线 / 上位机未运行时，先经 Agent 下发 WAKE_SOFTWARE，
     *   等设备确实唤醒并上报心跳就绪（接口一 heartbeat ready + 软件 running）后自动创建入队任务；
     *   超时或启动失败则提示原因并上报事件，不创建无效任务。
     */
    function waitUntilWakeReady(device, commandId) {
        return new Promise((resolve, reject) => {
            const startedAt = Date.now();
            const maxWaitMs = 90_000;
            const tick = async () => {
                if (signal.aborted) return reject(new Error('已取消'));
                if (Date.now() - startedAt > maxWaitMs) return reject(new Error('检测软件未能启动：等待超时，请检查现场设备'));
                try {
                    const data = await request(`${endpoint(device)}/wake-status?command_id=${encodeURIComponent(commandId)}`, 'GET');
                    if (data.ready) {
                        setMessage('', 'info');
                        return resolve(data);
                    }
                    if (data.state === 'failed' || data.state === 'timeout') {
                        return reject(new Error(data.message || '检测软件未能启动，请检查现场设备'));
                    }
                    setMessage(`${data.message || '正在唤醒检测软件，等待设备就绪后自动开始'}${data.remaining_seconds != null ? `（剩余 ${data.remaining_seconds} 秒）` : ''}`, 'info');
                    wakeTimer = setTimeout(tick, 2000);
                } catch (error) {
                    reject(error);
                }
            };
            tick();
        });
    }

    listen(form, 'submit', async (event) => {
        event.preventDefault();
        const device = active();
        if (!device || el('start').disabled) return;
        if (pending?.deviceId !== device.id) pending = { deviceId: device.id, body: { ...formData(), id: crypto.randomUUID() } };
        const job = pending;
        clearTimeout(draftTimer);
        submitting = true;
        el('message').classList.remove('text-blue-700');
        el('message').classList.add('text-red-700');
        el('message').textContent = '';
        render();
        try {
            const stationState = device.station?.state;
            if (canWrite() && ['offline', 'unregistered', 'host_not_running'].includes(stationState)) {
                const wake = await request(`${endpoint(device)}/wake-agent`, 'POST', {});
                if (!wake.ready) {
                    waking = true;
                    pending = job;
                    setMessage(wake.message || '正在唤醒检测软件，等待设备就绪后自动开始', 'info');
                    render();
                    await waitUntilWakeReady(device, wake.command_id);
                    waking = false;
                    // 设备就绪后刷新设备台账（芯片/检测项目），按同一 run id 重新取当前表单参数入队
                    await refresh();
                    job.body = { ...job.body, ...formData(), id: job.body.id };
                }
            }
            const { run } = await request(`${endpoint(device)}/runs`, 'POST', job.body);
            device.run = run;
            pending = null;
            resultDetail = null;
            resultDetailFor = '';
            resultAttemptedFor = '';
            resultError = '';
        } catch (error) {
            if (error.status && error.status < 500 && error.status !== 429) pending = null;
            setMessage(error.message);
        } finally {
            waking = false;
            stopWakeTimer();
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
        clearInterval(liveTimer);
        clearTimeout(draftTimer);
        clearTimeout(wakeTimer);
    }, { once: true });
}
