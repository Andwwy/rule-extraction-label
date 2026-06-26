"""Multi-judge Extract / Label / Relation pipeline + durable jobs + consensus."""
import json, re, time, threading, contextlib
import concurrent.futures
from datetime import datetime, timezone
from .config import *
from .db import *
from .llm import *
from .parsing import *


def _median(xs):
    xs = sorted(x for x in xs if x is not None)
    n = len(xs)
    if n == 0: return None
    return xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) // 2


def _overlap_frac(a, b):
    """Reciprocal char-overlap of two [start,end) spans (min of the two ratios)."""
    inter = max(0, min(a[1], b[1]) - max(a[0], b[0]))
    if inter <= 0: return 0.0
    la, lb = a[1] - a[0], b[1] - b[0]
    if la <= 0 or lb <= 0: return 0.0
    return min(inter / la, inter / lb)


def _cluster_spans(spans, thresh_frac=0.5):
    """Single-linkage cluster span proposals of the SAME kind whose char ranges
    reciprocally overlap ≥ thresh_frac. Returns a list of groups (lists of spans)."""
    n = len(spans)
    parent = list(range(n))
    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]; x = parent[x]
        return x
    for i in range(n):
        for j in range(i + 1, n):
            if spans[i].get("kind") != spans[j].get("kind"): continue
            ai = (spans[i]["char_start"], spans[i]["char_end"])
            aj = (spans[j]["char_start"], spans[j]["char_end"])
            if _overlap_frac(ai, aj) >= thresh_frac:
                ra, rb = find(i), find(j)
                if ra != rb: parent[ra] = rb
    groups = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(spans[i])
    return list(groups.values())


class JudgeError(Exception):
    """A user-facing judge failure (bad state / API error) surfaced via the job."""
    def __init__(self, msg, code=400):
        super().__init__(msg); self.msg = msg; self.code = code


def _accepted_spans(con, fid, batch_id, threshold, content):
    """Re-aggregate a batch's STORED extract/revise judge votes into accepted spans at `threshold`
    (≥ that many distinct judges) — a pure recompute from judge_votes, NO LLM. Cluster ids are
    stable (threshold-independent), so per-user labels keyed by rule_id still attach."""
    vrows = con.execute(
        "SELECT judge_idx, char_start, char_end, kind FROM judge_votes"
        " WHERE batch_id IS NOT DISTINCT FROM ? AND mode IN ('extract','revise')"
        "   AND char_start IS NOT NULL AND char_end IS NOT NULL", [batch_id]).fetchall()
    spans = [{"judge_idx": r[0], "char_start": r[1], "char_end": r[2], "kind": r[3]} for r in vrows]
    out = []
    for grp in _cluster_spans(spans):
        nj = len({s["judge_idx"] for s in grp})
        if nj < threshold: continue
        cs, ce = _median([s["char_start"] for s in grp]), _median([s["char_end"] for s in grp])
        rt = content[cs:ce].strip()
        if not rt: continue
        kinds = [s["kind"] for s in grp]
        kind = "context" if kinds.count("context") > kinds.count("rule") else "rule"
        out.append({"id": make_id(fid, batch_id, cs, ce), "cs": cs, "ce": ce, "kind": kind, "rule_text": rt,
                    "ls": content[:cs].count("\n") + 1, "le": content[:ce].count("\n") + 1, "vote_count": nj})
    return out


def _job_cleanup(con):
    """Reap finished+stale jobs (done over 60s ago) and any job quiet past the 30-min
    ceiling. Caller holds _DB_WRITE_LOCK and passes the connection."""
    now = time.time()
    stale = con.execute(
        "SELECT run_id FROM judge_jobs WHERE (done AND updated_ts < ?) OR updated_ts < ?",
        [now - 60, now - 1800]).fetchall()
    ids = [r[0] for r in stale]
    if ids:
        ph = ",".join("?" * len(ids))
        con.execute(f"DELETE FROM judge_job_judges WHERE run_id IN ({ph})", ids)
        con.execute(f"DELETE FROM judge_jobs WHERE run_id IN ({ph})", ids)


