"""Routes: rule CRUD, all-rules, restore (incl. the _rule_row serializer)."""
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

bp = Blueprint("rules", __name__)


def _rule_row(r):
    return {
        "id": r[0], "rule_text": r[1],
        "char_start": r[2], "char_end": r[3],
        "line_start": r[4], "line_end": r[5],
        "source": r[6], "llm_run_id": r[7],
        "notes": r[8], "extracted_by": r[9],
        "created_at": str(r[10]),
        "tag": r[11], "power_type": r[12], "llm_rationale": r[13],
        "annotator": r[14], "kind": r[15] or "rule",
        "context_type": r[16], "reviewed": bool(r[17]),
        # accepted: NULL (legacy / hand) is treated as accepted; only explicit
        # False marks a sub-threshold candidate (currently candidates aren't rows).
        "accepted": (r[18] is not False),
        "vote_count": r[19], "judge_total": r[20],
        "llm_tag": r[21],   # the Label vote's pick, preserved under a human override
        "extract_edited": bool(r[22]),   # retired sticky flag (kept for compatibility)
        # LLM's original extraction — "edited" (red) is computed by comparing kind/span to these.
        "llm_kind": r[23], "llm_char_start": r[24], "llm_char_end": r[25],
        "base_tag": r[26],   # tag baseline for the "Revised" filter ('NONE' = was untagged)
        "action_axis": r[27],   # INTENT / STRATEGY action axis (per-user, deprecated by ambiguity)
        "llm_ambiguity": r[28],   # shared 3-judge MEAN ambiguity score (0-100), LLM rules
        "ambiguity": r[29],   # per-user GOLD ambiguity score (0-100)
    }


@bp.route("/api/all-rules")
def api_all_rules():
    """All extracted rules joined with sample metadata for CSV export."""
    acon = annot_con()
    rows = acon.execute("""
        SELECT r.id, r.file_id, r.rule_text, r.line_start, r.line_end,
               r.source, r.extracted_by, r.notes, r.created_at
        FROM extracted_rules r
        ORDER BY r.file_id, COALESCE(r.line_start, 999999), r.created_at
    """).fetchall()
    acon.close()
    # join source_url from sample.db
    sc = sample_con()
    url_map = {}
    if rows:
        fids = list({r[1] for r in rows})
        placeholders = ",".join("?" * len(fids))
        url_map = {r[0]: r[1] for r in sc.execute(
            f"SELECT id, source_url FROM sample WHERE id IN ({placeholders})", fids
        ).fetchall()}
    # NOTE: sample_con() is a cached, shared read-only connection — do NOT close it.
    return jsonify([{
        "id": r[0], "file_id": r[1],
        "source_url": url_map.get(r[1], ""),
        "rule_text": r[2], "line_start": r[3], "line_end": r[4],
        "source": r[5], "extracted_by": r[6], "notes": r[7], "created_at": str(r[8]),
    } for r in rows])


