"""Validation and reporting for local, card-level acceptance review."""
from collections import Counter
from datetime import datetime
import hashlib
import json
import math


PHOTO_STATES = {"readable", "partial", "retake", "no_card", "uncertain"}
VISIBILITY = {"visible", "weak", "absent", "uncertain"}
VERDICTS = {"pass", "fail", "invalid", "uncertain"}
PROJECT_MATCH = {"match", "mismatch", "uncertain"}
ISSUES = {"weak_line", "glare", "blur", "occlusion", "direction", "window", "extra_window", "other"}
AI_VERDICT = {"negative": "pass", "positive": "fail", "invalid": "invalid"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def validate(case, form):
    stage = form["stage"]
    require(stage in {"second", "third"} and form["confirmed"] is True, "请确认已查看原图")
    require(type(form["version"]) is int and form["version"] >= 0, "审阅版本无效")
    require(form["basis"] in {"original", "compared"}, "请标明审阅依据")
    reviewer, note = form["reviewer"].strip(), form["note"].strip()
    require(0 < len(reviewer) <= 60 and len(note) <= 1500, "请填写审阅人，备注限 1500 字")

    photo = form["photo"]
    require(photo in PHOTO_STATES, "请选择照片可判读状态")
    project = form["project_match"]
    channels = form["channels"]
    if photo == "no_card":
        require(project is None and channels == {}, "无卡照片无需填写项目或通道")
    else:
        require(project in PROJECT_MATCH, "请核对卡面与所选项目")
        require(set(channels) == set(case["channels"]), "请逐窗完成审核")
    clean = {}
    for channel_id, fields in channels.items():
        require(fields["c"] in VISIBILITY and fields["t"] in VISIBILITY, "请选择每个窗的 C/T 可见性")
        require(fields["verdict"] in VERDICTS, "请选择每个窗的照片判读")
        if fields["c"] == "absent":
            require(fields["verdict"] in {"invalid", "uncertain"}, "C 线未见时请记录无效或无法判断")
        value = {key: fields[key] for key in ("c", "t", "verdict")}
        points = fields.get("points", {})
        require(not points or (stage == "third" and set(points) <= {"c", "t"}), "线位仅用于三审")
        for line, xy in points.items():
            require(fields[line] in {"visible", "weak"} and isinstance(xy, list) and len(xy) == 2 and
                    all(type(n) in (int, float) and math.isfinite(n) and 0 <= n <= 1 for n in xy),
                    "请在原图中标记可见或弱线的位置")
        if points:
            value["points"] = points
        clean[channel_id] = value
    issues = form["issues"]
    require(isinstance(issues, list) and set(issues) <= ISSUES, "问题类型无效")
    return dict(stage=stage, basis=form["basis"], reviewer=reviewer, note=note, photo=photo,
                project_match=project, channels=clean, issues=sorted(set(issues)))


def compare(case, review):
    """Use the original published reading; retain optical observations independently."""
    machine = case["machine"]
    if review["photo"] == "no_card":
        channels = machine["channels"]
        if machine["status"] in {"card_not_found", "no_card", "no_card_detected", "card_not_detected"} and not channels:
            return "no_card", {}
        if channels:
            return "no_card_with_output", {}
        return "uncertain", {}
    if review["project_match"] == "mismatch":
        return "project_mismatch", {}
    channel_outcomes = {}
    for channel, ref in review["channels"].items():
        actual = machine["channels"].get(channel, {})
        verdict = AI_VERDICT.get(actual.get("final_result"))
        result = "agreement" if verdict == ref["verdict"] else "disagreement"
        if review["project_match"] == "uncertain" or ref["verdict"] == "uncertain":
            result = "uncertain"
        elif verdict is None:
            result = "missing_output"
        line_differences = []
        for line in ("c", "t"):
            present = actual.get(line + "_present")
            expected = {"absent": False, "weak": True, "visible": True}.get(ref[line])
            if type(present) is bool and expected is not None and present != expected:
                line_differences.append(line)
        channel_outcomes[channel] = dict(result=result, line_differences=line_differences)
    outcomes = {value["result"] for value in channel_outcomes.values()}
    if review["photo"] in {"retake", "uncertain"}:
        return "uncertain", channel_outcomes
    if "disagreement" in outcomes:
        return "disagreement", channel_outcomes
    if "missing_output" in outcomes:
        return "missing_output", channel_outcomes
    if "uncertain" in outcomes or review["photo"] == "partial":
        return "uncertain", channel_outcomes
    return "agreement", channel_outcomes


def review_state(case, latest):
    second = latest.get(case["id"])
    third = latest.get(case["id"] + ":third")
    third_version = third["version"] if third else 0
    if not second or (third and third["second_version"] != second["version"]):
        third = None
    if not second:
        return dict(second=None, third=None, third_version=third_version, state="pending", targets=[], outcome=None, comparison={})

    outcome, channels = compare(case, second)
    targets = [
        channel for channel, detail in channels.items()
        if detail["result"] != "agreement" or detail["line_differences"]
        or second["channels"][channel]["c"] in {"weak", "uncertain"}
        or second["channels"][channel]["t"] in {"weak", "uncertain"}
    ]
    needs_third = outcome not in {"agreement", "no_card"} or bool(targets) or bool(second["issues"])
    if needs_third and not targets and second["photo"] != "no_card":
        targets = list(case["channels"])
    state = "third_done" if third else ("third_pending" if needs_third else "done")
    if third:
        outcome, channels = compare(case, third)
    return dict(second=second, third=third, third_version=third_version, state=state, targets=targets,
                outcome=outcome, comparison=channels)


def load_latest(conn):
    return {key: json.loads(payload) for key, payload in conn.execute("""
        SELECT r.record_id, r.payload FROM reviews r JOIN
        (SELECT record_id, MAX(version) AS version FROM reviews GROUP BY record_id) AS latest
        ON r.record_id = latest.record_id AND r.version = latest.version
    """)}


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def report(cases, latest):
    rows = []
    groups = {key: Counter() for key in ("all", "school_tjb", "school_zhsy", "school_zhyz", "single", "triplex")}
    for case in cases:
        state = review_state(case, latest)
        row = {**case, **state}
        row.pop("model_trace", None)
        if state["second"] is None:
            row.pop("machine")
        rows.append(row)
        kind = "triplex" if len(case["channels"]) == 3 else "single"
        for key in ("all", case["school"], kind):
            groups[key]["total"] += 1
            groups[key][state["state"]] += 1
            if state["state"] in {"done", "third_done"}:
                groups[key][state["outcome"]] += 1
    return dict(scope="three_school_online_d1_v2_photo_review", revision=digest(rows), groups=groups, rows=rows)


def seal(conn, cases, revision):
    snapshot = report(cases, load_latest(conn))
    require(snapshot["revision"] == revision, "审阅进度已有更新，请刷新后再封存")
    totals = snapshot["groups"]["all"]
    require(not totals["pending"] and not totals["third_pending"], "请先完成全部二审和待三审照片")
    seal_id = snapshot["revision"]
    snapshot.update(id=seal_id, sealed_at=datetime.now().astimezone().isoformat())
    conn.execute("INSERT OR IGNORE INTO seals VALUES (?, ?)", (seal_id, json.dumps(snapshot, ensure_ascii=False)))
    return seal_id
