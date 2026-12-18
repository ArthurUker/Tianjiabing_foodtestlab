"""Import the three-school D1 v2 cohort from read-only production evidence."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile


SCHOOLS = {"school_tjb": "田家炳中学", "school_zhsy": "实验中学", "school_zhyz": "珠海一中"}
TRIPLEX = ("clenbuterol", "ractopamine", "salbutamol")
MIMES = {"jpg": "image/jpeg", "png": "image/png", "webp": "image/webp", "heic": "image/heic"}
PHOTO_ID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
PHOTO_KEY = re.compile(r"[a-f0-9]{24}/" + PHOTO_ID.pattern + r"\.(jpg|png|webp|heic)")
SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "cvm-ubuntu"]
SQL = r"""
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';
SELECT format($q$
 SELECT jsonb_build_object(
   'school', %1$L, 'id', a.id, 'photo_key', a.photo_key, 'photo_sha256', a.photo_sha256,
   'captured_at', to_char(coalesce(a.captured_at,a.created_at) + interval '8 hours','YYYY-MM-DD HH24:MI:SS'),
   'project', e.project_id, 'record_ids', CASE WHEN e.adopted_attempt_id = a.id THEN e.record_ids END,
   'receipt', jsonb_build_object('status', a.result->'status', 'reason', a.result->'reason',
                                'guidance', a.result->'guidance', 'channels', a.result->'channels'),
   'model_trace', jsonb_build_object('error', a.result->'error', 'events', coalesce((
     SELECT jsonb_agg(event ORDER BY seq)
     FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.process_log) = 'array'
                                    THEN a.process_log ELSE '[]'::jsonb END) WITH ORDINALITY AS log(event, seq)
     WHERE event->>'origin' = 'algorithm' AND event->>'stage' IN ('decode','board_geometry','localization','measurement')
   ), '[]'::jsonb)))
 FROM %1$I."ColloidalAttempt" a JOIN %1$I."ColloidalEntry" e ON e.id = a.entry_id
 WHERE a.created_at >= timestamp '2026-11-29 16:00:00'
   AND a.result->>'runtime' = 'onnxruntime-d1-v2'
   AND a.result->>'core_patch' = 'd1-closure-field-trial-20261129-v2'
   AND a.photo_sha256 IS NOT NULL AND a.photo_state = 'present'
 $q$, table_schema)
 FROM information_schema.tables
 WHERE table_name = 'ColloidalAttempt' AND table_schema IN ('school_tjb','school_zhsy','school_zhyz')
\gexec
ROLLBACK;
"""
CHANNEL_FIELDS = ("status", "reason", "c", "t", "c_present", "t_present", "tolerance",
                  "image_result", "final_result")


def write_atomic(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        staged = Path(tmp.name)
        try:
            tmp.write(data)
            tmp.close()
            staged.replace(path)
        finally:
            staged.unlink(missing_ok=True)


def download(root, row):
    key, photo_id, digest = (row[k] for k in ("photo_key", "id", "photo_sha256"))
    match = PHOTO_KEY.fullmatch(key or "")
    if not match or not PHOTO_ID.fullmatch(photo_id) or not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise ValueError(f"Invalid source identity for {photo_id}")
    extension = match.group(1)
    path = root / "photos" / f"{photo_id}.{extension}"
    if path.exists():
        data = path.read_bytes()
    else:
        command = "sudo -n cat /mnt/datadisk0/foodsentinel/data/colloidal-originals/" + key
        data = subprocess.check_output([*SSH, command], timeout=90)
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Original bytes do not match the database hash for {photo_id}")
    if not path.exists():
        write_atomic(path, data)

    case = {key: row[key] for key in ("id", "school", "project", "captured_at", "photo_sha256")}
    channels = TRIPLEX if row["project"] == "lean_meat_triplex" else (row["project"],)
    receipt = row["receipt"]
    returned = {item["id"]: item for item in receipt.get("channels") or [] if isinstance(item, dict) and "id" in item}
    return dict(case, record_id=photo_id, record_ids=row["record_ids"] or [],
                photo_ext=extension, school_name=SCHOOLS[row["school"]],
                channels=channels, model_trace=row["model_trace"], machine={
                    "status": receipt["status"], "reason": receipt["reason"], "guidance": receipt["guidance"],
                    "channels": {channel: {field: returned[channel].get(field) for field in CHANNEL_FIELDS}
                                 for channel in channels if channel in returned},
                })


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    root = args.data.resolve()
    (root / "photos").mkdir(parents=True, exist_ok=True)
    output = subprocess.check_output(
        [*SSH, "cd /tmp && sudo -n -u postgres psql -qXAt -v ON_ERROR_STOP=1 -d foodsentinel"],
        input=SQL.encode(), timeout=45,
    )
    manifest = root / "cases.json"
    prior = json.loads(manifest.read_bytes()) if manifest.exists() else []
    current = {case["photo_sha256"]: case for case in prior}
    rows = sorted(map(json.loads, output.splitlines()), key=lambda row: (row["captured_at"], row["id"]))
    if not rows:
        raise ValueError("The query returned no eligible originals")
    # Keep previously reviewed identities fixed even if the server later purges an original.
    selected = {}
    linked = 0
    for row in rows:
        digest = row["photo_sha256"]
        if row["school"] not in SCHOOLS:
            raise ValueError("Unexpected school in source result")
        if digest not in current:
            selected.setdefault(digest, row)
        else:
            case = current[digest]
            if row["id"] == case["id"] and row["school"] == case["school"]:
                case["model_trace"] = row["model_trace"]
                linked += 1
    with ThreadPoolExecutor(max_workers=6) as workers:
        for case in workers.map(lambda row: download(root, row), selected.values()):
            current[case["photo_sha256"]] = case
    cases = sorted(current.values(), key=lambda case: (case["captured_at"], case["id"]))
    if len({case["id"] for case in cases}) != len(cases):
        raise ValueError("One recognition ID has multiple source hashes")
    write_atomic(manifest, (json.dumps(cases, ensure_ascii=False, indent=2) + "\n").encode())
    print(json.dumps({"total": len(cases), "added": len(selected), "traces_linked": linked + len(selected),
                      "schools": {school: sum(case["school"] == school for case in cases) for school in SCHOOLS}},
                     ensure_ascii=False))


if __name__ == "__main__":
    main()