@bp.route("/api/rules/<fid>")
def api_rules(fid):
    # Shared extraction spans of the chosen batch (owner NULL) + this user's own hand/fork rows,
    # with the user's PER-USER label fields (tag/base_tag/llm_tag/reviewed/context_type/notes)
    # overlaid from rule_labels. batch defaults to the file's latest batch. An optional `threshold`
    # re-aggregates the SHARED extraction from stored votes at that K (per-user VIEW; no LLM).
    annotator = (request.args.get("annotator") or "").strip()
    batch = (request.args.get("batch") or "").strip() or None
    thr_raw = request.args.get("threshold")
    con = annot_con()
    if batch is None:
        batch = _latest_batch(con, fid)
    try: thr = int(thr_raw) if thr_raw not in (None, "") else None
    except Exception: thr = None
    if thr is not None and batch:
        crow = sample_con().execute("SELECT content FROM sample WHERE id=?", [fid]).fetchone()
        content = (crow[0] if crow else "") or ""
        jt = (con.execute("SELECT judge_total FROM batches WHERE batch_id=?", [batch]).fetchone() or [None])[0]
        lab = {r[0]: r for r in con.execute(
            "SELECT rule_id, tag, base_tag, llm_tag, reviewed, context_type, notes FROM rule_labels"
            " WHERE batch_id IS NOT DISTINCT FROM ? AND annotator IS NOT DISTINCT FROM ?",
            [batch, annotator or ""]).fetchall()}
        out = []
        for s in _accepted_spans(con, fid, batch, thr, content):
            l = lab.get(s["id"])
            out.append({
                "id": s["id"], "rule_text": s["rule_text"], "char_start": s["cs"], "char_end": s["ce"],
                "line_start": s["ls"], "line_end": s["le"], "source": "llm", "llm_run_id": batch,
                "notes": (l[6] if l else None), "extracted_by": "judge", "created_at": "",
                "tag": (l[1] if l else None), "power_type": None, "llm_rationale": None,
                "annotator": annotator, "kind": s["kind"], "context_type": (l[5] if l else None),
                "reviewed": bool(l[4]) if l else False, "accepted": True,
                "vote_count": s["vote_count"], "judge_total": jt, "llm_tag": (l[3] if l else None),
                "extract_edited": False, "llm_kind": s["kind"], "llm_char_start": s["cs"], "llm_char_end": s["ce"],
                "base_tag": (l[2] if l else None),
            })
        hrows = con.execute("""
            SELECT er.id, er.rule_text, er.char_start, er.char_end, er.line_start, er.line_end,
                   er.source, er.llm_run_id, rl.notes, er.extracted_by, er.created_at,
                   rl.tag, er.power_type, er.llm_rationale, er.annotator, er.kind, rl.context_type,
                   rl.reviewed, er.accepted, er.vote_count, er.judge_total, rl.llm_tag, er.extract_edited,
                   er.llm_kind, er.llm_char_start, er.llm_char_end, rl.base_tag
            FROM extracted_rules er
            LEFT JOIN rule_labels rl ON rl.batch_id IS NOT DISTINCT FROM er.batch_id
                 AND rl.rule_id = er.id AND rl.annotator IS NOT DISTINCT FROM ?
            WHERE er.file_id=? AND (
                  (er.batch_id IS NOT DISTINCT FROM ? AND er.owner IS NOT DISTINCT FROM ?)
               OR (er.source='hand' AND er.annotator IS NOT DISTINCT FROM ?))
        """, [annotator or "", fid, batch, annotator or None, annotator or None]).fetchall()
        out += [_rule_row(r) for r in hrows]
        con.close()
        out.sort(key=lambda r: (r["line_start"] if r["line_start"] is not None else 999999,
                                r["char_start"] if r["char_start"] is not None else 999999))
        return jsonify(out)
    rows = con.execute("""
        SELECT er.id, er.rule_text, er.char_start, er.char_end, er.line_start, er.line_end,
               er.source, er.llm_run_id, rl.notes, er.extracted_by, er.created_at,
               COALESCE(rl.tag, er.tag), er.power_type, er.llm_rationale, er.annotator, er.kind, rl.context_type,
               rl.reviewed, er.accepted, er.vote_count, er.judge_total, COALESCE(rl.llm_tag, er.llm_tag), er.extract_edited,
               er.llm_kind, er.llm_char_start, er.llm_char_end, rl.base_tag, rl.action_axis,
               er.llm_ambiguity, rl.ambiguity
        FROM extracted_rules er
        LEFT JOIN rule_labels rl ON rl.batch_id IS NOT DISTINCT FROM er.batch_id
             AND rl.rule_id = er.id AND rl.annotator IS NOT DISTINCT FROM ?
        WHERE er.file_id=? AND (
              (er.batch_id IS NOT DISTINCT FROM ? AND (er.owner IS NULL OR er.owner IS NOT DISTINCT FROM ?))
           OR (er.source='hand' AND er.annotator IS NOT DISTINCT FROM ?))
        ORDER BY COALESCE(er.line_start, 999999), COALESCE(er.char_start, 999999), er.created_at
    """, [annotator or "", fid, batch, annotator or None, annotator or None]).fetchall()
    con.close()
    return jsonify([_rule_row(r) for r in rows])


