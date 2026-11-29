import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ColloidalRecognizer } from './colloidalRecognizer.js';
import { fail, photoType } from './colloidalReader.js';

const worker = fileURLToPath(new URL('../../scripts/colloidal_ai/candidate_trial_worker.py', import.meta.url));
const trialStatuses = new Set(['no_card', 'multiple_cards', 'structure_mismatch', 'direction_or_structure_unverified',
    'key_regions_unverified', 'partial_measurement', 'measured', 'decode_failed']);
const visibility = value => typeof value === 'boolean' ? value : null;
const signal = value => Number.isFinite(value) && value >= 0 ? value : null;
const qualityReasons = new Set(['clipped_background', 'weak_continuous_band', 'control_line_fit_conflict',
    'recovered_control_t_unverified', 'single_direction_readout_unverified', 'single_comparison_unstable']);
const clippedExposureErrors = new Set([
    'ReaderFailure: 膜面大面积曝光截断，无法确认 C/T 显色，请调整曝光后重新拍摄。',
    'ReaderFailure: 预期色带区域已截黑，显色深浅信息丢失，请重新拍摄。',
]);

function qualityReason(channel) {
    const measurement = channel.measurement;
    if (channel.status === 'quality_unverified' && qualityReasons.has(measurement?.decision_reason)) {
        return measurement.decision_reason;
    }
    // The frozen worker has no structured reason for exposure failures.
    if (channel.status === 'measurement_failed' && clippedExposureErrors.has(measurement?.error)) {
        return 'exposure_clipped';
    }
    return null;
}

function bandSegment(position, sampling, size) {
    const matrix = sampling?.full_to_source;
    const w = sampling?.sampled_width;
    const h = sampling?.sampled_height;
    const trim = sampling?.trim_x;
    if (!Number.isFinite(position) || position < 0 || position > 1 ||
        !Number.isInteger(w) || !Number.isInteger(h) || !Number.isInteger(trim) ||
        h < 2 || trim < 0 || w - 1 <= 2 * trim || !Array.isArray(matrix) || matrix.length !== 3 ||
        matrix.some(row => !Array.isArray(row) || row.length !== 3 || !row.every(Number.isFinite))) return null;
    const y = position * (h - 1);
    const segment = [trim, w - 1 - trim].map(x => {
        const projected = matrix.map(([a, b, c]) => a * x + b * y + c);
        return projected.slice(0, 2).map(coordinate => coordinate / projected[2]);
    });
    return segment.every(point => point.every((value, axis) => Number.isFinite(value) && value >= 0 && value < size[axis]))
        ? segment : null;
}

function compactTrial(receipt, project) {
    if (receipt?.production_approved !== false || receipt.final_result !== null ||
        receipt.selected_project_id !== project.id || !trialStatuses.has(receipt.status) ||
        !Array.isArray(receipt.channels) ||
        receipt.channels.length !== (['measured', 'partial_measurement'].includes(receipt.status) ? project.channels.length : 0) ||
        receipt.channels.some((c, i) => c?.id !== project.channels[i].id || c.final_result !== null))
        throw fail(502, 'TRIAL_RECEIPT', '候选模型返回的试用结果无效');
    const size = receipt.original_size;
    const validSize = Array.isArray(size) && size.length === 2 && size.every(v => Number.isSafeInteger(v) && v > 0);
    const polygon = value => validSize && Array.isArray(value) && value.length === 4 && value.every(p =>
        Array.isArray(p) && p.length === 2 && p.every((v, axis) => Number.isFinite(v) && v >= 0 && v < size[axis])) ? value : null;
    const windows = Array.isArray(receipt.geometry?.windows)
        ? receipt.geometry.windows.slice(0, 12).map(polygon).filter(Boolean) : [];
    const wellEntries = Array.isArray(receipt.geometry?.wells)
        ? receipt.geometry.wells.slice(0, 12).map((value, index) => ({ points: polygon(value), index }))
            .filter(entry => entry.points) : [];
    const direction = receipt.geometry?.direction;
    const sourceIndices = direction?.well_indices;
    const hasVerifiedPairing = ['measured', 'partial_measurement'].includes(receipt.status)
        && direction?.status === 'verified_from_well_geometry'
        && windows.length === project.channels.length
        && Array.isArray(sourceIndices) && sourceIndices.length === windows.length
        && new Set(sourceIndices).size === sourceIndices.length;
    const matchedWellIndices = hasVerifiedPairing
        ? sourceIndices.map(index => wellEntries.findIndex(entry => entry.index === index)) : [];
    const guidance = (receipt.status === 'direction_or_structure_unverified' && receipt.guidance === 'separated_triplex_layouts')
        || (receipt.status === 'key_regions_unverified' && receipt.guidance === 'membrane_too_narrow_in_original')
        ? receipt.guidance : null;
    return { status: receipt.status, production_approved: false, final_result: null, original_size: validSize ? size : null,
        guidance, card: polygon(receipt.geometry?.card), windows, wells: wellEntries.map(entry => entry.points),
        matched_well_indices: matchedWellIndices.includes(-1) ? [] : matchedWellIndices,
        channels: receipt.channels.map((item, i) => {
            const reason = qualityReason(item);
            const fitConflict = reason === 'control_line_fit_conflict';
            return {
                id: project.channels[i].id, name: project.channels[i].name, final_result: null,
                c: fitConflict ? null : signal(item.measurement?.c), t: fitConflict ? null : signal(item.measurement?.t),
                c_visible: visibility(item.measurement?.c_present), t_visible: visibility(item.t_visible),
                line_segments: {
                    c: validSize && item.measurement?.c_present === true
                        ? bandSegment(item.measurement.positions_quad?.[0], item.source_sampling, size) : null,
                    t: validSize && item.t_visible === true
                        ? bandSegment(item.learned_peak_positions_quad?.[1], item.source_sampling, size) : null,
                },
                quality_reason: reason,
                image_result: ['negative', 'positive', 'invalid'].includes(item.image_result) ? item.image_result : null,
            };
        }),
    };
}

export function createColloidalCandidateTrial(env = process.env, tempRoot = os.tmpdir()) {
    const bundle = env.COLLOIDAL_D1_TRIAL_BUNDLE;
    const python = env.COLLOIDAL_D1_TRIAL_PYTHON;
    if (env.NODE_ENV === 'production' || !bundle || !python || !path.isAbsolute(bundle) || !path.isAbsolute(python)) return null;
    const queue = new ColloidalRecognizer({ maxQueue: 3, timeoutMs: 30000, launch: () => ({
        python, args: ['-I', '-B', worker, bundle], env: { PATH: env.PATH || '/usr/bin:/bin', PYTHONUNBUFFERED: '1' },
    }) });
    return {
        async inspect(bytes, project) {
            const type = photoType(bytes);
            const dir = await fs.mkdtemp(path.join(tempRoot, 'colloidal-trial-'));
            try {
                const photoPath = path.join(dir, 'original.' + type.ext);
                await fs.writeFile(photoPath, bytes, { mode: 0o600 });
                let receipt;
                try { receipt = await queue.enqueue({ photoPath, projectId: project.id }); }
                catch (error) {
                    if (error.status) throw error;
                    throw fail(503, 'TRIAL_UNAVAILABLE', '候选模型暂时无法运行，请稍后再试');
                }
                return compactTrial(receipt, project);
            } finally {
                await fs.rm(dir, { recursive: true, force: true });
            }
        },
        shutdown: () => queue.shutdown(),
    };
}
