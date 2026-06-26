"""Routes: saved prompts, annotators, app settings."""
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

bp = Blueprint("meta", __name__)


@bp.route("/api/prompts")
def list_prompts():
    con = annot_con()
    rows = con.execute(
        "SELECT id, prompt, label, saved_at FROM saved_prompts ORDER BY saved_at DESC"
    ).fetchall()
    con.close()
    return jsonify([{"id":r[0],"prompt":r[1],"label":r[2],"saved_at":str(r[3])} for r in rows])


@bp.route("/api/prompts", methods=["POST"])
def save_prompt():
    b = request.json or {}
    prompt = (b.get("prompt") or "").strip()
    label  = (b.get("label")  or "").strip() or None
    if not prompt: return jsonify({"error": "prompt required"}), 400
    pid = make_id(prompt, datetime.now(timezone.utc).isoformat())
    con = annot_con()
    con.execute(
        "INSERT INTO saved_prompts(id,prompt,label) VALUES(?,?,?)", [pid, prompt, label]
    )
    con.close()
    return jsonify({"id": pid, "prompt": prompt, "label": label})


@bp.route("/api/prompts/<pid>", methods=["DELETE"])
def delete_prompt(pid):
    con = annot_con()
    con.execute("DELETE FROM saved_prompts WHERE id=?", [pid])
    con.close()
    return jsonify({"ok": True})


@bp.route("/api/annotators")
def list_annotators():
    con = annot_con()
    # union of registered annotators and any that appear on rules
    rows = con.execute("""
        SELECT name FROM annotators
        UNION
        SELECT DISTINCT annotator FROM extracted_rules WHERE annotator IS NOT NULL AND annotator <> ''
        ORDER BY 1
    """).fetchall()
    con.close()
    return jsonify([r[0] for r in rows])


@bp.route("/api/annotators", methods=["POST"])
def create_annotator():
    b = request.json or {}
    name = (b.get("name") or "").strip()
    if not name:
        return jsonify({"error": "name required"}), 400
    con = annot_con()
    con.execute("INSERT INTO annotators(name) VALUES(?) ON CONFLICT(name) DO NOTHING", [name])
    con.close()
    return jsonify({"ok": True, "name": name})


@bp.route("/api/settings")
def get_settings():
    annotator = (request.args.get("annotator") or "").strip()
    con = annot_con()
    rows = con.execute("SELECT key, value FROM app_settings").fetchall()
    con.close()
    allset = {k: v for k, v in rows}
    out = {}
    for k, v in allset.items():
        if "::" in k or k in PROMPT_KEYS:
            continue          # per-annotator overrides + legacy-global prompts: resolved below
        out[k] = v            # global, non-prompt settings (e.g. judge_model)
    if annotator:             # only THIS annotator's customised prompts (else the frontend default wins)
        for pk in PROMPT_KEYS:
            v = allset.get(f"{pk}::{annotator}")
            if v is not None:
                out[pk] = v
    return jsonify(out)


@bp.route("/api/settings", methods=["POST"])
def set_settings():
    b = request.json or {}
    annotator = (b.get("annotator") or "").strip()
    con = annot_con()
    for k, v in b.items():
        if k == "annotator":
            continue
        key = f"{k}::{annotator}" if (k in PROMPT_KEYS and annotator) else k
        con.execute(
            "INSERT INTO app_settings(key,value) VALUES(?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [key, v]
        )
    con.close()
    return jsonify({"ok": True})


@bp.route("/api/settings/<key>", methods=["DELETE"])
def reset_setting(key):
    """Restore a prompt to its built-in default by dropping this annotator's override."""
    annotator = (request.args.get("annotator") or "").strip()
    full = f"{key}::{annotator}" if (key in PROMPT_KEYS and annotator) else key
    con = annot_con()
    con.execute("DELETE FROM app_settings WHERE key=?", [full])
    con.close()
    return jsonify({"ok": True})