def _job_create(run_id, fid, annotator, mode, threshold, judges):
    """Insert a fresh job row + one judge row per judge (all 'running')."""
    now = time.time()
    con = annot_con()
    try:
        with _DB_WRITE_LOCK:
            _job_cleanup(con)
            con.execute("DELETE FROM judge_job_judges WHERE run_id=?", [run_id])
            con.execute("DELETE FROM judge_jobs WHERE run_id=?", [run_id])
            con.execute(
                "INSERT INTO judge_jobs"
                " (run_id,file_id,annotator,mode,threshold,judge_total,done,error,result,created_ts,updated_ts)"
                " VALUES (?,?,?,?,?,?,FALSE,NULL,NULL,?,?)",
                [run_id, fid, annotator or None, mode, threshold, len(judges), now, now])
            if judges:
                ph = ",".join(["(?,?,?,?)"] * len(judges))
                flat = []
                for i, j in enumerate(judges):
                    flat += [run_id, i, j["model"], "running"]
                con.execute("INSERT INTO judge_job_judges(run_id,judge_idx,model,status) VALUES " + ph, flat)
    finally:
        con.close()


def _job_set_status(run_id, idx, status):
    """Mark one judge 'done'/'error' and keep the job fresh so cleanup won't reap it."""
    now = time.time()
    con = annot_con()
    try:
        with _DB_WRITE_LOCK:
            con.execute("UPDATE judge_job_judges SET status=? WHERE run_id=? AND judge_idx=?",
                        [status, run_id, idx])
            con.execute("UPDATE judge_jobs SET updated_ts=? WHERE run_id=?", [now, run_id])
    finally:
        con.close()


def _job_finish(run_id, result=None, error=None):
    """Record the final aggregation result (or error) and mark the job done."""
    now = time.time()
    con = annot_con()
    try:
        with _DB_WRITE_LOCK:
            con.execute("UPDATE judge_jobs SET done=TRUE, result=?, error=?, updated_ts=? WHERE run_id=?",
                        [json.dumps(result) if result is not None else None, error, now, run_id])
    finally:
        con.close()


def _job_get(run_id):
    """Read a job's status (+ result once done), or None if unknown/reaped."""
    con = annot_con()
    try:
        row = con.execute(
            "SELECT mode, threshold, judge_total, done, error, result FROM judge_jobs WHERE run_id=?",
            [run_id]).fetchone()
        if not row:
            return None
        jrows = con.execute(
            "SELECT model, status FROM judge_job_judges WHERE run_id=? ORDER BY judge_idx",
            [run_id]).fetchall()
    finally:
        con.close()
    mode, threshold, judge_total, done, error, result = row
    return {
        "mode": mode, "threshold": threshold, "judge_total": judge_total,
        "judges": [{"model": m, "status": s} for (m, s) in jrows],
        "done": bool(done), "error": error,
        "result": json.loads(result) if (done and result) else None,
    }


def _judge_fanout(judges, sys_msg, usr_msg, api_key, progress_cb=None):
    """Run N judges CONCURRENTLY (one Perplexity call each). Returns a list of
    (judge_idx, model, raw_text, error) preserving judge order. progress_cb(idx,
    status) fires as each judge completes ('done' / 'error') — used for the
    per-judge progress bars on the loading screen."""
    results = [None] * len(judges)
    def work(i):
        model = (judges[i].get("model") or "sonar").strip()
        temp = judges[i].get("temperature")
        try:
            raw = _perplexity_complete(model, sys_msg, usr_msg, api_key, max_out=32000, temperature=temp)
            return i, model, raw, None
        except urllib.error.HTTPError as e:
            return i, model, "", f"API {e.code}: {e.read().decode()[:200]}"
        except Exception as e:
            return i, model, "", str(e)
    # max_workers == judge count (capped) so every judge in a normal panel runs at once.
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(12, max(1, len(judges)))) as ex:
        futs = [ex.submit(work, i) for i in range(len(judges))]
        for fut in concurrent.futures.as_completed(futs):
            i, model, raw, err = fut.result()
            results[i] = (i, model, raw, err)
            if progress_cb:
                try: progress_cb(i, "error" if err else "done")
                except Exception: pass
    return results