@bp.route("/api/rules", methods=["POST"])
def save_rule():
    b = request.json or {}
    fid       = b.get("file_id","").strip()
    rule_text = b.get("rule_text","").strip()
    if not fid or not rule_text:
        return jsonify({"error": "file_id and rule_text required"}), 400
    annotator = (b.get("annotator") or b.get("extracted_by") or "unknown").strip()
    con = annot_con()
    batch = (b.get("batch_id") or "").strip() or _latest_batch(con, fid)
    # A hand-add is a PER-USER row OWNED by this annotator, tied to the selected batch. Its id is
    # scoped to (batch, annotator, position) so two users / two batches don't collide.
    rid = make_id(fid, batch, "hand", annotator, rule_text, b.get("char_start"), b.get("char_end"))
    by  = b.get("extracted_by") or annotator
    kind = "context" if (b.get("kind") == "context") else "rule"
    # Optional deontic tag at creation time (e.g. ⌘A in Label = add as PROHIBITION) → rule_labels.
    tag = _norm_tag(b.get("tag")) if kind == "rule" else None
    con.execute("""
        INSERT OR IGNORE INTO extracted_rules
            (id,file_id,rule_text,char_start,char_end,line_start,line_end,
             source,llm_run_id,notes,extracted_by,annotator,kind,accepted,batch_id,owner)
        VALUES(?,?,?,?,?,?,?,'hand',NULL,NULL,?,?,?,TRUE,?,?)
    """, [rid, fid, rule_text,
          b.get("char_start"), b.get("char_end"),
          b.get("line_start"), b.get("line_end"), by, annotator, kind, batch, annotator])
    if tag and batch:
        con.execute(
            "INSERT INTO rule_labels(batch_id,rule_id,annotator,tag,updated_at) VALUES (?,?,?,?,now())"
            " ON CONFLICT (batch_id,rule_id,annotator) DO UPDATE SET tag=excluded.tag, updated_at=now()",
            [batch, rid, annotator or "", tag])
    if annotator:
        con.execute("INSERT INTO annotators(name) VALUES(?) ON CONFLICT(name) DO NOTHING", [annotator])
    con.close()
    return jsonify({
        "id": rid, "rule_text": rule_text,
        "char_start": b.get("char_start"), "char_end": b.get("char_end"),
        "line_start": b.get("line_start"), "line_end": b.get("line_end"),
        "source": "hand", "llm_run_id": None, "notes": None,
        "extracted_by": by, "annotator": annotator, "kind": kind,
        "tag": tag, "power_type": None, "llm_rationale": None,
        "context_type": None, "reviewed": False,
        "accepted": True, "vote_count": None, "judge_total": None, "llm_tag": None,
        "extract_edited": False, "llm_kind": None, "llm_char_start": None, "llm_char_end": None,
        "base_tag": None, "action_axis": None, "llm_ambiguity": None, "ambiguity": None,
    })


@bp.route("/api/rules/<rid>", methods=["PATCH"])
def patch_rule(rid):
    """PER-USER label fields (tag/base_tag/llm_tag/reviewed/context_type/notes) → rule_labels
    (UPSERT keyed by batch+rule+annotator; the shared span is never mutated). Extraction fields
    (kind/text/span) update the row in place. Body must include batch_id + annotator for labels."""
    b = request.json or {}
    annotator = (b.get("annotator") or "").strip()
    batch = (b.get("batch_id") or "").strip() or None
    con = annot_con()
    LAB = ("tag", "base_tag", "llm_tag", "reviewed", "context_type", "notes", "action_axis", "ambiguity")
    cols = [k for k in LAB if k in b]
    if cols and batch:
        def _v(k):
            v = b.get(k)
            if k == "reviewed": return bool(v)
            if k == "ambiguity":               # numeric 0-100; 0 is valid, so don't fall through `v or None`
                try: return None if v is None else max(0.0, min(100.0, float(v)))
                except Exception: return None
            return v or None
        upd = ", ".join(f"{k}=excluded.{k}" for k in cols) + ", updated_at=now()"
        con.execute(
            f"INSERT INTO rule_labels(batch_id,rule_id,annotator,{','.join(cols)},updated_at)"
            f" VALUES ({','.join(['?']*(3+len(cols)))},now())"
            f" ON CONFLICT (batch_id,rule_id,annotator) DO UPDATE SET {upd}",
            [batch, rid, annotator or ""] + [_v(k) for k in cols])
    # Extraction fields (span/kind/text) — update the row in place.
    updates, params = [], []
    for k in ("kind", "rule_text", "llm_kind"):
        if k in b: updates.append(f"{k}=?"); params.append(b.get(k) or None)
    for k in ("char_start", "char_end", "line_start", "line_end", "llm_char_start", "llm_char_end"):
        if k in b: updates.append(f"{k}=?"); params.append(b.get(k))
    if updates:
        params.append(rid)
        con.execute(f"UPDATE extracted_rules SET {', '.join(updates)} WHERE id=?", params)
    con.close()
    return jsonify({"ok": True})


