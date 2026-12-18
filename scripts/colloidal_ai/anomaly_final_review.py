"""Private review of a fixed snapshot of abnormal detection records."""
import argparse
import hashlib
import hmac
import json
import re
import sqlite3
import threading
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import online_acceptance_review as acceptance
from import_online_acceptance import MIMES

CHOICES = {
    "verdict": {"pass", "fail", "invalid", "uncertain", "retake"},
    "c": {"visible", "weak", "absent", "uncertain", ""},
    "t": {"visible", "weak", "absent", "uncertain", ""},
    "project_match": {"match", "mismatch", "uncertain", ""},
}


def handler(root, *, online=False, port=None):
    cases = json.loads((root / "cases.json").read_bytes())
    index = {row["record_id"]: row for row in cases}
    if len(index) != len(cases) or not cases:
        raise ValueError("review manifest must contain unique records")
    token = None if online else (root / "access-token").read_text().strip()
    if token is not None and not re.fullmatch(r"[\w-]{24,64}", token):
        raise ValueError("invalid private access token")
    images = {}
    for case in cases:
        key = case["id"]
        if not re.fullmatch(r"[a-f0-9-]{36}", key):
            raise ValueError("invalid photo id")
        ext = case["photo_ext"] if online else "jpg"
        mime = MIMES[ext]
        photo = root / "photos" / f"{key}.{ext}"
        if key not in images:
            if hashlib.sha256(photo.read_bytes()).hexdigest() != case["photo_sha256"]:
                raise ValueError("source photo hash mismatch")
        images[key] = (photo, mime)

    db = root / "reviews.sqlite3"
    with sqlite3.connect(db) as conn:
        conn.execute("""CREATE TABLE IF NOT EXISTS reviews (
            record_id TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY (record_id, version))""")
        if online:
            conn.execute("CREATE TABLE IF NOT EXISTS seals (id TEXT PRIMARY KEY, payload TEXT NOT NULL)")
    base_page = Path(__file__).with_name("anomaly_final_review.html").read_bytes()
    if online:
        page = Path(__file__).with_name("online_acceptance_review.html").read_bytes()
        page = page.replace(b"<!-- shared-review-style -->", b"<style>" + base_page.split(b"<style>", 1)[1].split(b"</style>", 1)[0] + b"</style>")
        frontend = Path(__file__).resolve().parents[2] / "frontend" / "js" / "colloidal"
        assets = {f"assets/{name}": (frontend / name).read_bytes()
                  for name in ("RecognitionImages.js", "contract.js")}
    else:
        page = base_page

    class ReviewHandler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def reply(self, status, value, mime="application/json; charset=utf-8", headers=None):
            data = value if isinstance(value, bytes) else json.dumps(value, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            for key, value in (headers or {}).items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(data)

        def route(self):
            if online:
                host = self.headers.get("Host")
                if host in {f"127.0.0.1:{port}", f"localhost:{port}"}:
                    return urlsplit(self.path).path.removeprefix("/")
                return False
            parts = urlsplit(self.path).path.split("/", 2)
            if len(parts) >= 2 and hmac.compare_digest(parts[1], token):
                return parts[2] if len(parts) == 3 else None
            return False

        def do_GET(self):
            route = self.route()
            if route is None:
                return self.reply(303, b"", headers={"Location": self.path + "/"})
            if route == "":
                return self.reply(200, page, "text/html; charset=utf-8")
            if online and route in assets:
                return self.reply(200, assets[route], "text/javascript; charset=utf-8")
            if online and isinstance(route, str) and route.startswith("api/model/"):
                case = index.get(route.removeprefix("api/model/"))
                if case:
                    return self.reply(200, {"machine": case["machine"], "trace": case.get("model_trace")})
            if online and route in {"api/cases", "api/snapshot"}:
                with sqlite3.connect(db) as conn:
                    report = acceptance.report(cases, acceptance.load_latest(conn))
                    last = conn.execute("SELECT id FROM seals ORDER BY rowid DESC LIMIT 1").fetchone()
                report["latest_seal"] = last[0] if last else None
                headers = {"Content-Disposition": 'attachment; filename="three-school-review.json"'} if route == "api/snapshot" else None
                return self.reply(200, report, headers=headers)
            if online and isinstance(route, str) and re.fullmatch(r"api/sealed/[a-f0-9]{64}", route):
                seal_id = route.rsplit("/", 1)[-1]
                with sqlite3.connect(db) as conn:
                    row = conn.execute("SELECT payload FROM seals WHERE id=?", (seal_id,)).fetchone()
                if row:
                    return self.reply(200, row[0].encode(), headers={"Content-Disposition": f'attachment; filename="three-school-sealed-{seal_id[:12]}.json"'})
            if route == "api/cases":
                with sqlite3.connect(db) as conn:
                    latest = dict((r[0], json.loads(r[1])) for r in conn.execute("""
                        SELECT r.record_id,r.payload FROM reviews r JOIN
                        (SELECT record_id,MAX(version) AS version FROM reviews GROUP BY record_id) v
                        ON r.record_id=v.record_id AND r.version=v.version"""))
                return self.reply(200, [dict(case, review=latest.get(case["record_id"])) for case in cases])
            if isinstance(route, str) and route.startswith("photos/"):
                entry = images.get(route.removeprefix("photos/"))
                if entry:
                    photo, mime = entry
                    return self.reply(200, photo.read_bytes(), mime)
            return self.reply(404, {"error": "页面不存在或访问链接无效"})

        def save_online(self, route, form):
            with sqlite3.connect(db) as conn:
                conn.execute("BEGIN IMMEDIATE")
                if route == "api/seal":
                    return {"id": acceptance.seal(conn, cases, form["revision"])}
                case = index[form["record_id"]]
                saved = acceptance.validate(case, form)
                latest = acceptance.load_latest(conn)
                state = acceptance.review_state(case, latest)
                stage = saved["stage"]
                key = case["id"]
                if stage == "third":
                    if not state["second"] or state["second"]["version"] != form["second_version"]:
                        raise ReviewConflict("二审版本已更新，请刷新后复核")
                    if state["state"] not in {"third_pending", "third_done"}:
                        raise ValueError("该照片的二审已完成，无需三审")
                    saved["second_version"] = form["second_version"]
                    key += ":third"
                version = latest.get(key, {}).get("version", 0)
                if version != form["version"]:
                    raise ReviewConflict("该记录已有新版本，请刷新后再审阅")
                saved.update(attempt_id=case["id"], photo_sha256=case["photo_sha256"],
                             version=version + 1, saved_at=datetime.now().astimezone().isoformat())
                conn.execute("INSERT INTO reviews VALUES (?,?,?)", (key, saved["version"], json.dumps(saved, ensure_ascii=False)))
                latest[key] = saved
                revision = acceptance.report(cases, latest)["revision"]
            return {**acceptance.review_state(case, latest), "machine": case["machine"], "revision": revision}

        def do_POST(self):
            route = self.route()
            if route != "api/review" and not (online and route == "api/seal"):
                return self.reply(404, {"error": "访问链接无效"})
            origin = urlsplit(self.headers.get("Origin", ""))
            if origin.netloc != self.headers.get("Host") or (online and origin.scheme != "http"):
                return self.reply(403, {"error": "请求来源无效，请在终审页保存"})
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 8192:
                    raise ValueError("标注内容过长或为空")
                form = json.loads(self.rfile.read(size))
                if online:
                    return self.reply(201, self.save_online(route, form))
                case = index[form["record_id"]]
                if type(form["version"]) is not int or type(form["confirmed"]) is not bool or not form["confirmed"]:
                    raise ValueError("请核对照片后确认终审")
                saved = {key: form[key] for key in CHOICES}
                if any(saved[key] not in values for key, values in CHOICES.items()):
                    raise ValueError("请填写有效终审结论")
                for key, limit in (("reviewer", 60), ("note", 1500)):
                    saved[key] = form[key].strip()
                    if len(saved[key]) > limit or (key == "reviewer" and not saved[key]):
                        raise ValueError("请填写审核人，备注不超过 1500 字")
                with sqlite3.connect(db) as conn:
                    conn.execute("BEGIN IMMEDIATE")
                    version, = conn.execute("SELECT COALESCE(MAX(version),0) FROM reviews WHERE record_id=?",
                                            (case["record_id"],)).fetchone()
                    if version != form["version"]:
                        return self.reply(409, {"error": "该记录已有新版本，刷新后再审阅"})
                    saved.update(record_id=case["record_id"], record_code=case["record_code"],
                                 attempt_id=case["id"], slot=case["slot"], photo_sha256=case["photo_sha256"],
                                 version=version+1, saved_at=datetime.now().astimezone().isoformat())
                    conn.execute("INSERT INTO reviews VALUES (?,?,?)",
                                 (case["record_id"], saved["version"], json.dumps(saved, ensure_ascii=False)))
                return self.reply(201, saved)
            except ReviewConflict as error:
                return self.reply(409, {"error": str(error)})
            except (ValueError, TypeError, KeyError, AttributeError) as error:
                if online:
                    message = str(error) if type(error) is ValueError else "审阅内容无效，请核对后重新保存"
                    return self.reply(400, {"error": message})
                return self.reply(400, {"error": "请填写审核人、终审结论并确认已查看原图"})

    return ReviewHandler


class ReviewConflict(Exception):
    pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path)
    parser.add_argument("--host", action="append")
    parser.add_argument("--port", type=int)
    parser.add_argument("--acceptance", action="store_true", help="serve the three-school review on loopback")
    args = parser.parse_args()
    if args.acceptance and args.host not in (None, ["127.0.0.1"]):
        parser.error("acceptance review is available on 127.0.0.1 only")
    if not args.acceptance and not args.host:
        parser.error("--host is required for anomaly review")
    port = args.port or (55644 if args.acceptance else 55643)
    route = handler(args.data.resolve(), online=args.acceptance, port=port)
    servers = [ThreadingHTTPServer((ip, port), route) for ip in (args.host or ["127.0.0.1"])]
    for server in servers[1:]:
        threading.Thread(target=server.serve_forever, daemon=True).start()
    servers[0].serve_forever()


if __name__ == "__main__":
    main()