def _save_run_and_votes(con, run_id, fid, annotator, mode, threshold, judges, votes, batch_id=None):
    """Persist a judge_runs row + every raw per-judge vote, tagged with batch_id.
    EXTRACT/REVISE runs are kept forever (each is its own shared batch — the history).
    LABEL/RELATION runs are per-user: replace only this (file, batch, mode, annotator).
    batch_id=None → legacy back-compat (replace by file+mode+annotator) so callers not yet
    threaded with a batch don't crash mid-migration."""
    if batch_id is None:
        con.execute("DELETE FROM judge_votes WHERE file_id=? AND mode=? AND annotator IS NOT DISTINCT FROM ?",
                    [fid, mode, annotator or None])
        con.execute("DELETE FROM judge_runs WHERE file_id=? AND mode=? AND annotator IS NOT DISTINCT FROM ?",
                    [fid, mode, annotator or None])
    elif mode in ("label", "relation"):
        con.execute("DELETE FROM judge_votes WHERE file_id=? AND mode=? AND batch_id IS NOT DISTINCT FROM ?"
                    " AND annotator IS NOT DISTINCT FROM ?", [fid, mode, batch_id, annotator or None])
        con.execute("DELETE FROM judge_runs WHERE file_id=? AND mode=? AND batch_id IS NOT DISTINCT FROM ?"
                    " AND annotator IS NOT DISTINCT FROM ?", [fid, mode, batch_id, annotator or None])
    con.execute("INSERT INTO judge_runs(id,file_id,annotator,mode,threshold,judge_total,models,batch_id) VALUES(?,?,?,?,?,?,?,?)",
                [run_id, fid, annotator or None, mode, threshold, len(judges),
                 json.dumps([j.get("model") for j in judges]), batch_id])
    # ONE batched multi-row INSERT instead of a network round-trip per vote — the
    # per-row version made the post-fanout "aggregating" wait take seconds on MotherDuck.
    if votes:
        ph = "(" + ",".join(["?"] * 18) + ")"
        flat = []
        for k, v in enumerate(votes):
            vid = make_id(run_id, v.get("judge_idx"), v.get("rule_id") or "", v.get("source_id") or "",
                          v.get("target_id") or "", v.get("char_start"), v.get("char_end"), v.get("value") or "", k)
            ji = v.get("judge_idx")
            temp = judges[ji].get("temperature") if isinstance(ji, int) and 0 <= ji < len(judges) else None
            flat += [vid, run_id, fid, annotator or None, mode, v.get("judge_idx"), v.get("model"),
                     v.get("char_start"), v.get("char_end"), v.get("kind"), v.get("rule_id"),
                     v.get("source_id"), v.get("target_id"), v.get("value"), v.get("rationale"), batch_id, temp,
                     v.get("score")]
        con.execute(
            "INSERT OR IGNORE INTO judge_votes"
            " (id,run_id,file_id,annotator,mode,judge_idx,model,char_start,char_end,kind,rule_id,source_id,target_id,value,rationale,batch_id,temperature,score)"
            " VALUES " + ",".join([ph] * len(votes)), flat)


def _judge_gate(mode, fid, annotator, batch_id=None, source_batch_id=None):
    """Synchronous pre-flight checks (batch-scoped). Label needs ≥1 shared rule in the batch;
    Relation needs ≥2 entities AND every rule tagged BY THIS USER (per-user rule_labels)."""
    if mode not in ("label", "relation"):
        return None
    con = annot_con()
    rows = con.execute(
        "SELECT er.kind, rl.tag FROM extracted_rules er"
        " LEFT JOIN rule_labels rl ON rl.batch_id IS NOT DISTINCT FROM er.batch_id"
        "   AND rl.rule_id = er.id AND rl.annotator IS NOT DISTINCT FROM ?"
        " WHERE er.file_id=? AND er.batch_id IS NOT DISTINCT FROM ?"
        "   AND (er.owner IS NULL OR er.owner IS NOT DISTINCT FROM ?)"
        "   AND (er.accepted IS NULL OR er.accepted=TRUE)",
        [annotator or "", fid, batch_id, annotator or None]).fetchall()
    con.close()
    rules = [r for r in rows if (r[0] or "rule") == "rule"]
    if mode == "label":
        if not rules:
            return "No rules to label in this batch — run Extract first."
        return None
    # relation — every rule must carry a deontic tag for THIS user ('NONE'/null don't count)
    if len(rows) < 2:
        return "Need at least 2 rules/context in this batch to relate — run Extract first."
    untagged = sum(1 for r in rules if r[1] not in _TAGS)
    if untagged:
        return (f"Tag every rule in Label first — {untagged} rule{'s' if untagged != 1 else ''} "
                "still untagged. (Relations are built from context + tagged rules.)")
    return None