@bp.route("/api/rules/<rid>", methods=["DELETE"])
def delete_rule(rid):
    con = annot_con()
    con.execute("DELETE FROM extracted_rules WHERE id=?", [rid])
    # An entity can't be half of an edge once it's gone — drop relations touching it,
    # and any per-user labels recorded against it.
    con.execute("DELETE FROM relations WHERE source_id=? OR target_id=?", [rid, rid])
    con.execute("DELETE FROM rule_labels WHERE rule_id=?", [rid])
    con.close()
    return jsonify({"ok": True})


@bp.route("/api/restore", methods=["POST"])
def restore_items():
    """Re-insert previously-deleted/edited rules and relations VERBATIM (same ids and
    all fields) — powers client-side Undo for deletes (and any full-fidelity revert)."""
    b = request.json or {}
    rules = b.get("rules") or []
    rels  = b.get("relations") or []
    con = annot_con()
    for r in rules:
        con.execute(
            "INSERT OR REPLACE INTO extracted_rules"
            " (id,file_id,rule_text,char_start,char_end,line_start,line_end,source,llm_run_id,notes,"
            "  extracted_by,created_at,tag,power_type,llm_rationale,annotator,kind,context_type,reviewed,"
            "  accepted,vote_count,judge_total,llm_tag,extract_edited,llm_kind,llm_char_start,llm_char_end,base_tag)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,COALESCE(TRY_CAST(? AS TIMESTAMP),now()),?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [r.get("id"), r.get("file_id"), r.get("rule_text"), r.get("char_start"), r.get("char_end"),
             r.get("line_start"), r.get("line_end"), r.get("source"), r.get("llm_run_id"), r.get("notes"),
             r.get("extracted_by"), r.get("created_at"), r.get("tag"), r.get("power_type"),
             r.get("llm_rationale"), r.get("annotator"), r.get("kind"), r.get("context_type"),
             r.get("reviewed"), r.get("accepted"), r.get("vote_count"), r.get("judge_total"), r.get("llm_tag"),
             r.get("extract_edited"), r.get("llm_kind"), r.get("llm_char_start"), r.get("llm_char_end"),
             r.get("base_tag")])
    for e in rels:
        con.execute(
            "INSERT OR REPLACE INTO relations"
            " (id,file_id,source_id,target_id,relation_type,notes,source,llm_run_id,llm_rationale,annotator,"
            "  created_at,llm_relation_type,accepted,vote_count,judge_total)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,COALESCE(TRY_CAST(? AS TIMESTAMP),now()),?,?,?,?)",
            [e.get("id"), e.get("file_id"), e.get("source_id"), e.get("target_id"), e.get("relation_type"),
             e.get("notes"), e.get("source"), e.get("llm_run_id"), e.get("llm_rationale"), e.get("annotator"),
             e.get("created_at"), e.get("llm_relation_type"), e.get("accepted"), e.get("vote_count"), e.get("judge_total")])
    con.close()
    return jsonify({"ok": True, "rules": len(rules), "relations": len(rels)})
