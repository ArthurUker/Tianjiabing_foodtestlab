"""Build reproducible closure v2 bundle directly from workspace scripts/colloidal_ai."""
import argparse
import hashlib
import json
import shutil
import subprocess
from pathlib import Path

CODE_FILES = [
    'candidate_geometry.py',
    'candidate_runtime.py',
    'candidate_scene_guidance.py',
    'candidate_server.py',
    'common.py',
    'delivery_metrics.py',
    'delivery_relations.py',
    'geometry_gate.py',
    'infer.py',
    'local_t_band.py',
    'nearby_band.py',
    'original_band_sampling.py',
    'stable_local_t_band.py',
]


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build_bundle(parent_dir: Path, out_dir: Path, source_dir: Path, *, fix_triplex_clipping: bool = False):
    parent_manifest_path = parent_dir / 'bundle.json'
    parent_manifest = json.loads(parent_manifest_path.read_bytes())
    if fix_triplex_clipping and parent_manifest['id'] != 'd1-closure-field-trial-20261129-v2':
        raise ValueError('the triplex clipping correction requires the frozen Closure V2 parent')
    for name, expected in parent_manifest['files'].items():
        if digest(parent_dir / name) != expected:
            raise ValueError(f'parent bundle hash mismatch: {name}')

    bundle = out_dir / 'candidate'
    if bundle.exists():
        raise FileExistsError(f'refuse to overwrite existing bundle: {bundle}')
    out_dir.mkdir(parents=True, exist_ok=True)
    bundle.mkdir(parents=True, exist_ok=False)

    for sub in ('core', 'weights'):
        shutil.copytree(parent_dir / sub, bundle / sub, ignore=shutil.ignore_patterns('__pycache__'))
    shutil.copyfile(parent_dir / 'projects.json', bundle / 'projects.json')

    code_dir = bundle / 'code'
    code_dir.mkdir()
    origin = parent_dir / 'code' if fix_triplex_clipping else source_dir
    for name in CODE_FILES:
        shutil.copyfile(origin / name, code_dir / name)

    manifest = dict(parent_manifest)
    manifest['id'] = 'd1-closure-field-trial-20261129-v2'
    manifest['parent_bundle_sha256'] = digest(parent_manifest_path)
    manifest['min_window_width_px'] = 20
    if fix_triplex_clipping:
        patch_file = Path(__file__).resolve().with_name('triplex_local_band_clipping.patch')
        subprocess.run(['patch', '-s', '-f', '-p1', '-i', str(patch_file)], cwd=bundle, check=True)
        manifest['id'] = 'd1-closure-triplex-clipping-20261208-v2'
    manifest['files'] = {}
    for path in sorted(bundle.rglob('*')):
        if path.is_file() and path.name != 'bundle.json' and '__pycache__' not in path.parts:
            rel = path.relative_to(bundle).as_posix()
            manifest['files'][rel] = digest(path)

    (bundle / 'bundle.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
    return bundle, manifest


def main():
    root = Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--parent', type=Path, default=root / '.cache/colloidal-closure-20261129/final/candidate')
    parser.add_argument('--out', type=Path, default=root / '.cache/colloidal-closure-20261129-v2')
    parser.add_argument('--template-from', type=Path,
                        default=root / '.cache/colloidal-closure-20261129/final/acceptance-plan-template.json')
    parser.add_argument('--fix-triplex-clipping', action='store_true',
                        help='isolate the local clipping correction against the supplied frozen parent')
    args = parser.parse_args()

    bundle, manifest = build_bundle(args.parent, args.out, Path(__file__).resolve().parent,
                                    fix_triplex_clipping=args.fix_triplex_clipping)
    bundle_sha = digest(bundle / 'bundle.json')
    if args.template_from.exists():
        tpl = json.loads(args.template_from.read_bytes())
        tpl['bundle_sha256'] = bundle_sha
        tpl['bundle_id'] = manifest['id']
        (args.out / 'acceptance-plan-template.json').write_text(
            json.dumps(tpl, ensure_ascii=False, indent=2) + '\n', encoding='utf-8'
        )
    print(json.dumps(dict(bundle=str(bundle), id=manifest['id'], bundle_sha256=bundle_sha, files=len(manifest['files']))))


if __name__ == '__main__':
    main()