def _run_judge_job(run_id, mode, fid, annotator, prompt, judges, threshold, content, api_key,
                   batch_id=None, source_batch_id=None):
    """Background worker: run the stage's judges (with live per-judge progress),
    aggregate, and stash the result/error on the job for the client to poll."""
    def cb(idx, status):
        # Progress is best-effort: a failed status write must never sink the run.
        try: _job_set_status(run_id, idx, status)
        except Exception: pass
    fn = {"extract": _judge_extract,
          "label": _judge_label, "relation": _judge_relation}[mode]
    try:
        payload = fn(fid, annotator, prompt, judges, threshold, content, api_key, run_id,
                     progress_cb=cb, batch_id=batch_id, source_batch_id=source_batch_id)
        _job_finish(run_id, result=payload)
    except JudgeError as je:
        _job_finish(run_id, error=je.msg)
    except Exception as e:
        _job_finish(run_id, error=str(e))


def _judge_extract(fid, annotator, prompt, judges, threshold, content, api_key, run_id, progress_cb=None, batch_id=None, source_batch_id=None):
    # Deterministic units → each judge classifies EVERY unit as rule / context / none. The request
    # is <prompt> + <numbered units> + <full file>, so judges and humans vote on the SAME fixed units
    # (direct model-vs-human accuracy). Judges reply keyed-compact ({U-id: kind}, rule/context only) —
    # an omitted unit = 'none' = abstain, which lowers that unit's vote count. Keyed form is ~7x
    # cheaper on output than per-unit JSON objects and self-aligning (no positional drift).
    units = _unit_parse(content)
    if not units:
        raise JudgeError("No parseable units in this document.", 400)
    unit_lines = "\n".join(f'U{u["idx"]} [{u["type"]}]: {u["text"][:600].strip()}' for u in units)
    sys_msg = ("You classify pre-segmented document units and return ONLY a single valid JSON object — "
               "no prose, no markdown fences. For each rule/context unit map its U-id to its kind, and "
               "for a rule also its deontic tag and ambiguity score, per the user's instructions.")
    usr_msg = (f"{prompt}\n\nUNITS — classify each by its U-id:\n{unit_lines}\n\n"
               f"FULL FILE, for context:\n---\n{content[:60000]}\n---\n\n"
               'Return ONLY a compact JSON object keyed by U-id. For each unit: a CONTEXT unit -> the '
               'string "context"; a RULE unit -> an object {"t":<TAG>,"a":<AMBIGUITY>} where TAG is one of '
               'PRESCRIPTION, PROHIBITION, PERMISSION, PREFERENCE and AMBIGUITY is an integer 0-100 '
               '(0 = fully specific, maps to one concrete operation / enforceable; 100 = vague aim, tone, '
               'or style, open to many readings). OMIT every unit whose kind is none. No rationale, no '
               'prose, no markdown fences. '
               'Example: {"U1":"context","U7":{"t":"PRESCRIPTION","a":15},"U9":{"t":"PREFERENCE","a":80}}')
    fan = _judge_fanout(judges, sys_msg, usr_msg, api_key, progress_cb)
    errors = [e for (_, _, _, e) in fan if e]
    by_idx = {u["idx"]: u for u in units}
    agg, votes = {}, []
    for idx, model, raw, err in fan:
        if err: continue
        for uidx, info in _parse_unit_map(raw).items():
            u = by_idx.get(uidx)
            if not u: continue
            kind = info["kind"]
            cs, ce = u["char_start"], u["char_end"]
            a = agg.setdefault(uidx, {"rule": 0, "context": 0, "tags": [], "ambs": []})
            a[kind] += 1
            if kind == "rule":
                if info.get("tag"): a["tags"].append(info["tag"])
                if info.get("amb") is not None: a["ambs"].append(info["amb"])
            votes.append({"judge_idx": idx, "model": model, "char_start": cs, "char_end": ce,
                          "kind": kind, "value": (info.get("tag") if kind == "rule" else kind),
                          "score": (info.get("amb") if kind == "rule" else None), "rationale": None})
    if not votes and errors:
        raise JudgeError(errors[0], 502)
    # Per-unit aggregation — no overlap clustering, because the units are fixed and shared.
    accepted, insert_rows = 0, []
    for ci, a in agg.items():
        u = by_idx[ci]; cs, ce = u["char_start"], u["char_end"]
        if a["rule"] >= threshold and a["rule"] >= a["context"]:
            kind, nj = "rule", a["rule"]
        elif a["context"] >= threshold:
            kind, nj = "context", a["context"]
        else:
            continue                              # 'none' consensus / sub-threshold → candidate, not a row
        rt = content[cs:ce].strip()
        if not rt: continue
        ls = content[:cs].count("\n") + 1
        le = content[:ce].count("\n") + 1
        # rule consensus carries a deontic tag (plurality of the rule-voters) + a 3-judge MEAN
        # ambiguity score; context units get neither. No per-unit rationale (keyed-compact).
        maj_tag = max(set(a["tags"]), key=a["tags"].count) if (kind == "rule" and a["tags"]) else None
        mean_amb = round(sum(a["ambs"]) / len(a["ambs"]), 1) if (kind == "rule" and a["ambs"]) else None
        eid = make_id(fid, run_id, cs, ce)   # batch-scoped → distinct across batches
        # store the LLM's original kind/span (llm_kind/llm_char_start/llm_char_end) so a later human
        # EDIT (per-user fork) can be detected by COMPARISON. batch_id=run_id; owner=NULL (shared).
        # tag = llm_tag = shared LLM deontic pick (shows for everyone via COALESCE); llm_ambiguity = mean.
        insert_rows.append([eid, fid, rt, cs, ce, ls, le, "llm", run_id, None, "judge",
                            maj_tag, kind, None, annotator or None, True, nj, len(judges), kind, cs, ce,
                            run_id, None, maj_tag, mean_amb])
        accepted += 1
    con = annot_con()
    try:
        with _atomic(con):
            if annotator:
                con.execute("INSERT INTO annotators(name) VALUES(?) ON CONFLICT(name) DO NOTHING", [annotator])
            # A new Extract run = a NEW SHARED BATCH (batch_id = run_id), kept forever. No archive,
            # no clear — prior batches and every user's labels/relations on them stay intact.
            con.execute("INSERT OR IGNORE INTO batches(batch_id,file_id,mode,creator,threshold,judge_total,models,prompt)"
                        " VALUES (?,?,?,?,?,?,?,?)",
                        [run_id, fid, "extract", annotator or None, threshold, len(judges),
                         json.dumps([j.get("model") for j in judges]), prompt])
            _save_run_and_votes(con, run_id, fid, annotator, "extract", threshold, judges, votes, run_id)
            if insert_rows:
                ph = "(" + ",".join(["?"] * 25) + ")"
                flat = [v for r in insert_rows for v in r]
                con.execute(
                    "INSERT OR IGNORE INTO extracted_rules"
                    " (id,file_id,rule_text,char_start,char_end,line_start,line_end,source,llm_run_id,"
                    "  notes,extracted_by,tag,kind,llm_rationale,annotator,accepted,vote_count,judge_total,"
                    "  llm_kind,llm_char_start,llm_char_end,batch_id,owner,llm_tag,llm_ambiguity)"
                    " VALUES " + ",".join([ph] * len(insert_rows)), flat)
    finally:
        con.close()
    return {"run_id": run_id, "mode": "extract", "accepted": accepted, "batch_id": run_id,
            "judge_total": len(judges), "threshold": threshold, "errors": errors}


