"""Page + asset routes: index shell, vendor bundles, CSS/JS assets, CSV export."""
import os
from flask import Blueprint, request, make_response, send_from_directory

from ..config import *
from ..db import *
from ..pipeline import *
from .. import frontend

bp = Blueprint("pages", __name__)


@bp.route("/")
def index():
    # One inline single-page app; never cache so a refresh always loads current code.
    resp = make_response(frontend.index_html())
    resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    return resp


@bp.route("/assets/app.css")
def assets_css():
    resp = make_response(frontend.app_css())
    resp.headers["Content-Type"] = "text/css; charset=utf-8"
    resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    return resp


@bp.route("/assets/app.js")
def assets_js():
    resp = make_response(send_from_directory(os.path.join(STATIC_DIR, "js"), "app.js"))
    resp.headers["Content-Type"] = "application/javascript; charset=utf-8"
    resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    return resp


@bp.route("/vendor/<path:fn>")
def vendor(fn):
    # Serve the vendored, offline copies of markdown-it + mermaid (the VSCode
    # markdown renderer's engine + diagram support). Large JS bundles are served
    # here rather than inlined into the page so the HTML response stays small.
    resp = make_response(send_from_directory(_VENDOR_DIR, fn))
    resp.headers["Cache-Control"] = "public, max-age=86400"
    return resp


