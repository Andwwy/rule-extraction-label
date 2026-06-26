"""Routes: batches, judges, live consensus aggregate + export."""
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

bp = Blueprint("consensus", __name__)


@bp.route("/api/batches/<fid>")
def api_batches(fid):
    """All SHARED extraction batches for a file (the run history), newest first."""
    con = annot_con()
    rows = con.execute(
        "SELECT b.batch_id, b.mode, b.models, b.threshold, b.judge_total, b.creator, b.created_at,"
        " (SELECT count(*) FROM extracted_rules r WHERE r.batch_id=b.batch_id AND r.owner IS NULL) AS rule_count"
        " FROM batches b WHERE b.file_id=? ORDER BY b.created_at DESC", [fid]).fetchall()
    con.close()
    out = []
    for r in rows:
        try: models = json.loads(r[2]) if r[2] else []
        except Exception: models = []
        out.append({"batch_id": r[0], "mode": r[1], "models": models, "threshold": r[3],
                    "judge_total": r[4], "creator": r[5], "created_at": str(r[6]), "rule_count": r[7]})
    return jsonify(out)


@bp.route("/api/judges/<fid>")
def api_judges(fid):
    """Every extract/revise JUDGE RESULT ever recorded for this file — one entry per
    (run, judge slot): its model, the run's timestamp, and how many spans it proposed.
    Powers the Runs panel's by-model judge explorer. Newest run first."""
    con = annot_con()
    rows = con.execute(
        "SELECT v.run_id, v.judge_idx, v.model,"
        " count(*) FILTER (WHERE v.char_start IS NOT NULL) AS span_count,"
        " r.created_at, v.batch_id, max(v.temperature) AS temperature"
        " FROM judge_votes v LEFT JOIN judge_runs r ON r.id = v.run_id"
        " WHERE v.file_id=? AND v.mode IN ('extract','revise')"
        " GROUP BY v.run_id, v.judge_idx, v.model, r.created_at, v.batch_id"
        " ORDER BY r.created_at DESC NULLS LAST, v.run_id, v.judge_idx", [fid]).fetchall()
    con.close()
    return jsonify([{"run_id": r[0], "judge_idx": r[1], "model": r[2], "span_count": r[3],
                     "created_at": str(r[4]) if r[4] is not None else "", "batch_id": r[5],
                     "temperature": r[6]} for r in rows])


@bp.route("/api/aggregate/<fid>", methods=["POST"])
def api_aggregate(fid):
    """Pool a USER-SELECTED set of judge results (across runs/models) and cluster their
    extract/revise span votes: a span is ACCEPTED when >= threshold distinct selected
    judges proposed it, else a (below-threshold) CANDIDATE. Pure recompute from stored
    votes — NO LLM. View-only: returns char spans for a read-only consensus overlay."""
    b = request.get_json(silent=True) or {}
    sel = b.get("selection") or []
    try: thr = int(b.get("threshold") or 1)
    except Exception: thr = 1
    keys = set()
    for s in sel:
        try: keys.add((str(s.get("run_id")), int(s.get("judge_idx"))))
        except Exception: pass
    if not keys:
        return jsonify({"accepted": [], "candidates": [], "judge_total": 0})
    con = annot_con()
    vrows = con.execute(
        "SELECT run_id, judge_idx, char_start, char_end, kind, model FROM judge_votes"
        " WHERE file_id=? AND mode IN ('extract','revise')"
        "   AND char_start IS NOT NULL AND char_end IS NOT NULL", [fid]).fetchall()
    con.close()
    spans = [{"voter": f"{r[0]}:{r[1]}", "run_id": str(r[0]), "judge_idx": int(r[1]),
              "char_start": r[2], "char_end": r[3], "kind": r[4], "model": r[5]}
             for r in vrows if (str(r[0]), int(r[1])) in keys]
    crow = sample_con().execute("SELECT content FROM sample WHERE id=?", [fid]).fetchone()
    content = (crow[0] if crow else "") or ""
    n_sel = len(keys)
    thr = max(1, min(thr, n_sel))
    accepted, candidates = [], []
    for grp in _cluster_spans(spans):
        nj = len({s["voter"] for s in grp})
        cs, ce = _median([s["char_start"] for s in grp]), _median([s["char_end"] for s in grp])
        if not content[cs:ce].strip(): continue
        kinds = [s["kind"] for s in grp]
        kind = "context" if kinds.count("context") > kinds.count("rule") else "rule"
        # Each selected judge's DECISION at this location: any overlapping vote (incl. a
        # different kind) so the ring-click breakdown shows rule/context disagreement, not
        # just the same-kind cluster members.
        seen = {}
        for s in spans:
            if s["voter"] not in seen and _overlap_frac((cs, ce), (s["char_start"], s["char_end"])) >= 0.5:
                seen[s["voter"]] = {"run_id": s["run_id"], "judge_idx": s["judge_idx"],
                                    "model": s["model"], "kind": s["kind"]}
        (accepted if nj >= thr else candidates).append(
            {"char_start": cs, "char_end": ce, "kind": kind, "vote_count": nj, "voters": list(seen.values())})
    return jsonify({"accepted": accepted, "candidates": candidates, "judge_total": n_sel})