def _judge_label(fid, annotator, prompt, judges, threshold, content, api_key, run_id, progress_cb=None, batch_id=None, source_batch_id=None):
    con = annot_con()
    # Targets = the SHARED extraction spans of the selected batch (owner NULL, rule-kind). The judge
    # never touches a user's hand-added rows. Tags are PER-USER and live in rule_labels.
    rows = con.execute(
        "SELECT id, kind, rule_text, line_start FROM extracted_rules"
        " WHERE file_id=? AND batch_id IS NOT DISTINCT FROM ? AND owner IS NULL"
        " AND (accepted IS NULL OR accepted=TRUE) AND COALESCE(kind,'rule')='rule'"
        " ORDER BY COALESCE(line_start,999999), COALESCE(char_start,999999)",
        [fid, batch_id]).fetchall()
    if not rows:
        con.close()
        raise JudgeError("No LLM-extracted rules to label in this batch — run Extract first.")
    # This user's existing per-user labels for the batch — used to PRESERVE human decisions:
    # don't re-label a rule whose tag the user already set/changed.
    seen = {r[0]: (r[1], r[2], r[3]) for r in con.execute(
        "SELECT rule_id, tag, llm_tag, base_tag FROM rule_labels"
        " WHERE batch_id IS NOT DISTINCT FROM ? AND annotator IS NOT DISTINCT FROM ?",
        [batch_id, annotator or ""]).fetchall()}
    def _human_tagged(rid):
        t = seen.get(rid)
        if not t: return False
        tag, llm_tag, base_tag = t
        return base_tag is not None or (llm_tag is not None and tag != llm_tag)
    targets = [r for r in rows if not _human_tagged(r[0])]
    preserved = len(rows) - len(targets)
    if not targets:
        con.close()
        return {"run_id": run_id, "mode": "label", "labeled": 0, "preserved": preserved, "batch_id": batch_id,
                "judge_total": len(judges), "threshold": threshold, "errors": []}
    label_to_id, lines = {}, []
    for i, t in enumerate(targets, 1):
        rid, text, ls = t[0], t[2], t[3]
        lab = f"R{i}"; label_to_id[lab] = rid
        lines.append(f'{lab} (line {ls}): {(text or "")[:200].strip()}')
    node_block = "\n".join(lines)
    sys_msg = ("You assign exactly one deontic tag to each listed rule and return ONLY a valid "
               "JSON array — no prose, no fences. Use exactly the field schema in the user's instructions.")
    usr_msg = (f"{prompt}\n\nRULES to tag (reference each by its R-label):\n{node_block}\n\n"
               f"Document:\n---\n{content[:25000]}\n---\n\nReturn ONLY a JSON array.")
    fan = _judge_fanout(judges, sys_msg, usr_msg, api_key, progress_cb)
    errors = [e for (_, _, _, e) in fan if e]
    votes, tally = [], {}
    for idx, model, raw, err in fan:
        if err: continue
        for item in _parse_llm_rules(raw):
            lab = str(item.get("rule") or item.get("rule_ref") or item.get("ref")
                      or item.get("R") or item.get("id") or "").strip()
            rid = label_to_id.get(lab)
            if not rid: continue
            tag = _norm_tag(item.get("tag") or item.get("value") or item.get("label"))
            rationale = item.get("rationale") or item.get("llm_rationale")
            votes.append({"judge_idx": idx, "model": model, "rule_id": rid,
                          "value": tag, "rationale": rationale})
            if tag:
                tally.setdefault(rid, {}).setdefault(tag, 0)
                tally[rid][tag] += 1
    if not votes and errors:
        con.close(); raise JudgeError(errors[0], 502)
    labeled = 0
    try:
        with _atomic(con):
            if annotator:
                con.execute("INSERT INTO annotators(name) VALUES(?) ON CONFLICT(name) DO NOTHING", [annotator])
            _save_run_and_votes(con, run_id, fid, annotator, "label", threshold, judges, votes, batch_id)
            # Write each rule's tag into rule_labels (PER-USER) — the shared span is NEVER mutated,
            # so its batch_id link is preserved. Clear ≥threshold winner → that tag; else 'NONE'
            # (judges saw it but couldn't agree; displays untagged, distinct from NULL=never labeled).
            for rid in [t[0] for t in targets]:
                counts = tally.get(rid, {})
                best_n = max(counts.values()) if counts else 0
                winners = [t for t, c in counts.items() if c == best_n]
                if len(winners) == 1 and best_n >= threshold:
                    tag, lt = winners[0], winners[0]; labeled += 1
                else:
                    tag, lt = 'NONE', None
                con.execute(
                    "INSERT INTO rule_labels(batch_id,rule_id,annotator,tag,llm_tag,updated_at)"
                    " VALUES (?,?,?,?,?,now())"
                    " ON CONFLICT (batch_id,rule_id,annotator) DO UPDATE SET tag=excluded.tag,"
                    " llm_tag=excluded.llm_tag, updated_at=now()",
                    [batch_id, rid, annotator or "", tag, lt])
    finally:
        con.close()
    return {"run_id": run_id, "mode": "label", "labeled": labeled, "preserved": preserved, "batch_id": batch_id,
            "judge_total": len(judges), "threshold": threshold, "errors": errors}


