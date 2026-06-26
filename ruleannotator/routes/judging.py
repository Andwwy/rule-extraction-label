"""Routes: multi-judge run kickoff, progress polling, judge data."""
import hashlib, json, os, re, threading, time
import urllib.request, urllib.error
import concurrent.futures, contextlib
from datetime import datetime, timezone

from flask import Blueprint, request, jsonify, make_response, send_from_directory

from ..config import *
from ..db import *
from ..llm import *
from ..parsing import *
from ..pipeline import *

bp = Blueprint("judging", __name__)


@bp.route("/api/judge", methods=["POST"])
def run_judge():
    """Kick off multi-judge voting for one stage. Judges run CONCURRENTLY in a
    background thread; this returns a run_id immediately and the client polls
    /api/judge-progress/<run_id> to watch each judge finish and collect the result.
    Aggregation: Extract = char-overlap clusters; Label = per-rule majority tag;
    Relation = per-edge majority type (over context + tagged rules)."""
    b = request.json or {}
    fid       = (b.get("file_id") or "").strip()
    mode      = (b.get("mode") or "extract").strip().lower()
    annotator = (b.get("annotator") or "").strip()
    prompt    = (b.get("prompt") or "").strip()
    judges    = b.get("judges") or []
    if isinstance(judges, list) and judges and isinstance(judges[0], str):
        judges = [{"model": m} for m in judges]
    if not judges:
        judges = [{"model": (b.get("model") or "sonar")}]
    judges = [{"model": (j.get("model") or "sonar").strip(),
               "temperature": _clamp_temp(j.get("temperature"), 0.1)} for j in judges]
    try: threshold = int(b.get("threshold") or 1)
    except Exception: threshold = 1
    threshold = max(1, min(threshold, len(judges)))
    batch_id = (b.get("batch_id") or "").strip() or None
    source_batch_id = (b.get("source_batch_id") or "").strip() or None
    if mode not in ("extract", "label", "relation"):
        return jsonify({"error": "mode must be extract|label|relation"}), 400
    if not fid or not prompt:
        return jsonify({"error": "file_id and prompt required"}), 400
    if mode in ("label", "relation") and not batch_id:
        return jsonify({"error": "pick an extraction batch first (batch_id required)"}), 400
    api_key = os.environ.get("PERPLEXITY_API_KEY", "")
    if not api_key:
        return jsonify({"error": "PERPLEXITY_API_KEY not set"}), 400
    sc = sample_con()
    row = sc.execute("SELECT content FROM sample WHERE id=?", [fid]).fetchone()
    if not row: return jsonify({"error": "file not found"}), 404
    content = row[0] or ""
    gate = _judge_gate(mode, fid, annotator, batch_id, source_batch_id)
    if gate:
        return jsonify({"error": gate}), 400
    run_id = make_id(fid, mode, annotator, prompt, datetime.now(timezone.utc).isoformat())
    _job_create(run_id, fid, annotator, mode, threshold, judges)
    t = threading.Thread(target=_run_judge_job,
                         args=(run_id, mode, fid, annotator, prompt, judges, threshold, content, api_key,
                               batch_id, source_batch_id),
                         daemon=True)
    t.start()
    return jsonify({"run_id": run_id, "started": True, "judge_total": len(judges),
                    "judges": [j["model"] for j in judges]})


@bp.route("/api/judge-progress/<run_id>")
def judge_progress(run_id):
    """Poll a running/finished multi-judge job from the durable judge_jobs table.
    While running, returns each judge's status; once done, returns the aggregation
    result. A done job is left in place — reads stay idempotent and a committed run
    survives a restart/worker-swap — and is reaped by _job_cleanup ~60s later."""
    job = _job_get(run_id)
    if not job:
        return jsonify({"error": "unknown or expired run", "missing": True}), 404
    return jsonify({
        "run_id": run_id, "mode": job["mode"], "judge_total": job["judge_total"],
        "threshold": job["threshold"], "judges": job["judges"],
        "done": job["done"], "error": job["error"], "result": job["result"],
    })


@bp.route("/api/judge-data/<fid>")
def judge_data(fid):
    """Latest multi-judge run + every per-judge vote for each mode — powers the
    vote rings, the inspection panel, and Extract candidate/light highlights."""
    annotator = (request.args.get("annotator") or "").strip()
    batch = (request.args.get("batch") or "").strip() or None
    thr_raw = request.args.get("threshold")
    try: view_thr = int(thr_raw) if thr_raw not in (None, "") else None
    except Exception: view_thr = None
    con = annot_con()
    if batch is None:
        batch = _latest_batch(con, fid)
    out = {}
    # extract slot = the batch's SHARED extraction run (extract or revise); label/relation = this
    # user's latest run on that batch (per-user).
    slots = {
        "extract":  ("mode IN ('extract','revise') AND batch_id IS NOT DISTINCT FROM ?", [fid, batch]),
        "label":    ("mode='label' AND batch_id IS NOT DISTINCT FROM ? AND annotator IS NOT DISTINCT FROM ?", [fid, batch, annotator or None]),
        "relation": ("mode='relation' AND batch_id IS NOT DISTINCT FROM ? AND annotator IS NOT DISTINCT FROM ?", [fid, batch, annotator or None]),
    }
    for mode, (cond, params) in slots.items():
        run = con.execute(
            f"SELECT id, threshold, judge_total, models FROM judge_runs WHERE file_id=? AND {cond}"
            " ORDER BY created_at DESC LIMIT 1", params).fetchone()
        if not run:
            out[mode] = None; continue
        run_id, threshold, judge_total, models = run
        vrows = con.execute(
            "SELECT judge_idx, model, char_start, char_end, kind, rule_id, source_id, target_id, value, rationale"
            " FROM judge_votes WHERE run_id=? ORDER BY judge_idx", [run_id]).fetchall()
        votes = [{"judge_idx": v[0], "model": v[1], "char_start": v[2], "char_end": v[3],
                  "kind": v[4], "rule_id": v[5], "source_id": v[6], "target_id": v[7],
                  "value": v[8], "rationale": v[9]} for v in vrows]
        info = {"run_id": run_id, "threshold": threshold, "judge_total": judge_total,
                "models": json.loads(models) if models else [], "votes": votes}
        if mode == "extract":
            spans = [{"judge_idx": v["judge_idx"], "char_start": v["char_start"],
                      "char_end": v["char_end"], "kind": v["kind"]}
                     for v in votes if v["char_start"] is not None and v["char_end"] is not None]
            cands = []
            for grp in _cluster_spans(spans):
                nj = len({s["judge_idx"] for s in grp})
                if nj >= (view_thr if view_thr is not None else (threshold or 1)): continue   # ≥ cutoff = accepted (a row), not a candidate
                cs, ce = _median([s["char_start"] for s in grp]), _median([s["char_end"] for s in grp])
                kinds = [s["kind"] for s in grp]
                kind = "context" if kinds.count("context") > kinds.count("rule") else "rule"
                cands.append({"char_start": cs, "char_end": ce, "kind": kind, "vote_count": nj})
            info["candidates"] = cands
        out[mode] = info
    con.close()
    return jsonify(out)
