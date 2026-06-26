"""Routes: single-shot LLM extract / relation runs."""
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

bp = Blueprint("llm_routes", __name__)


@bp.route("/api/llm-relations", methods=["POST"])
def run_llm_relations():
    """LLM judge in RELATION mode: propose typed edges between this annotator's
    existing rule/context entities. Stored with source='llm' and the LLM's type in
    llm_relation_type (relation_type/user label stays NULL) so the user can override
    and the LLM-vs-user contrast lights up."""
    b         = request.json or {}
    fid       = (b.get("file_id") or "").strip()
    prompt    = (b.get("prompt") or "").strip()
    model     = (b.get("model") or "gpt-4o-mini").strip()
    annotator = (b.get("annotator") or "").strip()
    if not fid or not prompt:
        return jsonify({"error": "file_id and prompt required"}), 400
    api_key = os.environ.get("PERPLEXITY_API_KEY", "")
    if not api_key:
        return jsonify({"error": "PERPLEXITY_API_KEY not set"}), 400
    sc = sample_con()
    row = sc.execute("SELECT content FROM sample WHERE id=?", [fid]).fetchone()
    if not row:
        return jsonify({"error": "file not found"}), 404
    content = row[0] or ""

    con = annot_con()
    nodes = con.execute(
        "SELECT id, kind, tag, rule_text, line_start FROM extracted_rules"
        " WHERE file_id=? AND annotator IS NOT DISTINCT FROM ?"
        " ORDER BY COALESCE(line_start, 999999), COALESCE(char_start, 999999)",
        [fid, annotator or None],
    ).fetchall()
    if len(nodes) < 2:
        con.close()
        return jsonify({"error": "Need at least 2 rules/context in this file to relate."}), 400

    # Give each entity a short stable label (R1, R2, …) the LLM can reference.
    label_to_id, lines = {}, []
    for i, (nid, kind, tag, text, ls) in enumerate(nodes, 1):
        lab = f"R{i}"; label_to_id[lab] = nid
        kindlab = (kind or "rule") + (f"/{tag}" if tag else "")
        lines.append(f'{lab} [{kindlab}] (line {ls}): {(text or "")[:200].strip()}')
    node_block = "\n".join(lines)

    sys_msg = ("You propose directed relations between the listed entities and return "
               "ONLY a single valid JSON array — no prose, no markdown fences. Each "
               "element uses the exact field schema in the user's instructions.")
    usr_msg = (f"{prompt}\n\nENTITIES in this document (reference them by their R-label):\n"
               f"{node_block}\n\nDocument:\n---\n{content[:25000]}\n---\n\n"
               "Return ONLY a JSON array of relations.")
    try:
        raw = _perplexity_complete(model, sys_msg, usr_msg, api_key, max_out=16000)
    except urllib.error.HTTPError as e:
        con.close(); return jsonify({"error": f"API {e.code}: {e.read().decode()}"}), 502
    except Exception as e:
        con.close(); return jsonify({"error": str(e)}), 502

    edges = _parse_llm_rules(raw)   # generic JSON-array parser (robust to truncation)
    run_id = make_id(fid, prompt, "rel", datetime.now(timezone.utc).isoformat())
    if annotator:
        con.execute("INSERT INTO annotators(name) VALUES(?) ON CONFLICT(name) DO NOTHING", [annotator])
    # A relation judge run replaces this annotator's previous LLM relations for the
    # file (hand relations are kept).
    if b.get("replace_llm"):
        con.execute(
            "DELETE FROM relations WHERE file_id=? AND source='llm'"
            " AND annotator IS NOT DISTINCT FROM ?",
            [fid, annotator or None])

    saved, seen = [], set()
    for e in edges:
        s_lab = str(e.get("source") or e.get("source_id") or "").strip()
        t_lab = str(e.get("target") or e.get("target_id") or "").strip()
        src, tgt = label_to_id.get(s_lab), label_to_id.get(t_lab)
        if not src or not tgt or src == tgt:
            continue
        rtype = (e.get("type") or e.get("relation_type") or "").strip().lower()
        if rtype not in _REL_TYPES:
            # legacy "support (defines/…)" and any "define …" variants → 'define'
            rtype = "define" if rtype.startswith(("support", "define")) else None
        rationale = e.get("rationale") or e.get("llm_rationale")
        rid = make_id(fid, src, tgt, rtype or "", annotator, "llm")
        if rid in seen:
            continue
        seen.add(rid)
        con.execute(
            "INSERT OR IGNORE INTO relations"
            " (id,file_id,source_id,target_id,relation_type,notes,source,llm_run_id,"
            "  llm_rationale,annotator,llm_relation_type)"
            " VALUES (?,?,?,?,NULL,NULL,'llm',?,?,?,?)",
            [rid, fid, src, tgt, run_id, rationale, annotator or None, rtype])
        saved.append({"id": rid, "source_id": src, "target_id": tgt,
                      "relation_type": None, "llm_relation_type": rtype})
    con.close()
    return jsonify({"run_id": run_id, "count": len(saved), "relations": saved, "raw_response": raw})