def _judge_relation(fid, annotator, prompt, judges, threshold, content, api_key, run_id, progress_cb=None, batch_id=None, source_batch_id=None):
    con = annot_con()
    # Nodes = the batch's shared spans (owner NULL) + this user's own hand/fork rows, carrying the
    # user's PER-USER tags (from rule_labels). Relations are per-user, scoped to (batch, annotator).
    nodes = con.execute(
        "SELECT er.id, er.kind, rl.tag, er.rule_text, er.line_start FROM extracted_rules er"
        " LEFT JOIN rule_labels rl ON rl.batch_id IS NOT DISTINCT FROM er.batch_id"
        "   AND rl.rule_id = er.id AND rl.annotator IS NOT DISTINCT FROM ?"
        " WHERE er.file_id=? AND er.batch_id IS NOT DISTINCT FROM ?"
        "   AND (er.owner IS NULL OR er.owner IS NOT DISTINCT FROM ?)"
        "   AND (er.accepted IS NULL OR er.accepted=TRUE)"
        " ORDER BY COALESCE(er.line_start,999999), COALESCE(er.char_start,999999)",
        [annotator or "", fid, batch_id, annotator or None]).fetchall()
    if len(nodes) < 2:
        con.close()
        raise JudgeError("Need at least 2 rules/context in this file to relate.")
    # Present each entity WITH its deontic tag (rules) or CONTEXT, so the judges
    # relate based on both the context spans and the rules' tags.
    label_to_id, lines = {}, []
    for i, (nid, kind, tag, text, ls) in enumerate(nodes, 1):
        lab = f"R{i}"; label_to_id[lab] = nid
        kindlab = "context" if (kind == "context") else ("rule/" + (tag or "UNTAGGED"))
        lines.append(f'{lab} [{kindlab}] (line {ls}): {(text or "")[:200].strip()}')
    node_block = "\n".join(lines)
    # PROJECT CONTEXT — relations must reflect how the rules actually interact in THIS
    # project, not just surface wording. Feed the repo identity so a web-capable judge
    # can consult the real repository when it helps. (Repo metadata lives in `sample`,
    # keyed by the rule's file_id.)
    proj = ""
    try:
        mrow = sample_con().execute(
            "SELECT repo_name, source_url, file_type FROM sample WHERE id=?", [fid]).fetchone()
    except Exception:
        mrow = None
    if mrow:
        repo, url, ftype = mrow[0], mrow[1], mrow[2]
        bits = []
        if repo:  bits.append(f"repository **{repo}**")
        if ftype: bits.append(f"config file type `{ftype}`")
        proj = ("\n\nPROJECT CONTEXT — these rules come from the " + (", ".join(bits) or "project")
                + (f" (source: {url})" if url else "") + ". Ground every relation in what THIS project "
                "actually is and how its rules interact in practice — not just surface textual similarity. "
                "If it would help and you are able to, consult the actual repository"
                + (f" at {url}" if url else "") + " (its README, structure, and related files) to understand "
                "the project's purpose before deciding how the rules relate.")
    sys_msg = ("You propose directed relations between the listed entities and return ONLY a single "
               "valid JSON array — no prose, no fences. Use exactly the field schema in the user's instructions. "
               "Judge relations by the project's real semantics, not just wording; consult the repository when useful.")
    usr_msg = (f"{prompt}{proj}\n\nENTITIES in this document — each is either a CONTEXT span or a rule with its "
               f"deontic tag (PROHIBITION/PRESCRIPTION/PERMISSION/PREFERENCE). Use BOTH the tags and the "
               f"context when deciding how they relate. Reference them by their R-label:\n{node_block}\n\n"
               f"Document:\n---\n{content[:25000]}\n---\n\nReturn ONLY a JSON array of relations.")
    fan = _judge_fanout(judges, sys_msg, usr_msg, api_key, progress_cb)
    errors = [e for (_, _, _, e) in fan if e]
    # Tally agreement on the (source, target, TYPE) — a judge counts toward an edge
    # only for the type it actually voted, so the acceptance threshold and the stored
    # vote_count reflect agreement on the relation TYPE, not just "some edge here".
    # One judge's first vote for a given (pair, type) is what counts (no double-count).
    votes = []
    edge_type_judges = {}    # (src,tgt,type) -> set(judge_idx)
    edge_type_rat = {}       # (src,tgt,type) -> a representative rationale
    for idx, model, raw, err in fan:
        if err: continue
        for e in _parse_llm_rules(raw):
            s_lab = str(e.get("source") or e.get("source_id") or "").strip()
            t_lab = str(e.get("target") or e.get("target_id") or "").strip()
            src, tgt = label_to_id.get(s_lab), label_to_id.get(t_lab)
            if not src or not tgt or src == tgt: continue
            rtype = (e.get("type") or e.get("relation_type") or "").strip().lower()
            if rtype not in _REL_TYPES:
                rtype = "define" if rtype.startswith(("support", "define")) else None
            rationale = e.get("rationale") or e.get("llm_rationale")
            votes.append({"judge_idx": idx, "model": model, "source_id": src, "target_id": tgt,
                          "value": rtype, "rationale": rationale})
            if rtype:   # only typed votes contribute to an acceptable edge
                edge_type_judges.setdefault((src, tgt, rtype), set()).add(idx)
                if rationale and (src, tgt, rtype) not in edge_type_rat:
                    edge_type_rat[(src, tgt, rtype)] = rationale
    if not votes and errors:
        con.close(); raise JudgeError(errors[0], 502)
    # Per ordered pair, pick the type with the most distinct-judge support (plurality);
    # accept ONE majority edge per pair when that winning type reaches the threshold.
    pair_best = {}           # (src,tgt) -> (type, n_judges, rationale)
    for (src, tgt, rtype), jset in edge_type_judges.items():
        n = len(jset)
        cur = pair_best.get((src, tgt))
        if cur is None or n > cur[1]:
            pair_best[(src, tgt)] = (rtype, n, edge_type_rat.get((src, tgt, rtype)))
    accepted = 0
    try:
        with _atomic(con):
            if annotator:
                con.execute("INSERT INTO annotators(name) VALUES(?) ON CONFLICT(name) DO NOTHING", [annotator])
            _save_run_and_votes(con, run_id, fid, annotator, "relation", threshold, judges, votes, batch_id)
            con.execute("DELETE FROM relations WHERE file_id=? AND batch_id IS NOT DISTINCT FROM ?"
                        " AND source='llm' AND annotator IS NOT DISTINCT FROM ?",
                        [fid, batch_id, annotator or None])
            for (src, tgt), (rtype, nj, rat) in pair_best.items():
                if nj < threshold: continue          # winning type didn't reach agreement
                rid = make_id(fid, batch_id, src, tgt, "llm", annotator)   # one majority llm edge per pair
                con.execute(
                    "INSERT OR IGNORE INTO relations"
                    " (id,file_id,source_id,target_id,relation_type,notes,source,llm_run_id,llm_rationale,"
                    "  annotator,llm_relation_type,accepted,vote_count,judge_total,batch_id)"
                    " VALUES (?,?,?,?,NULL,NULL,'llm',?,?,?,?,TRUE,?,?,?)",
                    [rid, fid, src, tgt, run_id, rat, annotator or None, rtype, nj, len(judges), batch_id])
                accepted += 1
    finally:
        con.close()
    return {"run_id": run_id, "mode": "relation", "accepted": accepted, "batch_id": batch_id,
            "judge_total": len(judges), "threshold": threshold, "errors": errors}

__all__ = ['_median', '_overlap_frac', '_cluster_spans', 'JudgeError', '_accepted_spans', '_job_cleanup', '_job_create', '_job_set_status', '_job_finish', '_job_get', '_judge_fanout', '_save_run_and_votes', '_judge_gate', '_run_judge_job', '_judge_extract', '_judge_label', '_judge_relation']
