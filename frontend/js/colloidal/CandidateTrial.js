const states = new WeakMap();
const statusText = {
    measured: '已定位并读取检测窗',
    partial_measurement: '部分检测窗看不清 C/T 线',
    no_card: '未找到检测卡，请露出卡片后重拍',
    multiple_cards: '画面中有多个疑似卡体，请只保留一张卡后重拍',
    structure_mismatch: '检测窗数量与所选项目不一致，请核对单检或三联卡',
    direction_or_structure_unverified: '未能确认卡片方向或窗孔配对，请露出检测窗和加样口后重拍',
    key_regions_unverified: '检测窗或加样口定位不完整，请调整取景后重拍',
    decode_failed: '该照片无法解码，请重拍或换一张原图',
};
const visionText = { negative: '阴性', positive: '阳性', invalid: '无效' };
const retakeText = {
    clipped_background: '窗口过亮，请避开反光后重拍。',
    exposure_clipped: '膜面曝光异常，请避开反光和阴影，调整光线后重拍。',
    weak_continuous_band: '色带太弱，请靠近并对焦检测窗后重拍。',
    control_line_fit_conflict: 'C 线暂无法可靠判断，请对准检测窗重新拍摄。',
    recovered_control_t_unverified: '已确认 C 线，T 线仍不清楚，请靠近并对焦检测窗后重拍。',
    single_direction_readout_unverified: '已确认卡片方向，C/T 线仍不清楚，请对焦检测窗后重拍。',
    single_comparison_unstable: 'C/T 深浅接近，读数不稳定，请对焦检测窗后重拍。',
};
const line = value => value === true ? '可见' : value === false ? '未检出' : '不确定';
const signal = value => Number.isFinite(value) ? `（信号 ${value.toFixed(1)}）` : '';

export function isFieldTrialPage() {
    return Boolean(document.querySelector('meta[name="colloidal-field-trial"]'));
}

function element(tag, text = '', attrs = {}) {
    const node = document.createElement(tag);
    node.textContent = text;
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
}

function outline(svg, polygon, className) {
    if (!polygon) return;
    const shape = document.createElementNS(svg.namespaceURI, 'polygon');
    shape.setAttribute('points', polygon.map(point => point.join(',')).join(' '));
    shape.setAttribute('class', className);
    svg.append(shape);
}

function markBand(svg, segment, label, size) {
    if (!segment) return;
    const [start, end] = segment;
    const color = label === 'C' ? '#1667d4' : '#b90974';
    const line = document.createElementNS(svg.namespaceURI, 'line');
    for (const [key, value] of Object.entries({ x1: start[0], y1: start[1], x2: end[0], y2: end[1], stroke: color,
        'stroke-width': '2', 'vector-effect': 'non-scaling-stroke' })) line.setAttribute(key, value);
    svg.append(line);
    const text = document.createElementNS(svg.namespaceURI, 'text');
    const font = Math.max(...size) * 0.027;
    for (const [key, value] of Object.entries({ x: Math.min(start[0], end[0]), y: (start[1]+end[1])/2,
        fill: color, stroke: 'white', 'stroke-width': '1', 'paint-order': 'stroke', 'vector-effect': 'non-scaling-stroke',
        'font-size': font, 'font-weight': '700' })) text.setAttribute(key, value);
    text.textContent = label;
    svg.append(text);
}

