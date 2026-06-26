"""Routes: file list, file content, per-file comments."""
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

bp = Blueprint("files", __name__)


@bp.route("/api/files")
def api_files():
    sc = sample_con()
    if not sc:
        return jsonify({"error": "sample.db not found – run extract_sample.py first"}), 404
    rows = sc.execute(
        "SELECT id, source_url, repo_name, file_type, content_len, source "
        "FROM sample ORDER BY content_len DESC"
    ).fetchall()
    annotator = (request.args.get("annotator") or "").strip()
    con = annot_con()
    # Badges are computed over each file's LATEST batch: llm_count = shared spans, hand_count =
    # this annotator's own rows, revised = the latest batch came from a Revise run. batch_count =
    # how many shared batches the file has (the history depth).
    lb = {r[0]: {"mode": r[1], "llm": r[2], "hand": r[3]} for r in con.execute(
        "WITH lb AS (SELECT file_id, batch_id, mode FROM (SELECT file_id, batch_id, mode,"
        "   row_number() OVER (PARTITION BY file_id ORDER BY created_at DESC) rn FROM batches) WHERE rn=1)"
        " SELECT lb.file_id, lb.mode,"
        "   (SELECT count(*) FROM extracted_rules er WHERE er.batch_id=lb.batch_id AND er.owner IS NULL),"
        "   (SELECT count(*) FROM extracted_rules er WHERE er.batch_id=lb.batch_id AND er.owner=?)"
        " FROM lb", [annotator or ""]).fetchall()}
    bcount = {r[0]: r[1] for r in con.execute(
        "SELECT file_id, count(*) FROM batches GROUP BY 1").fetchall()}
    # Hand labels for the badge: count THIS annotator's hand rows per file regardless of
    # batch (manual/prose labels have no batch, so the latest-batch count above misses them).
    hc = {r[0]: r[1] for r in con.execute(
        "SELECT file_id, count(*) FROM extracted_rules WHERE source='hand'"
        " AND annotator IS NOT DISTINCT FROM ? GROUP BY file_id", [annotator or None]).fetchall()}
    con.close()
    return jsonify([{
        "id": r[0], "source_url": r[1], "repo_name": r[2],
        "file_type": r[3], "content_len": r[4], "source": r[5],
        "hand_count": hc.get(r[0], 0),
        "llm_count":  lb.get(r[0], {}).get("llm", 0),
        "revised":    lb.get(r[0], {}).get("mode") == "revise",
        "batch_count": bcount.get(r[0], 0),
    } for r in rows])


@bp.route("/api/file/<fid>")
def api_file(fid):
    sc = sample_con()
    if not sc: return jsonify({"error": "sample.db not found"}), 404
    row = sc.execute(
        "SELECT id, source_url, raw_url, repo_name, file_type, content, content_len, source "
        "FROM sample WHERE id=?", [fid]
    ).fetchone()
    if not row: return jsonify({"error": "not found"}), 404
    return jsonify({
        "id": row[0], "source_url": row[1], "raw_url": row[2],
        "repo_name": row[3], "file_type": row[4],
        "content": row[5] or "", "content_len": row[6], "source": row[7],
    })


@bp.route("/api/file-comment/<fid>")
def get_file_comment(fid):
    annotator = (request.args.get("annotator") or "").strip()
    con = annot_con()
    row = con.execute(
        "SELECT comment FROM file_comments WHERE file_id=? AND annotator=?",
        [fid, annotator]
    ).fetchone()
    con.close()
    return jsonify({"comment": (row[0] if row else "") or ""})


@bp.route("/api/file-comment/<fid>", methods=["POST"])
def save_file_comment(fid):
    b = request.json or {}
    annotator = (b.get("annotator") or "").strip()
    comment   = (b.get("comment") or "").strip()
    if not annotator:
        return jsonify({"error": "annotator required"}), 400
    con = annot_con()
    if comment:
        con.execute("""
            INSERT INTO file_comments(file_id, annotator, comment, updated_at)
            VALUES(?,?,?,now())
            ON CONFLICT(file_id, annotator)
            DO UPDATE SET comment=excluded.comment, updated_at=now()
        """, [fid, annotator, comment])
    else:
        # an emptied comment removes the row (keeps the table clean)
        con.execute("DELETE FROM file_comments WHERE file_id=? AND annotator=?", [fid, annotator])
    con.close()
    return jsonify({"ok": True, "comment": comment})