@bp.route("/export")
def export_page():
    annotator = (request.args.get("annotator") or "").strip()
    file_id   = (request.args.get("file_id") or "").strip()   # optional: limit to one file
    acon = annot_con()
    # ── Rules / context entities ─────────────────────────────────────────
    rule_sql = """
        SELECT r.id, r.file_id, r.rule_text, r.kind, r.tag,
               r.line_start, r.line_end, r.char_start, r.char_end,
               r.source, r.extracted_by, r.notes, r.llm_rationale,
               r.annotator, r.created_at, r.context_type,
               r.llm_tag, r.base_tag, r.llm_kind, r.llm_char_start, r.llm_char_end, r.reviewed
        FROM extracted_rules r
    """
    rconds, rparams = [], []
    if annotator: rconds.append("r.annotator=?"); rparams.append(annotator)
    if file_id:   rconds.append("r.file_id=?");   rparams.append(file_id)
    if rconds: rule_sql += " WHERE " + " AND ".join(rconds)
    rule_sql += " ORDER BY r.file_id, COALESCE(r.line_start, 999999), r.created_at"
    rule_rows = acon.execute(rule_sql, rparams).fetchall()

    # ── Relations (directed edges between the entities above) ─────────────
    rel_sql = """
        SELECT e.id, e.file_id, e.source_id, e.target_id,
               e.relation_type, e.llm_relation_type, e.source,
               e.notes, e.llm_rationale, e.annotator, e.created_at
        FROM relations e
    """
    econds, eparams = [], []
    if annotator: econds.append("e.annotator=?"); eparams.append(annotator)
    if file_id:   econds.append("e.file_id=?");   eparams.append(file_id)
    if econds: rel_sql += " WHERE " + " AND ".join(econds)
    rel_sql += " ORDER BY e.file_id, e.created_at"
    rel_rows = acon.execute(rel_sql, eparams).fetchall()

    # ── Per-judge LLM results: every individual judge vote (extract spans, label tags,
    #    relation edges) so the export captures what EACH model decided, not just the aggregate ──
    vote_sql = """
        SELECT v.id, v.file_id, v.annotator, v.mode, v.judge_idx, v.model,
               v.char_start, v.char_end, v.kind, v.rule_id, v.source_id, v.target_id,
               v.value, v.rationale, v.created_at
        FROM judge_votes v
    """
    vconds, vparams = [], []
    if annotator: vconds.append("v.annotator=?"); vparams.append(annotator)
    if file_id:   vconds.append("v.file_id=?");   vparams.append(file_id)
    if vconds: vote_sql += " WHERE " + " AND ".join(vconds)
    vote_sql += " ORDER BY v.file_id, v.mode, v.judge_idx, v.created_at"
    vote_rows = acon.execute(vote_sql, vparams).fetchall()
    acon.close()

    # id → rule_text so a relation row can show its endpoints' text, not just ids
    rule_text_map = {r[0]: r[2] for r in rule_rows}

    sc = sample_con()
    url_map = {}
    fids = list({r[1] for r in rule_rows} | {e[1] for e in rel_rows} | {v[1] for v in vote_rows})
    if fids:
        placeholders = ",".join("?" * len(fids))
        url_map = {row[0]: row[1] for row in sc.execute(
            f"SELECT id, source_url FROM sample WHERE id IN ({placeholders})", fids
        ).fetchall()}
    # NOTE: sample_con() is a cached, shared read-only connection — do NOT close it.

    import csv, io
    blank = lambda v: "" if v is None else v

    # ── Human-vs-LLM provenance (so the export can drive prompt revision) ──
    def _extraction_cols(source, kind, cs, ce, llm_kind, llm_cs, llm_ce):
        """(human_extracted, extraction_edited, llm_kind) — flags where the human
        added a span the LLM missed, or changed the LLM's kind/span."""
        if source == "hand":
            return ("yes", "", "")
        edited = False
        if llm_kind is not None and (kind or "rule") != llm_kind: edited = True
        if llm_cs is not None and (cs != llm_cs or ce != llm_ce):  edited = True
        return ("", "yes" if edited else "", llm_kind or "")
    def _label_cols(kind, tag, llm_tag, base_tag, source, reviewed):
        """(label_changed, llm_tag) — whether the human assigned/changed the tag vs the
        LLM's pick (incl. tagging a rule the LLM left untagged), and the LLM's pick.
        Mirrors the in-app tagBaseline (with the reviewed/hand fallback)."""
        if (kind or "rule") != "rule":
            return ("", "")
        eff_tag = tag if tag in _TAGS else None    # 'NONE' (judges undecided) / NULL → untagged
        if base_tag is not None:
            baseline = None if base_tag == "NONE" else base_tag; has_base = True
        elif llm_tag is not None:
            baseline = llm_tag; has_base = True
        elif reviewed or source == "hand":
            baseline = None; has_base = True
        else:
            baseline = None; has_base = False
        changed = has_base and eff_tag != baseline
        return ("yes" if changed else "", llm_tag or "")

    buf = io.StringIO()
    writer = csv.writer(buf)
    # One flat CSV for both entity types — filter on `record_type` downstream.
    # rule/context rows fill the rule_* columns; relation rows fill the rel_* ones.
    # The trailing human_* / llm_* columns flag where the human diverged from the LLM.
    writer.writerow([
        "record_type","annotator","source_url","source","extracted_by",
        "kind","tag","context_type","rule_text","line_start","line_end","char_start","char_end",
        "relation_type","llm_relation_type","source_rule_text","target_rule_text",
        "user_comment","llm_rationale","id","source_id","target_id","created_at",
        "human_extracted","extraction_edited","llm_kind","label_changed","llm_tag",
        "judge_model","judge_mode","judge_idx","vote_value",   # per-judge LLM result rows
    ])
    for r in rule_rows:
        human_extracted, extraction_edited, ex_llm_kind = _extraction_cols(
            r[9], r[3], r[7], r[8], r[18], r[19], r[20])
        label_changed, ex_llm_tag = _label_cols(r[3], r[4], r[16], r[17], r[9], r[21])
        writer.writerow([
            r[3] or "rule",                                  # record_type (= kind)
            r[13] or "", url_map.get(r[1],""), r[9] or "", r[10] or "",
            r[3] or "rule", r[4] or "", r[15] or "", r[2],   # kind, tag, context_type, rule_text
            blank(r[5]), blank(r[6]), blank(r[7]), blank(r[8]),  # line/char start+end
            "", "", "", "",                                  # relation-only columns
            r[11] or "", r[12] or "",                        # user_comment, llm_rationale
            r[0], "", "",                                    # id, (no source/target)
            str(r[14] or ""),
            human_extracted, extraction_edited, ex_llm_kind, label_changed, ex_llm_tag,
            "", "", "", "",                                  # judge-vote-only columns
        ])
    for e in rel_rows:
        # relation_type (user) vs llm_relation_type already capture human-vs-LLM here;
        # label_changed flags whether the user overrode the LLM's relation type.
        rel_changed = "yes" if (e[4] and e[5] and e[4] != e[5]) else ""
        writer.writerow([
            "relation",
            e[9] or "", url_map.get(e[1],""), e[6] or "", "",   # annotator, url, source(hand/llm), extracted_by
            "", "", "", "",                                  # kind, tag, context_type, rule_text (n/a)
            "", "", "", "",                                  # line/char (n/a)
            e[4] or "", e[5] or "",                          # relation_type (user), llm_relation_type
            rule_text_map.get(e[2], f"(rule {e[2]})"),       # source_rule_text
            rule_text_map.get(e[3], f"(rule {e[3]})"),       # target_rule_text
            e[7] or "", e[8] or "",                          # user_comment (notes), llm_rationale
            e[0], e[2], e[3],                                # id, source_id, target_id
            str(e[10] or ""),
            "", "", "", rel_changed, e[5] or "",             # human_extracted/edited n/a; label_changed=type override; llm_tag←llm_relation_type
            "", "", "", "",                                  # judge-vote-only columns
        ])
    # ── one row per individual judge vote ──
    for v in vote_rows:
        vid, vfid, vann, vmode, vidx, vmodel, vcs, vce, vkind, vrid, vsrc, vtgt, vval, vrat, vcreated = v
        # rule_text shows the referenced rule (label) or stays blank (extract span / relation)
        rtext = rule_text_map.get(vrid, "") if vmode == "label" else ""
        writer.writerow([
            "judge_vote",
            vann or "", url_map.get(vfid, ""), "", "",       # annotator, url, source, extracted_by
            vkind or "", "", "", rtext,                      # kind (extract), tag, context_type, rule_text
            "", "", blank(vcs), blank(vce),                  # line start/end (n/a), char start/end (extract)
            (vval if vmode == "relation" else ""), "",       # relation_type (relation votes), llm_relation_type
            rule_text_map.get(vsrc, "") if vsrc else "",     # source_rule_text (relation)
            rule_text_map.get(vtgt, "") if vtgt else "",     # target_rule_text (relation)
            "", vrat or "",                                  # user_comment, llm_rationale (this judge's reason)
            vid, vsrc or vrid or "", vtgt or "",             # id, source_id (or labeled rule_id), target_id
            str(vcreated or ""),
            "", "", "", "", "",                              # human_*/label_* n/a for a judge vote
            vmodel or "", vmode or "", blank(vidx), vval or "",   # judge_model, judge_mode, judge_idx, vote_value
        ])
    csv_text = buf.getvalue()
    row_count = len(rule_rows)
    rel_count = len(rel_rows)
    vote_count = len(vote_rows)

    # Human-readable scope for the header + a matching download filename.
    if file_id:
        repo = None
        if sc:
            frow = sc.execute("SELECT repo_name FROM sample WHERE id=?", [file_id]).fetchone()
            repo = frow[0] if frow else None
        scope_label = f"current file — {repo or file_id}"
        dl_name = f"rules_{(repo or file_id).replace('/', '_')}.csv"
    else:
        scope_label = "all labeled files"
        dl_name = "rules_export_all.csv"
    if annotator:
        scope_label += f" · annotator: {annotator}"

    html = f"""<!DOCTYPE html>
<html><head><meta charset="utf-8">
<title>Rules &amp; Relations Export</title>
<style>
  body {{ font-family: system-ui, sans-serif; margin: 0; background: #f8f8fc; }}
  .bar {{ display:flex; align-items:center; gap:12px; padding:12px 18px;
          background:#fff; border-bottom:1px solid #e0e0ee; }}
  .bar h2 {{ margin:0; font-size:15px; color:#333; flex:1; }}
  .bar small {{ color:#888; font-size:12px; }}
  button {{ padding:6px 16px; border-radius:20px; border:none; cursor:pointer;
            font-size:13px; font-weight:600; }}
  .dl  {{ background:#6366f1; color:#fff; }}
  .dl:hover {{ background:#4f46e5; }}
  .cp  {{ background:#f0f0f8; color:#4338ca; border:1px solid #c7d2fe; }}
  .cp:hover {{ background:#eef2ff; }}
  textarea {{ display:block; width:100%; height:calc(100vh - 60px);
              border:none; padding:16px 18px; font-family:monospace;
              font-size:12px; line-height:1.5; background:#f8f8fc;
              color:#222; resize:none; box-sizing:border-box; outline:none; }}
</style>
</head><body>
<div class="bar">
  <h2>Rules &amp; Relations Export</h2>
  <small>{scope_label} · {row_count} rule{"s" if row_count!=1 else ""} · {rel_count} relation{"s" if rel_count!=1 else ""} · {vote_count} judge vote{"s" if vote_count!=1 else ""}</small>
  <button class="cp" onclick="copyCSV()">Copy</button>
  <button class="dl" onclick="downloadCSV()">Download CSV</button>
</div>
<textarea id="csv" readonly>{csv_text.replace("&","&amp;").replace("<","&lt;")}</textarea>
<script>
const csv = document.getElementById('csv');
function copyCSV() {{
  csv.select(); document.execCommand('copy');
  const b = document.querySelector('.cp');
  b.textContent = 'Copied!';
  setTimeout(() => b.textContent = 'Copy', 1500);
}}
function downloadCSV() {{
  const a = document.createElement('a');
  a.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv.value);
  a.download = '{dl_name}'; a.click();
}}
csv.addEventListener('focus', () => csv.select());
</script>
</body></html>"""
    return html
