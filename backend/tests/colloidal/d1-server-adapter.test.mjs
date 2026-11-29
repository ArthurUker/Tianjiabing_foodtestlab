import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { compactResult, projectById } from '../../lib/colloidalReader.js';
import { algorithmProcessEvents } from '../../lib/colloidalProcessLog.js';
import { ColloidalRecognizer } from '../../lib/colloidalRecognizer.js';
import { recognitionGeometry } from '../../../frontend/js/colloidal/RecognitionImages.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RECOGNIZER_DIR = path.join(ROOT, 'backend/recognizer');

function runAdaptFixtures(cases) {
    const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(RECOGNIZER_DIR)})
from d1_server_adapter import adapt_candidate_result
cases = json.loads(sys.stdin.read())
out = []
for item in cases:
    out.append(adapt_candidate_result(
        item["raw"],
        item["project"],
        core_patch="d1-closure-field-trial-20261129-v2",
        decode_meta=item.get("decode_meta"),
        mode="auto",
    ))
print(json.dumps(out))
`;
    const stdout = execFileSync('python3', ['-c', script], {
        input: JSON.stringify(cases),
        encoding: 'utf8',
    });
    return JSON.parse(stdout);
}

const singleProject = {
    id: 'carbofuran',
    name: '克百威',
    rule_method: 'compare',
    channels: [{ id: 'carbofuran', name: '克百威' }],
};

const triplexProject = {
    id: 'lean_meat_triplex',
    name: '瘦肉精三联',
    rule_method: 'presence',
    channels: [
        { id: 'clenbuterol', name: '盐酸克伦特罗' },
        { id: 'ractopamine', name: '莱克多巴胺' },
        { id: 'salbutamol', name: '沙丁胺醇' },
    ],
};

const sampleQuad = {
    full_to_source: [
        [1.0, 0.0, 100.0],
        [0.0, 1.0, 200.0],
        [0.0, 0.0, 1.0],
    ],
    sampled_width: 40,
    sampled_height: 100,
    trim_x: 4,
};

const cardPoly = [[50, 50], [450, 50], [450, 750], [50, 750]];
const winPoly1 = [[100, 200], [140, 200], [140, 300], [100, 300]];
const winPoly2 = [[200, 200], [240, 200], [240, 300], [200, 300]];
const winPoly3 = [[300, 200], [340, 200], [340, 300], [300, 300]];

test('D1 adapter maps measured, partial, and all failure states through compactResult and recognitionGeometry', () => {
    const cases = [
        // 1. Single measured negative (T >= C - tol)
        {
            project: singleProject,
            decode_meta: { width: 800, height: 1000, exif_orientation: 1, bytes: 12345 },
            raw: {
                status: 'measured',
                original_size: [800, 1000],
                elapsed_ms: 412.5,
                geometry: { card: cardPoly, windows: [winPoly1] },
                channels: [{
                    id: 'carbofuran',
                    name: '克百威',
                    status: 'measured',
                    t_visible: true,
                    source_sampling: sampleQuad,
                    learned_peak_positions_quad: [0.3, 0.65],
                    measurement: {
                        status: 'ok', decision_quality: 'measurable',
                        c: 12.0, t: 12.5, noise: 0.4, c_present: true, t_present: true,
                        background_level: 180.0, c_gain_ratio: 0.12, t_gain_ratio: 0.13,
                        positions_quad: [0.3, 0.65],
                    },
                }],
            },
        },
        // 2. Single measured positive (T < C - tol)
        {
            project: singleProject,
            raw: {
                status: 'measured',
                original_size: [800, 1000],
                elapsed_ms: 390.0,
                geometry: { card: cardPoly, windows: [winPoly1] },
                channels: [{
                    id: 'carbofuran',
                    name: '克百威',
                    status: 'measured',
                    t_visible: false,
                    source_sampling: sampleQuad,
                    learned_peak_positions_quad: [0.3, 0.65],
                    measurement: {
                        status: 'ok', decision_quality: 'measurable',
                        c: 15.0, t: 2.0, noise: 0.5, c_present: true, t_present: false,
                        positions_quad: [0.3, 0.65],
                    },
                }],
            },
        },
        // 3. Single measured invalid (C absent)
        {
            project: singleProject,
            raw: {
                status: 'measured',
                original_size: [800, 1000],
                elapsed_ms: 350.0,
                geometry: { card: cardPoly, windows: [winPoly1] },
                channels: [{
                    id: 'carbofuran',
                    name: '克百威',
                    status: 'measured',
                    t_visible: false,
                    source_sampling: sampleQuad,
                    learned_peak_positions_quad: [0.3, 0.65],
                    measurement: {
                        status: 'ok', decision_quality: 'measurable',
                        c: 0.5, t: 0.2, noise: 0.3, c_present: false, t_present: false,
                        positions_quad: [0.3, 0.65],
                    },
                }],
            },
        },
        // 4. Triplex measured (weak visible T -> negative, absent T -> positive)
        {
            project: triplexProject,
            raw: {
                status: 'measured',
                original_size: [800, 1000],
                elapsed_ms: 520.0,
                geometry: { card: cardPoly, windows: [winPoly1, winPoly2, winPoly3] },
                channels: [
                    {
                        id: 'clenbuterol', name: '盐酸克伦特罗', status: 'measured', t_visible: true,
                        source_sampling: sampleQuad, learned_peak_positions_quad: [0.3, 0.66],
                        measurement: { status: 'ok', decision_quality: 'measurable', c: 14.0, t: 2.5, noise: 0.4, c_present: true, t_present: false, positions_quad: [0.3, 0.66] },
                    },
                    {
                        id: 'ractopamine', name: '莱克多巴胺', status: 'measured', t_visible: false,
                        source_sampling: sampleQuad, learned_peak_positions_quad: [0.3, 0.66],
                        measurement: { status: 'ok', decision_quality: 'measurable', c: 14.0, t: 0.4, noise: 0.4, c_present: true, t_present: false, positions_quad: [0.3, 0.66] },
                    },
                    {
                        id: 'salbutamol', name: '沙丁胺醇', status: 'measured', t_visible: true,
                        source_sampling: sampleQuad, learned_peak_positions_quad: [0.3, 0.67],
                        measurement: { status: 'ok', decision_quality: 'measurable', c: 13.0, t: 8.0, noise: 0.4, c_present: true, t_present: true, positions_quad: [0.3, 0.67] },
                    },
                ],
            },
        },
        // 5. Partial measurement (weak_continuous_band, exposure_clipped, control_line_fit_conflict)
        {
            project: triplexProject,
            raw: {
                status: 'partial_measurement',
                original_size: [800, 1000],
                elapsed_ms: 500.0,
                geometry: { card: cardPoly, windows: [winPoly1, winPoly2, winPoly3] },
                channels: [
                    {
                        id: 'clenbuterol', name: '盐酸克伦特罗', status: 'quality_unverified', t_visible: null,
                        source_sampling: sampleQuad,
                        measurement: { status: 'ok', decision_quality: 'unobservable', decision_reason: 'weak_continuous_band', c: 12.0, t: 1.5, c_present: true },
                    },
                    {
                        id: 'ractopamine', name: '莱克多巴胺', status: 'measurement_failed', t_visible: null,
                        source_sampling: sampleQuad,
                        measurement: { status: 'failed', error: 'ReaderFailure: 膜面大面积曝光截断，无法确认 C/T 显色，请调整曝光后重新拍摄。' },
                    },
                    {
                        id: 'salbutamol', name: '沙丁胺醇', status: 'quality_unverified', t_visible: null,
                        source_sampling: sampleQuad,
                        measurement: { status: 'ok', decision_quality: 'unobservable', decision_reason: 'control_line_fit_conflict', c: 0.1, t: 0.1, c_present: null },
                    },
                ],
            },
        },
        // 6. single_comparison_unstable
        {
            project: singleProject,
            raw: {
                status: 'partial_measurement',
                original_size: [800, 1000],
                elapsed_ms: 410.0,
                geometry: { card: cardPoly, windows: [winPoly1] },
                channels: [{
                    id: 'carbofuran', name: '克百威', status: 'quality_unverified', t_visible: true,
                    source_sampling: sampleQuad,
                    measurement: { status: 'ok', decision_quality: 'measurable', decision_reason: 'single_comparison_unstable', c: 10.0, t: 9.0, c_present: true },
                }],
            },
        },
        // 7. key_regions_unverified (membrane_too_narrow_in_original)
        {
            project: singleProject,
            raw: {
                status: 'key_regions_unverified',
                guidance: 'membrane_too_narrow_in_original',
                key_regions: { status: 'unverified', reason: 'membrane_too_narrow_in_original' },
                original_size: [800, 1000],
                elapsed_ms: 210.0,
                geometry: { card: cardPoly, windows: [winPoly1] },
                channels: [],
            },
        },
        // 8. direction_or_structure_unverified (separated_triplex_layouts)
        {
            project: triplexProject,
            raw: {
                status: 'direction_or_structure_unverified',
                guidance: 'separated_triplex_layouts',
                original_size: [800, 1000],
                elapsed_ms: 220.0,
                geometry: { card: null, windows: [] },
                channels: [],
            },
        },
        // 9..12. no_card, multiple_cards, structure_mismatch, decode_failed
        { project: singleProject, raw: { status: 'no_card', original_size: [800, 1000], elapsed_ms: 100.0, geometry: {}, channels: [] } },
        { project: singleProject, raw: { status: 'multiple_cards', original_size: [800, 1000], elapsed_ms: 110.0, geometry: {}, channels: [] } },
        { project: singleProject, raw: { status: 'structure_mismatch', original_size: [800, 1000], elapsed_ms: 120.0, geometry: { card: cardPoly, windows: [winPoly1, winPoly2, winPoly3] }, channels: [] } },
        { project: singleProject, raw: { status: 'decode_failed', original_size: null, elapsed_ms: 0.0, geometry: {}, channels: [] } },
    ];

    const adapted = runAdaptFixtures(cases);
    assert.equal(adapted.length, cases.length);

    for (let i = 0; i < adapted.length; i++) {
        const receipt = adapted[i];
        assert.equal('production_approved' in receipt, false);
        const proj = projectById(cases[i].project.id);
        const compacted = compactResult(receipt, proj, null, { assumeWithinTime: true });
        const events = algorithmProcessEvents(receipt.process_log);
        const geom = recognitionGeometry(events);
        assert.ok(Array.isArray(events) && events.length >= 2);
        assert.equal(compacted.core_patch, 'd1-closure-field-trial-20261129-v2');
        assert.equal(typeof geom, 'object');
    }

    const rNeg = compactResult(adapted[0], projectById('carbofuran'), null, { assumeWithinTime: true });
    assert.equal(rNeg.eligible, true);
    assert.equal(rNeg.channels[0].final_result, 'negative');
    const g0 = recognitionGeometry(algorithmProcessEvents(adapted[0].process_log));
    assert.equal(g0.windows.length, 1);
    assert.equal(g0.regions.length, 1);
    assert.equal(g0.lines.length, 2);
    assert.ok(g0.slot);

    const rPos = compactResult(adapted[1], projectById('carbofuran'), null, { assumeWithinTime: true });
    assert.equal(rPos.eligible, true);
    assert.equal(rPos.channels[0].final_result, 'positive');

    const rInv = compactResult(adapted[2], projectById('carbofuran'), null, { assumeWithinTime: true });
    assert.equal(rInv.eligible, false);
    assert.equal(rInv.channels[0].final_result, 'invalid');

    const rTri = compactResult(adapted[3], projectById('lean_meat_triplex'), null, { assumeWithinTime: true });
    assert.equal(rTri.eligible, true);
    assert.deepEqual(rTri.channels.map(c => c.final_result), ['negative', 'positive', 'negative']);

    const rPart = compactResult(adapted[4], projectById('lean_meat_triplex'), null, { assumeWithinTime: true });
    assert.equal(rPart.eligible, false);
    assert.equal(rPart.status, 'partial');
    assert.ok(rPart.channels.every(c => c.status === 'quality_failed'));
    assert.equal('c' in rPart.channels[2], false);

    const rUnstable = compactResult(adapted[5], projectById('carbofuran'), null, { assumeWithinTime: true });
    assert.equal(rUnstable.eligible, false);
    assert.match(rUnstable.error, /读数不稳定/);

    const rNarrow = compactResult(adapted[6], projectById('carbofuran'), null, { assumeWithinTime: true });
    assert.equal(rNarrow.eligible, false);
    assert.equal(rNarrow.status, 'quality_failed');
    assert.match(rNarrow.error, /距离过远/);

    const rDual = compactResult(adapted[7], projectById('lean_meat_triplex'), null, { assumeWithinTime: true });
    assert.equal(rDual.eligible, false);
    assert.equal(rDual.status, 'localization_failed');
    assert.match(rDual.error, /两张三联/);

    assert.equal(compactResult(adapted[8], projectById('carbofuran'), null, { assumeWithinTime: true }).status, 'localization_failed');
    assert.equal(compactResult(adapted[9], projectById('carbofuran'), null, { assumeWithinTime: true }).status, 'localization_failed');
    assert.equal(compactResult(adapted[10], projectById('carbofuran'), null, { assumeWithinTime: true }).status, 'structure_mismatch');
    assert.equal(compactResult(adapted[11], projectById('carbofuran'), null, { assumeWithinTime: true }).status, 'decode_failed');
});

const bundleDir = path.join(ROOT, '.cache/colloidal-closure-20261129-v2/candidate');
const venvPython = path.join(ROOT, '.cache/colloidal-ai-20261110/venv/bin/python');
const sealFile = path.join(ROOT, '.cache/colloidal-tailnet-field-20261124-v1/final-review-03ff6382-3b89-4a4f-9acb-94a103258231.json');

test('ColloidalRecognizer executes real d1_worker.py on single and triplex field photos', {
    skip: !(existsSync(bundleDir) && existsSync(venvPython) && existsSync(sealFile)),
}, async () => {
    const seal = JSON.parse(await fs.readFile(sealFile, 'utf8'));
    const singleRow = seal.records.find(r => r.project === 'carbofuran');
    const triplexRow = seal.records.find(r => r.project === 'lean_meat_triplex');
    const singlePhoto = path.join(ROOT, '.cache/colloidal-tailnet-field-20261124-v1/evidence/field', singleRow.id, 'original');
    const triplexPhoto = path.join(ROOT, '.cache/colloidal-tailnet-field-20261124-v1/evidence/field', triplexRow.id, 'original');

    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'd1-worker-test-'));
    let recognizer;
    try {
        await fs.mkdir(path.join(tmpHome, 'core'), { recursive: true });
        await fs.copyFile(path.join(RECOGNIZER_DIR, 'd1_worker.py'), path.join(tmpHome, 'worker.py'));
        await fs.copyFile(path.join(RECOGNIZER_DIR, 'd1_server_adapter.py'), path.join(tmpHome, 'core', 'd1_server_adapter.py'));
        await fs.symlink(bundleDir, path.join(tmpHome, 'bundle'));

        recognizer = new ColloidalRecognizer({
            concurrency: 1,
            timeoutMs: 60000,
            launch: () => ({
                python: venvPython,
                args: [path.join(tmpHome, 'worker.py')],
                env: {
                    ...process.env,
                    COLLOIDAL_RECOGNIZER_HOME: tmpHome,
                    PYTHONUNBUFFERED: '1',
                },
            }),
        });

        for (const [photoPath, projectId] of [[singlePhoto, singleRow.project], [triplexPhoto, triplexRow.project]]) {
            const receipt = await recognizer.enqueue({ photoPath, projectId, mode: 'auto' });
            const compacted = compactResult(receipt, projectById(projectId), null, { assumeWithinTime: true });
            const events = algorithmProcessEvents(receipt.process_log);
            const geom = recognitionGeometry(events);
            assert.equal(compacted.core_patch, 'd1-closure-field-trial-20261129-v2');
            assert.ok(events.length >= 3);
            assert.ok(typeof geom === 'object');
        }
    } finally {
        recognizer?.shutdown();
        await fs.rm(tmpHome, { recursive: true, force: true });
    }
});
