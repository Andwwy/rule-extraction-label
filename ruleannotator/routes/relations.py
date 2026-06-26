"""Routes: relation CRUD (incl. the _relation_row serializer)."""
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

bp = Blueprint("relations", __name__)


def _relation_row(r):
    return {
        "id": r[0], "file_id": r[1], "source_id": r[2], "target_id": r[3],
        "relation_type": r[4], "notes": r[5], "source": r[6],
        "llm_run_id": r[7], "llm_rationale": r[8], "annotator": r[9],
        "created_at": str(r[10]), "llm_relation_type": r[11],
        "accepted": (r[12] is not False), "vote_count": r[13], "judge_total": r[14],
    }


@bp.route("/api/relations/<fid>")
def api_relations(fid):
    annotator = (request.args.get("annotator") or "").strip()
    batch = (request.args.get("batch") or "").strip() or None
    con = annot_con()
    if batch is None:
        batch = _latest_batch(con, fid)
    sql = f"SELECT {_REL_COLS} FROM relations WHERE file_id=? AND batch_id IS NOT DISTINCT FROM ?"
    params = [fid, batch]
    if annotator:
        sql += " AND annotator=?"
        params.append(annotator)
    sql += " ORDER BY created_at"
    rows = con.execute(sql, params).fetchall()
    con.close()
    return jsonify([_relation_row(r) for r in rows])


@bp.route("/api/relations", methods=["POST"])
def save_relation():
    b = request.json or {}
    fid = (b.get("file_id") or "").strip()
    src = (b.get("source_id") or "").strip()
    tgt = (b.get("target_id") or "").strip()
    if not fid or not src or not tgt:
        return jsonify({"error": "file_id, source_id and target_id required"}), 400
    if src == tgt:
        return jsonify({"error": "a relation can't connect an entity to itself"}), 400
    annotator = (b.get("annotator") or "unknown").strip()
    con = annot_con()
    batch = (b.get("batch_id") or "").strip() or _latest_batch(con, fid)
    # Both endpoints must be real entities in this batch — shared spans OR this user's own rows.
    have = con.execute(
        "SELECT id FROM extracted_rules WHERE file_id=? AND id IN (?,?)"
        " AND batch_id IS NOT DISTINCT FROM ? AND (owner IS NULL OR owner IS NOT DISTINCT FROM ?)",
        [fid, src, tgt, batch, annotator or None],
    ).fetchall()
    if {r[0] for r in have} != {src, tgt}:
        con.close()
        return jsonify({"error": "source_id and target_id must both be entities in this file"}), 400
    rtype = (b.get("relation_type") or None)       # user's label
    llm_rtype = (b.get("llm_relation_type") or None)  # an LLM's suggested label (if any)
    edge_source = "llm" if (b.get("source") == "llm") else "hand"
    # directed + per-annotator dedupe, keyed by the CREATION-TIME type so the same
    # pair can carry more than one typed relation (e.g. "refinement" and "conflict").
    # Note: a later PATCH of relation_type does NOT change this id (refs stay stable),
    # so two rows could in theory converge to the same effective type — tolerated,
    # since multiple typed edges per pair are intentionally allowed.
    rid = make_id(fid, batch, src, tgt, (rtype or llm_rtype or ""), annotator)
    con.execute(
        "INSERT OR IGNORE INTO relations"
        " (id,file_id,source_id,target_id,relation_type,notes,source,llm_run_id,"
        "  llm_rationale,annotator,llm_relation_type,batch_id)"
        " VALUES (?,?,?,?,?,?,?,NULL,?,?,?,?)",
        [rid, fid, src, tgt, rtype, b.get("notes") or None, edge_source,
         b.get("llm_rationale") or None, annotator or None, llm_rtype, batch],
    )
    if annotator:
        con.execute("INSERT INTO annotators(name) VALUES(?) ON CONFLICT(name) DO NOTHING", [annotator])
    row = con.execute(f"SELECT {_REL_COLS} FROM relations WHERE id=?", [rid]).fetchone()
    con.close()
    return jsonify(_relation_row(row))


@bp.route("/api/relations/<rid>", methods=["PATCH"])
def patch_relation(rid):
    """Update relation_type / notes / endpoints (source_id, target_id) on an edge."""
    b = request.json or {}
    updates, params = [], []
    for k in ("relation_type", "notes", "source_id", "target_id"):
        if k in b:
            updates.append(f"{k}=?")
            params.append(b.get(k) or None)
    if not updates:
        return jsonify({"ok": True})
    params.append(rid)
    con = annot_con()
    con.execute(f"UPDATE relations SET {', '.join(updates)} WHERE id=?", params)
    con.close()
    return jsonify({"ok": True})


@bp.route("/api/relations/<rid>", methods=["DELETE"])
def delete_relation(rid):
    con = annot_con()
    con.execute("DELETE FROM relations WHERE id=?", [rid])
    con.close()
    return jsonify({"ok": True})


@bp.route("/api/relations", methods=["DELETE"])
def delete_relations_bulk():
    """Delete every relation in a file for one annotator (the 'Delete all' button)."""
    fid = (request.args.get("file_id") or "").strip()
    annotator = (request.args.get("annotator") or "").strip()
    if not fid:
        return jsonify({"error": "file_id required"}), 400
    batch = (request.args.get("batch") or "").strip() or None
    con = annot_con()
    if batch is None:
        batch = _latest_batch(con, fid)
    con.execute(
        "DELETE FROM relations WHERE file_id=? AND batch_id IS NOT DISTINCT FROM ?"
        " AND annotator IS NOT DISTINCT FROM ?",
        [fid, batch, annotator or None])
    con.close()
    return jsonify({"ok": True})