export function createCandidateTrial({ module, api }) {
    const root = element('details', '', { class: 'colloidal-panel colloidal-trial', 'data-colloidal-candidate-trial': '' });
    root.hidden = true;
    const description = element('p', '用于试用无定位板识别。照片用于本次分析，图像初判不会填入检测结果。');
    const actions = element('div', '', { class: 'colloidal-inline' });
    const message = element('p', '', { role: 'status', class: 'colloidal-status' });
    const preview = element('div', '', { class: 'colloidal-trial-preview', hidden: '' });
    const image = element('img', '', { alt: '试用照片及卡片定位' });
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('preserveAspectRatio', 'none');
    const legend = element('p', '青框卡体，绿框检测窗，橙框加样口，蓝色 C、紫红色 T 为检出线的位置。', { class: 'colloidal-status', hidden: '' });
    const results = element('ul', '', { class: 'colloidal-trial-results' });
    preview.append(image, svg);
    root.append(element('summary', '无定位板识别试用'), description, actions, message, preview, legend, results);

    let enabled = false;
    let project;
    let disposed = false;
    let revision = 0;
    let previewUrl;
    let pending = false;
    const fieldCaptures = new Set();
    const buttons = [];
    const show = () => { root.hidden = !enabled || !project || disposed; };

    function clearPreview() {
        preview.hidden = true;
        legend.hidden = true;
        image.removeAttribute('src');
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        previewUrl = null;
        svg.replaceChildren();
        results.replaceChildren();
        message.textContent = '';
    }

    async function inspect(file) {
        if (!file || !enabled || !project || pending || disposed) return;
        clearPreview();
        if (!file.size || file.size > 15 * 1024 * 1024) {
            message.textContent = '请选择 15 MB 以内的原始照片。';
            return;
        }
        const activeRevision = ++revision;
        pending = true;
        buttons.forEach(button => { button.disabled = true; });
        previewUrl = URL.createObjectURL(file);
        image.src = previewUrl;
        preview.hidden = false;
        message.textContent = '正在读取检测卡…';
        try {
            const { result, field_capture_id: captureId } = await api(`/candidate-trial/${encodeURIComponent(project.id)}`, {
                method: 'POST', timeout: 120000, headers: { 'Content-Type': 'application/octet-stream' }, body: file,
            });
            if (captureId) fieldCaptures.add(captureId);
            if (activeRevision !== revision || disposed) return;
            message.textContent = result.guidance === 'separated_triplex_layouts'
                ? '疑似拍到了两张三联检测卡，请每次只拍一张。'
                : result.guidance === 'membrane_too_narrow_in_original'
                    ? '检测卡距离过远，请靠近并对焦检测窗后重拍。'
                    : statusText[result.status] || '该照片无法完成试用识别。';
            if (result.original_size) {
                svg.setAttribute('viewBox', `0 0 ${result.original_size.join(' ')}`);
                outline(svg, result.card, 'colloidal-trial-card');
                result.windows.forEach(polygon => outline(svg, polygon, 'colloidal-trial-window'));
                const matchedWells = Array.isArray(result.matched_well_indices)
                    ? result.matched_well_indices.map(index => result.wells[index]) : result.wells;
                matchedWells.forEach(polygon => outline(svg, polygon, 'colloidal-trial-well'));
                for (const channel of result.channels) {
                    markBand(svg, channel.line_segments?.c, 'C', result.original_size);
                    markBand(svg, channel.line_segments?.t, 'T', result.original_size);
                }
                legend.hidden = !svg.childElementCount;
            }
            if (captureId) message.append(' · 已归档 ', element('a', captureId.slice(0, 8), { href: '/field-review#' + captureId }));
            for (const c of result.channels) {
                const detail = element('li', `${c.name} · C 线${line(c.c_visible)}${signal(c.c)} · T 线${line(c.t_visible)}${signal(c.t)} · 图像初判 ${visionText[c.image_result] || '未知'}`);
                if (retakeText[c.quality_reason]) detail.append(element('div', retakeText[c.quality_reason], { class: 'colloidal-status' }));
                results.append(detail);
            }
        } catch (error) {
            if (error.fieldCaptureId) fieldCaptures.add(error.fieldCaptureId);
            if (activeRevision === revision && !disposed) {
                message.textContent = error.message || '试用识别暂时不可用。';
                if (error.fieldCaptureId) message.append(' · 原图已归档 ', element('a', error.fieldCaptureId.slice(0, 8), {
                    href: '/field-review#' + error.fieldCaptureId,
                }));
            }
        } finally {
            pending = false;
            buttons.forEach(button => { button.disabled = false; });
        }
    }

    for (const [label, camera] of [['上传试用照片', false], ['拍照试用', true]]) {
        const button = element('button', label, { type: 'button', class: 'colloidal-action' });
        const input = element('input', '', { type: 'file', accept: 'image/*', class: 'colloidal-file-input',
            tabindex: '-1', 'aria-label': label, ...(camera ? { capture: 'environment' } : {}) });
        button.addEventListener('click', () => input.click());
        input.addEventListener('change', () => {
            const file = input.files[0];
            input.value = '';
            inspect(file);
        });
        actions.append(button, input);
        buttons.push(button);
    }
    if (!states.has(module)) {
        states.set(module, api('/state').then(state => state.candidateTrial === true).catch(() => false));
    }
    const readiness = states.get(module).then(value => { enabled = value; show(); return value; });
    return {
        root,
        get fieldCaptures() { return [...fieldCaptures]; },
        get pending() { return pending; },
        async inspectFieldPhoto(file) {
            root.open = true;
            if (await readiness) return inspect(file);
            root.hidden = false;
            message.textContent = '试用识别入口暂不可用，照片尚未归档。';
        },
        setProject(next) {
            if (project?.id !== next?.id) {
                revision += 1;
                clearPreview();
            }
            project = next;
            show();
        },
        destroy() {
            disposed = true;
            clearPreview();
            root.remove();
        },
    };
}