@bp.route("/api/export/<fid>", methods=["POST"])
def api_export_consensus(fid):
    """CSV export for the judge-consensus explorer: the file body, the COMBINED accepted
    consensus at the chosen threshold, and EACH selected judge's individual votes. Pure
    recompute from stored votes (no LLM)."""
    import csv, io
    b = request.get_json(silent=True) or {}
    sel = b.get("selection") or []
    try: thr = int(b.get("threshold") or 1)
    except Exception: thr = 1
    keys = set()
    for s in sel:
        try: keys.add((str(s.get("run_id")), int(s.get("judge_idx"))))
        except Exception: pass
    crow = sample_con().execute("SELECT content, source_url, repo_name FROM sample WHERE id=?", [fid]).fetchone()
    content = (crow[0] if crow else "") or ""
    source_url = (crow[1] if crow else "") or ""
    repo = (crow[2] if crow else "") or ""
    con = annot_con()
    vrows = con.execute(
        "SELECT v.run_id, v.judge_idx, v.model, v.char_start, v.char_end, v.kind, v.rationale, r.created_at, v.temperature"
        " FROM judge_votes v LEFT JOIN judge_runs r ON r.id = v.run_id"
        " WHERE v.file_id=? AND v.mode IN ('extract','revise')"
        "   AND v.char_start IS NOT NULL AND v.char_end IS NOT NULL", [fid]).fetchall()
    con.close()
    sel_votes = [row for row in vrows if (str(row[0]), int(row[1])) in keys]
    n_sel = len(keys)
    thr = max(1, min(thr, n_sel)) if n_sel else 1
    def _lines(cs, ce): return (content[:cs].count("\n") + 1, content[:ce].count("\n") + 1)
    # ── combined accepted consensus: clusters backed by >= threshold distinct selected judges ──
    spans = [{"voter": f"{r[0]}:{r[1]}", "char_start": r[3], "char_end": r[4], "kind": r[5]} for r in sel_votes]
    accepted = []
    for grp in _cluster_spans(spans):
        nj = len({s["voter"] for s in grp})
        if nj < thr: continue
        cs, ce = _median([s["char_start"] for s in grp]), _median([s["char_end"] for s in grp])
        if not content[cs:ce].strip(): continue
        kinds = [s["kind"] for s in grp]
        kind = "context" if kinds.count("context") > kinds.count("rule") else "rule"
        accepted.append((cs, ce, kind, nj))
    buf = io.StringIO(); w = csv.writer(buf)
    w.writerow(["record_type", "file_id", "source_url", "model", "run_time", "temperature", "judge_idx",
                "kind", "char_start", "char_end", "line_start", "line_end",
                "vote_count", "judge_total", "threshold", "rationale", "text"])
    # 1) the file body (whole document, so the CSV is self-contained)
    w.writerow(["file_body", fid, source_url, "", "", "", "", "", "", "", "", "", "", "", "", "", content])
    # 2) the combined accepted consensus
    for cs, ce, kind, nj in sorted(accepted):
        ls, le = _lines(cs, ce)
        w.writerow(["accepted", fid, source_url, "", "", "", "", kind, cs, ce, ls, le,
                    nj, n_sel, thr, "", content[cs:ce]])
    # 3) each selected judge's individual vote
    for run_id, jidx, model, cs, ce, kind, rationale, created, temp in sorted(sel_votes, key=lambda r: (str(r[7]), r[1], r[3])):
        ls, le = _lines(cs, ce)
        w.writerow(["judge_vote", fid, source_url, model or "", str(created or ""),
                    ("" if temp is None else temp), jidx,
                    kind or "", cs, ce, ls, le, "", "", "", rationale or "", content[cs:ce]])
    fname = f"consensus_{(repo or fid).replace('/', '_')}.csv"
    return jsonify({"csv": buf.getvalue(), "filename": fname})