@bp.route("/api/llm", methods=["POST"])
def run_llm():
    b       = request.json or {}
    fid     = b.get("file_id","").strip()
    prompt  = b.get("prompt","").strip()
    model   = b.get("model","gpt-4o-mini").strip()
    annotator = (b.get("annotator") or "").strip()
    # Which judge pass this is — both extract rules AND context in one go, each
    # item self-labels its `kind`. The pass only differs by provenance/colour:
    #   'llm'    — fresh extraction (blue highlights)
    #   'revise' — refine using THIS annotator's human labels (still blue); needs labels
    pass_source = (b.get("source") or "llm").strip().lower()
    if pass_source not in ("llm", "revise"):
        pass_source = "llm"
    if not fid or not prompt:
        return jsonify({"error": "file_id and prompt required"}), 400
    api_key = os.environ.get("PERPLEXITY_API_KEY","")
    if not api_key:
        return jsonify({"error": "PERPLEXITY_API_KEY not set"}), 400
    sc = sample_con()
    row = sc.execute("SELECT content FROM sample WHERE id=?", [fid]).fetchone()
    if not row: return jsonify({"error": "file not found"}), 404
    content = row[0] or ""

    is_template = "{rule text}" in prompt
    if is_template:
        rule_id = b.get("rule_id", "").strip()
        if not rule_id:
            return jsonify({"error": "Focus a rule before running classification"}), 400
        acon = annot_con()
        rrow = acon.execute(
            "SELECT rule_text, line_start, line_end FROM extracted_rules WHERE id=?", [rule_id]
        ).fetchone()
        acon.close()
        if not rrow:
            return jsonify({"error": "Rule not found"}), 404
        rule_text_val, ls, le = rrow
        lines = content.split("\n")
        ctx_start = max(0, (ls or 1) - 1 - 20)
        ctx_end   = min(len(lines), (le or ls or 1) + 20)
        context_val = "\n".join(lines[ctx_start:ctx_end])
        import re as _re
        filled = prompt.replace("{rule text}", rule_text_val)
        filled = _re.sub(r"\{insert surrounding[^}]*\}", context_val, filled)
        sys_msg = ""
        usr_msg = filled
    else:
        sys_msg = (
            "You extract rules and context spans from the given document and return the "
            "result as a single valid JSON array and nothing else — no prose, no markdown "
            "fences, no trailing commentary. Use exactly the field schema given in the "
            "user's instructions for each array element."
        )
        # Revise feeds the annotator's human labels in as ground truth to refine around.
        human_section = ""
        if pass_source == "revise":
            hcon = annot_con()
            hrows = hcon.execute(
                "SELECT rule_text, kind, tag, line_start, line_end FROM extracted_rules"
                " WHERE file_id=? AND source='hand' AND annotator IS NOT DISTINCT FROM ?"
                " ORDER BY COALESCE(line_start, 999999)",
                [fid, annotator or None],
            ).fetchall()
            hcon.close()
            if not hrows:
                return jsonify({"error": "Revise needs human labels in this file first."}), 400
            labels = [{"rule_text": r[0], "kind": r[1] or "rule", "tag": r[2],
                       "line_start": r[3], "line_end": r[4]} for r in hrows]
            human_section = (
                "\n\nHUMAN LABELS for this document — primary guidance and the source of truth "
                "for what counts as a rule/context and at what granularity. STRONGLY prefer to "
                "keep every one: by default reproduce it with the same quote, kind, and tag, "
                "even if it looks vague, trivial, or incomplete (a short directive like "
                "\"Attempt a real fix\" is still a rule if the human marked it). You MAY leave "
                "out or adjust a human label only when you are confident it is genuinely wrong "
                "or nonsensical — that should be rare, and note why in its rationale. Use these "
                "labels as the bar for finding comparable items the human missed, and add "
                "those too.\n" + json.dumps(labels))
        usr_msg = (
            f"{prompt}{human_section}\n\nFile content:\n---\n{content[:30000]}\n---\n\nReturn ONLY a JSON array."
        )

    # Third-party models (anthropic/*, openai/*) use the Agent API; native Sonar models use Chat API
    use_agent_api = "/" in model
    if use_agent_api:
        # Agent API uses max_output_tokens; raise it so large rule sets aren't
        # truncated mid-JSON (truncation breaks the array parse).
        payload_dict = {"model": model, "input": usr_msg, "max_output_tokens": 32000}
        if sys_msg:
            payload_dict["instructions"] = sys_msg
        payload = json.dumps(payload_dict).encode()
        url = PERPLEXITY_AGENT_URL
    else:
        messages = [{"role": "user", "content": usr_msg}]
        if sys_msg:
            messages.insert(0, {"role": "system", "content": sys_msg})
        payload = json.dumps({
            "model": model, "messages": messages,
            "temperature": 0.1, "max_tokens": 16000,
        }).encode()
        url = PERPLEXITY_CHAT_URL

    req = urllib.request.Request(
        url, data=payload,
        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=600) as resp:
            resp_data = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        return jsonify({"error": f"API {e.code}: {e.read().decode()}"}), 502
    except Exception as e:
        return jsonify({"error": str(e)}), 502

    if use_agent_api:
        try:
            raw = resp_data["output"][0]["content"][0]["text"]
        except (KeyError, IndexError):
            raw = ""
    else:
        raw = resp_data.get("choices",[{}])[0].get("message",{}).get("content","")

    run_id = make_id(fid, prompt, datetime.now(timezone.utc).isoformat())
    con = annot_con()

    if is_template:
        # Classification mode: store raw JSON, attach rationale to the rule
        con.execute(
            "INSERT INTO llm_runs(id,file_id,prompt,model,raw_response,rule_count) VALUES(?,?,?,?,?,?)",
            [run_id, fid, prompt, model, raw, 0]
        )
        rule_id = b.get("rule_id", "").strip()
        if rule_id:
            con.execute(
                "UPDATE extracted_rules SET llm_rationale=? WHERE id=?", [raw, rule_id]
            )
        con.close()
        # Parse classification JSON for the response
        import re as _re2
        try:
            classification = json.loads(raw)
        except Exception:
            m = _re2.search(r"\{.*\}", raw, _re2.DOTALL)
            try:
                classification = json.loads(m.group()) if m else {}
            except Exception:
                classification = {}
        return jsonify({"run_id": run_id, "classification": classification, "raw_response": raw})

    # Extraction mode: parse rules array, save to DB
    extracted = _parse_llm_rules(raw)
    cl = content.lower()
    file_lines = content.split("\n")
    for rule in extracted:
        rt = rule.get("rule_text","")
        # NEVER trust the model's own line/char numbers — LLMs miscount lines (off by
        # one or more). ALWAYS derive position by locating the quoted text in the
        # document; if we can't locate it, leave position null rather than record a
        # wrong guess. Drop whatever the model reported up front.
        rule["char_start"] = rule["char_end"] = None
        rule["line_start"] = rule["line_end"] = None
        if not rt: continue
        loc = _locate_rule(content, cl, rt)
        if loc:
            cs, ce = loc   # don't shadow `b` (the request JSON) used later
            rule["char_start"] = cs
            rule["char_end"]   = ce
            rule["line_start"] = content[:cs].count("\n") + 1
            rule["line_end"]   = content[:ce].count("\n") + 1
        else:
            # Couldn't match the quote exactly — still derive the line from the doc
            # (word-overlap), never from the model. Find the line sharing the most words.
            words = [w for w in re.split(r'\W+', rt.lower()) if len(w) > 3]
            if words:
                best_li, best_score = -1, 0
                for li, line in enumerate(file_lines):
                    ll = line.lower()
                    score = sum(1 for w in words if w in ll)
                    if score > best_score:
                        best_score, best_li = score, li
                if best_li >= 0 and best_score >= max(2, len(words) // 3):
                    rule["line_start"] = best_li + 1
                    rule["line_end"]   = best_li + 1

    if annotator:
        con.execute("INSERT INTO annotators(name) VALUES(?) ON CONFLICT(name) DO NOTHING", [annotator])
    con.execute(
        "INSERT INTO llm_runs(id,file_id,prompt,model,raw_response,rule_count) VALUES(?,?,?,?,?,?)",
        [run_id, fid, prompt, model, raw, len(extracted)]
    )
    # A judge run replaces this annotator's entire MACHINE set for the file (both
    # the blue 'llm' and green 'revise' layers) — extract and revise are alternative
    # machine passes, never stacked. Human ('hand') labels and other annotators are
    # left untouched.
    if b.get("replace_llm"):
        con.execute(
            "DELETE FROM extracted_rules WHERE file_id=? AND source IN ('llm','revise')"
            " AND annotator IS NOT DISTINCT FROM ?",
            [fid, annotator or None]
        )

    def _norm_tag(t):
        t = (t or "").strip().upper()
        return t if t in ("PROHIBITION", "PRESCRIPTION", "PERMISSION", "PREFERENCE") else None

    def _norm_power(tag, pt):
        if tag != "PREFERENCE":
            return None
        pt = (pt or "").strip().lower()
        return pt if pt in ("norm", "strategy") else None

    saved = []
    insert_rows = []   # collected and written in ONE batched statement below —
                       # per-row execute() is a network round-trip each on MotherDuck
    for rule in extracted:
        rt = rule.get("rule_text","").strip()
        if not rt: continue
        eid = make_id(fid, pass_source, annotator, run_id, rt)
        # Each item self-labels its kind; deontic tags apply to rules only.
        kind = "context" if (rule.get("kind") == "context") else "rule"
        tag = _norm_tag(rule.get("tag")) if kind == "rule" else None
        power_type = _norm_power(tag, rule.get("power_type"))
        rationale = rule.get("rationale") or rule.get("llm_rationale")
        insert_rows.append([eid, fid, rt,
              rule.get("char_start"), rule.get("char_end"),
              rule.get("line_start"), rule.get("line_end"),
              pass_source, run_id, model, tag, power_type, rationale, annotator or None, kind])
        saved.append({
            "id": eid, "rule_text": rt,
            "char_start": rule.get("char_start"), "char_end": rule.get("char_end"),
            "line_start": rule.get("line_start"), "line_end": rule.get("line_end"),
            "source": pass_source, "llm_run_id": run_id, "notes": None,
            "extracted_by": model, "annotator": annotator, "kind": kind,
            "tag": tag, "power_type": power_type, "llm_rationale": rationale,
            "context_type": None, "reviewed": False,
        })
    if insert_rows:
        # Single multi-row INSERT = one MotherDuck round-trip instead of N.
        ph = "(?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)"
        flat = [v for row in insert_rows for v in row]
        con.execute(
            "INSERT OR IGNORE INTO extracted_rules"
            " (id,file_id,rule_text,char_start,char_end,line_start,line_end,"
            "  source,llm_run_id,notes,extracted_by,tag,power_type,llm_rationale,annotator,kind)"
            " VALUES " + ",".join([ph] * len(insert_rows)),
            flat,
        )
    con.close()
    return jsonify({"run_id": run_id, "rules": saved, "raw_response": raw})


@bp.route("/api/llm-runs/<run_id>", methods=["DELETE"])
def delete_llm_run(run_id):
    con = annot_con()
    con.execute("DELETE FROM extracted_rules WHERE llm_run_id=?", [run_id])
    con.execute("DELETE FROM llm_runs WHERE id=?", [run_id])
    con.close()
    return jsonify({"ok": True})
