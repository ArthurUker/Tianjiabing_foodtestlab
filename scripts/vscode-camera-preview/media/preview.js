const vscode = acquireVsCodeApi();
const ui = Object.fromEntries(Array.from(document.querySelectorAll('[id]'), element => [element.id, element]));
const preview = ui.preview.getContext('2d', { alpha: false });
const sampleCanvas = document.createElement('canvas');
sampleCanvas.width = 128;
sampleCanvas.height = 72;
const sample = sampleCanvas.getContext('2d', { willReadFrequently: true });
const focusFraction = 0.4;
const preferences = vscode.getState() ?? {};
let state = 'idle';
let devices = [];
let bitmap;
let revision = 0;
let frames = 0;
let previousSample = 0;

function saveSettings() {
    vscode.setState({
        device: ui.device.value, mode: ui.mode.value, rate: ui.rate.value, rotation: ui.rotation.value,
        zoom: ui.zoom.value, mirror: ui.mirror.checked, guide: ui.guide.checked
    });
}

function draw() {
    const pixelRatio = Math.min(window.devicePixelRatio, 2);
    const width = Math.max(1, Math.round(ui.stage.clientWidth * pixelRatio));
    const height = Math.max(1, Math.round(ui.stage.clientHeight * pixelRatio));
    if (ui.preview.width !== width) ui.preview.width = width;
    if (ui.preview.height !== height) ui.preview.height = height;
    preview.fillStyle = '#13161a';
    preview.fillRect(0, 0, width, height);
    if (!bitmap) return;

    const rotation = Number(ui.rotation.value);
    const turned = rotation % 180 !== 0;
    const frameWidth = turned ? bitmap.height : bitmap.width;
    const frameHeight = turned ? bitmap.width : bitmap.height;
    const scale = Math.min(width / frameWidth, height / frameHeight) * Number(ui.zoom.value);
    preview.save();
    preview.translate(width / 2, height / 2);
    if (ui.mirror.checked) preview.scale(-1, 1);
    preview.rotate(rotation * Math.PI / 180);
    preview.scale(scale, scale);
    preview.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
    preview.restore();

    if (ui.guide.checked) {
        const guideWidth = frameWidth * scale * focusFraction;
        const guideHeight = frameHeight * scale * focusFraction;
        preview.lineWidth = pixelRatio;
        preview.strokeStyle = '#5fe8c8';
        preview.setLineDash([7 * pixelRatio, 4 * pixelRatio]);
        preview.strokeRect((width - guideWidth) / 2, (height - guideHeight) / 2, guideWidth, guideHeight);
        preview.setLineDash([]);
    }
}

function updateMetrics(now) {
    if (now - previousSample < 1000) return;
    if (previousSample) ui['render-rate'].value = (1000 * frames / (now - previousSample)).toFixed(1) + ' fps';
    previousSample = now;
    frames = 0;
    const width = bitmap.width * focusFraction;
    const height = bitmap.height * focusFraction;
    sample.drawImage(bitmap, (bitmap.width - width) / 2, (bitmap.height - height) / 2,
        width, height, 0, 0, sampleCanvas.width, sampleCanvas.height);
    const rgba = sample.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height).data;
    let light = 0;
    let dark = 0;
    let detail = 0;
    let previousLuma = 0;
    const pixels = rgba.length / 4;
    for (let i = 0; i < rgba.length; i += 4) {
        const luma = (54 * rgba[i] + 183 * rgba[i + 1] + 19 * rgba[i + 2]) / 256;
        if (luma >= 248) light++;
        if (luma <= 16) dark++;
        if ((i / 4) % sampleCanvas.width !== 0) detail += Math.abs(luma - previousLuma);
        previousLuma = luma;
    }
    ui.highlights.value = (100 * light / pixels).toFixed(1) + '%';
    ui.shadows.value = (100 * dark / pixels).toFixed(1) + '%';
    ui.detail.value = (detail / (pixels - sampleCanvas.height)).toFixed(2);
}

function setStatus(nextState, message) {
    state = nextState;
    ui.status.dataset.state = state;
    ui.status.textContent = state === 'live' ? message + ' · 实时预览' : message;
    const active = state === 'starting' || state === 'live';
    ui.capture.textContent = active ? '停止预览' : '开始预览';
    ui.capture.disabled = !ui.device.value;
    ui.device.disabled = state === 'starting' || !ui.device.options.length;
    ui['lens-label'].disabled = state === 'starting' || !ui.device.value;
    ui.mode.disabled = active;
    ui.rate.disabled = active;
    ui.refresh.disabled = active;
    if (state !== 'live') {
        revision++;
        bitmap?.close();
        bitmap = undefined;
        previousSample = 0;
        frames = 0;
        ui.empty.hidden = false;
        for (const id of ['dimensions', 'render-rate', 'highlights', 'shadows', 'detail']) ui[id].value = '—';
        draw();
    }
}

async function displayFrame(packet) {
    const currentRevision = revision;
    try {
        const bytes = Uint8Array.from(atob(packet.jpeg), character => character.charCodeAt(0));
        const next = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        if (currentRevision !== revision || state !== 'live') {
            next.close();
            return;
        }
        bitmap?.close();
        bitmap = next;
        frames++;
        ui.empty.hidden = true;
        ui.dimensions.value = `${bitmap.width} × ${bitmap.height}`;
        draw();
        updateMetrics(performance.now());
    } finally {
        vscode.postMessage({ type: 'frameDisplayed', run: packet.run });
    }
}

window.addEventListener('message', ({ data }) => {
    switch (data.type) {
        case 'devices': {
            const choice = ui.device.value || preferences.device;
            devices = data.devices;
            ui.device.replaceChildren(...devices.map(({ displayLabel, key }) => new Option(displayLabel, key)));
            if (devices.some(device => device.key === choice)) ui.device.value = choice;
            else {
                const preferred = devices.find(device => device.label === 'SHUNCCM');
                if (preferred) ui.device.value = preferred.key;
            }
            syncLens();
            const selected = devices.find(device => device.key === ui.device.value);
            if (state === 'live' && selected) ui.status.textContent = selected.displayLabel + ' · 实时预览';
            break;
        }
        case 'status':
            setStatus(data.state, data.message);
            break;
        case 'frame':
            displayFrame(data).catch(() => {});
            break;
    }
});

function syncLens() {
    const selected = devices.find(device => device.key === ui.device.value);
    ui['lens-label'].value = selected?.lensLabel ?? '';
    ui['lens-label'].disabled = state === 'starting' || !selected;
}

function startSelected() {
    vscode.postMessage({ type: 'start', key: ui.device.value, mode: ui.mode.value, rate: Number(ui.rate.value) });
}

ui.refresh.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
ui.capture.addEventListener('click', () => {
    if (state === 'starting' || state === 'live') vscode.postMessage({ type: 'stop' });
    else startSelected();
});
ui.device.addEventListener('change', () => {
    if (state === 'live') startSelected();
    syncLens();
});
ui['lens-label'].addEventListener('change', () => {
    vscode.postMessage({ type: 'labelLens', key: ui.device.value, label: ui['lens-label'].value });
});
ui.reset.addEventListener('click', () => {
    ui.rotation.value = '0';
    ui.zoom.value = '1';
    ui.mirror.checked = false;
    ui.guide.checked = true;
    applyView();
});

function applyView() {
    ui['zoom-value'].value = Number(ui.zoom.value).toFixed(1) + '×';
    saveSettings();
    draw();
}
for (const id of ['device', 'rotation', 'zoom', 'mirror', 'guide', 'mode', 'rate']) {
    const input = ui[id];
    if (id !== 'device' && preferences[id] !== undefined) {
        if (input.type === 'checkbox') input.checked = preferences[id];
        else input.value = preferences[id];
    }
    input.addEventListener('input', applyView);
}
ui['zoom-value'].value = Number(ui.zoom.value).toFixed(1) + '×';
new ResizeObserver(draw).observe(ui.stage);
vscode.postMessage({ type: 'refresh' });
