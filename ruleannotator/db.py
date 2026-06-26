"""Database connections + schema (MotherDuck cloud, or local DuckDB fallback)."""
import os, hashlib, threading, contextlib
import duckdb
from .config import *


def _ensure_schema(con):
    con.execute("""
        CREATE TABLE IF NOT EXISTS extracted_rules (
            id           VARCHAR PRIMARY KEY,
            file_id      VARCHAR NOT NULL,
            rule_text    TEXT    NOT NULL,
            char_start   INTEGER,
            char_end     INTEGER,
            line_start   INTEGER,
            line_end     INTEGER,
            source       VARCHAR NOT NULL,
            llm_run_id   VARCHAR,
            notes        VARCHAR,
            extracted_by VARCHAR,
            created_at   TIMESTAMP DEFAULT now()
        )
    """)
    # notes == user "Comment" in the inspector;
    # annotator == which person owns this labeling (hand rules AND the LLM runs they triggered)
    # kind == 'rule' (a directive — gets a deontic tag) or 'context' (background, no tag)
    # context_type == sub-type of a 'context' node: 'condition' | 'reference' |
    # 'definition' (NULL for rules and for unclassified context).
    # accepted   == passed an Extract multi-judge vote (solid highlight) — always
    #               true for hand rules; candidate (sub-threshold) spans are NOT rows.
    # vote_count == # distinct judges that backed this item (ring numerator)
    # judge_total== # judges in the run that produced it (ring denominator)
    # tag        == the EFFECTIVE deontic tag (a human edit overrides the LLM's pick).
    # llm_tag     == the tag the Label vote decided, preserved so a human change can be
    #               contrasted/reverted. "Revised" = llm_tag set AND tag != llm_tag.
    # llm_kind / llm_char_start / llm_char_end == the LLM's ORIGINAL extraction (kind
    #   + span) for an accepted item. "Edited" (shown red in Extract) is COMPUTED by
    #   comparing the current kind/span to these — so changing back to the original
    #   reverts the colour to green. (extract_edited is a retired sticky flag, kept as a
    #   harmless column so older rows/queries don't break.)
    _ER_EXTRA_COLS = ("notes VARCHAR", "extracted_by VARCHAR",
                "tag VARCHAR", "power_type VARCHAR", "llm_rationale TEXT",
                "annotator VARCHAR", "kind VARCHAR", "context_type VARCHAR",
                "reviewed BOOLEAN",   # set when a human edits an LLM-extracted item's tag/kind/context
                "accepted BOOLEAN", "vote_count INTEGER", "judge_total INTEGER",
                "llm_tag VARCHAR", "extract_edited BOOLEAN",
                "llm_kind VARCHAR", "llm_char_start INTEGER", "llm_char_end INTEGER",
                # base_tag == the deontic tag BEFORE the human first changed it (captured
                # lazily on the first tag edit; the sentinel 'NONE' = baselined-as-untagged,
                # NULL = never edited). "Revised" = current tag differs from this baseline.
                "base_tag VARCHAR",
                "llm_ambiguity DOUBLE")   # shared 3-judge MEAN ambiguity score (0-100) for an LLM rule
    for col in _ER_EXTRA_COLS:
        try: con.execute(f"ALTER TABLE extracted_rules ADD COLUMN {col}")
        except Exception: pass
    # ── Round archive ────────────────────────────────────────────────────────
    # Each Extract run starts a fresh ROUND. The previous round's rules (BOTH machine and
    # hand) are COPIED here and then cleared from the live table, so the live table always
    # holds ONLY the current round (that's what every view/query reads) while past rounds
    # are retained for later analysis. No PRIMARY KEY: the same span id can recur across
    # rounds, so duplicates are expected and distinguished by archive_run_id (the Extract
    # run that triggered the archiving) + archived_at.
    con.execute("CREATE TABLE IF NOT EXISTS rules_archive AS "
                "SELECT *, CAST(NULL AS TIMESTAMP) AS archived_at, CAST(NULL AS VARCHAR) AS archive_run_id "
                "FROM extracted_rules WHERE 1=0")
    for col in _ER_EXTRA_COLS:   # keep archive in sync with any future extracted_rules columns
        try: con.execute(f"ALTER TABLE rules_archive ADD COLUMN {col}")
        except Exception: pass
    con.execute("CREATE TABLE IF NOT EXISTS annotators (name VARCHAR PRIMARY KEY, created_at TIMESTAMP DEFAULT now())")
    con.execute("CREATE TABLE IF NOT EXISTS app_settings (key VARCHAR PRIMARY KEY, value TEXT)")
    con.execute("""
        CREATE TABLE IF NOT EXISTS llm_runs (
            id VARCHAR PRIMARY KEY, file_id VARCHAR NOT NULL, prompt TEXT, model VARCHAR,
            raw_response TEXT, rule_count INTEGER DEFAULT 0, created_at TIMESTAMP DEFAULT now()
        )
    """)
    con.execute("CREATE TABLE IF NOT EXISTS saved_prompts (id VARCHAR PRIMARY KEY, prompt TEXT NOT NULL, label VARCHAR, saved_at TIMESTAMP DEFAULT now())")
    # One free-text comment per (file, annotator) — the file-level "Comment" panel.
    con.execute("""
        CREATE TABLE IF NOT EXISTS file_comments (
            file_id    VARCHAR NOT NULL,
            annotator  VARCHAR NOT NULL,
            comment    TEXT,
            updated_at TIMESTAMP DEFAULT now(),
            PRIMARY KEY (file_id, annotator)
        )
    """)
    # A relation is a DIRECTED, one-to-one edge between two entities in
    # extracted_rules (each a 'rule' or 'context' — relations are NOT a `kind`,
    # they connect kinds). source_id → target_id is one-way; the PK dedupes an
    # identical edge per annotator. Per-annotator isolation mirrors extracted_rules.
    con.execute("""
        CREATE TABLE IF NOT EXISTS relations (
            id            VARCHAR PRIMARY KEY,
            file_id       VARCHAR NOT NULL,
            source_id     VARCHAR NOT NULL,
            target_id     VARCHAR NOT NULL,
            relation_type VARCHAR,
            notes         VARCHAR,
            source        VARCHAR DEFAULT 'hand',
            llm_run_id    VARCHAR,
            llm_rationale TEXT,
            annotator     VARCHAR,
            created_at    TIMESTAMP DEFAULT now()
        )
    """)
    # relation_type holds the USER's edge label; llm_relation_type preserves the
    # label an LLM originally suggested for the same edge, so the two can be
    # contrasted. Effective/displayed label = relation_type (user) ?? llm_relation_type.
    try: con.execute("ALTER TABLE relations ADD COLUMN llm_relation_type VARCHAR")
    except Exception: pass
    # accepted/vote_count/judge_total mirror extracted_rules — set when a relation
    # passes the multi-judge Relation vote (hand relations: accepted, null counts).
    _REL_EXTRA_COLS = ("llm_relation_type VARCHAR", "accepted BOOLEAN", "vote_count INTEGER", "judge_total INTEGER")
    for col in ("accepted BOOLEAN", "vote_count INTEGER", "judge_total INTEGER"):
        try: con.execute(f"ALTER TABLE relations ADD COLUMN {col}")
        except Exception: pass
    # Relations belong to a round too — archived together with that round's rules.
    con.execute("CREATE TABLE IF NOT EXISTS relations_archive AS "
                "SELECT *, CAST(NULL AS TIMESTAMP) AS archived_at, CAST(NULL AS VARCHAR) AS archive_run_id "
                "FROM relations WHERE 1=0")
    for col in _REL_EXTRA_COLS:   # keep archive in sync with any future relations columns
        try: con.execute(f"ALTER TABLE relations_archive ADD COLUMN {col}")
        except Exception: pass
    # ── Multi-judge voting ──────────────────────────────────────────────────
    # judge_runs: one row per Extract/Label/Relation multi-judge pass.
    # judge_votes: every individual judge output (powers the vote rings, the
    #   inspection panel, and the Extract candidate/light highlights).
    con.execute("""
        CREATE TABLE IF NOT EXISTS judge_runs (
            id VARCHAR PRIMARY KEY, file_id VARCHAR NOT NULL, annotator VARCHAR,
            mode VARCHAR NOT NULL, threshold INTEGER, judge_total INTEGER,
            models TEXT, created_at TIMESTAMP DEFAULT now()
        )
    """)
    con.execute("""
        CREATE TABLE IF NOT EXISTS judge_votes (
            id VARCHAR PRIMARY KEY, run_id VARCHAR NOT NULL, file_id VARCHAR NOT NULL,
            annotator VARCHAR, mode VARCHAR NOT NULL,
            judge_idx INTEGER, model VARCHAR,
            char_start INTEGER, char_end INTEGER, kind VARCHAR,
            rule_id VARCHAR, source_id VARCHAR, target_id VARCHAR,
            value VARCHAR, rationale TEXT, created_at TIMESTAMP DEFAULT now()
        )
    """)
    # judge_jobs / judge_job_judges: DURABLE in-flight job state for the loading
    # UI's per-judge progress polling. Replaces a former in-process dict, so progress
    # survives a server restart, is visible across workers, and a run that committed
    # stays recoverable. One judge_job_judges row per judge → a status update is a
    # single-row write (no read-modify-write). updated_ts is epoch seconds (mirrors
    # the old in-memory `ts`), used only for reaping stale rows.
    con.execute("""
        CREATE TABLE IF NOT EXISTS judge_jobs (
            run_id VARCHAR PRIMARY KEY, file_id VARCHAR, annotator VARCHAR,
            mode VARCHAR, threshold INTEGER, judge_total INTEGER,
            done BOOLEAN DEFAULT FALSE, error TEXT, result TEXT,
            created_ts DOUBLE, updated_ts DOUBLE,
            created_at TIMESTAMP DEFAULT now()
        )
    """)
    con.execute("""
        CREATE TABLE IF NOT EXISTS judge_job_judges (
            run_id VARCHAR NOT NULL, judge_idx INTEGER NOT NULL,
            model VARCHAR, status VARCHAR DEFAULT 'running',
            PRIMARY KEY (run_id, judge_idx)
        )
    """)
    # ── Shared extraction batches + per-user label layer ─────────────────────
    # A BATCH is one Extract/Revise run, SHARED across all users and kept forever (the
    # run history). Its rules (source 'llm'/'revise', owner NULL) are the shared
    # extraction. LABELS/RELATIONS are PER-USER, scoped to (batch, annotator): tags live
    # in `rule_labels`; relations carry batch_id + annotator. Hand-adds / span edits are
    # per-user rows (`owner` set) tied to a batch. This SUPERSEDES the rules_archive /
    # relations_archive "rounds" model, which is now write-frozen (kept only to preserve
    # any rows already archived).
    con.execute("""
        CREATE TABLE IF NOT EXISTS batches (
            batch_id VARCHAR PRIMARY KEY, file_id VARCHAR NOT NULL,
            mode VARCHAR, creator VARCHAR,
            threshold INTEGER, judge_total INTEGER, models TEXT, prompt TEXT,
            created_at TIMESTAMP DEFAULT now()
        )
    """)
    con.execute("""
        CREATE TABLE IF NOT EXISTS rule_labels (
            batch_id VARCHAR NOT NULL, rule_id VARCHAR NOT NULL, annotator VARCHAR NOT NULL,
            tag VARCHAR, base_tag VARCHAR, llm_tag VARCHAR, reviewed BOOLEAN,
            context_type VARCHAR, notes VARCHAR, action_axis VARCHAR, updated_at TIMESTAMP DEFAULT now(),
            PRIMARY KEY (batch_id, rule_id, annotator)
        )
    """)
    # batch_id links each rule to its shared extraction batch (STABLE — never overwritten
    # by Label, unlike the legacy llm_run_id). owner = the annotator who owns a per-user
    # hand-add / fork row (NULL = shared LLM/revise span). The per-user columns on
    # extracted_rules (tag/base_tag/llm_tag/reviewed/context_type/notes) are now IGNORED
    # for shared rows — `rule_labels` is authoritative.
    for col in ("batch_id VARCHAR", "owner VARCHAR"):
        try: con.execute(f"ALTER TABLE extracted_rules ADD COLUMN {col}")
        except Exception: pass
    try: con.execute("ALTER TABLE rule_labels ADD COLUMN action_axis VARCHAR")   # INTENT/STRATEGY action axis (per-user, deprecated by ambiguity)
    except Exception: pass
    try: con.execute("ALTER TABLE rule_labels ADD COLUMN ambiguity DOUBLE")   # per-user GOLD ambiguity score 0-100
    except Exception: pass
    try: con.execute("ALTER TABLE judge_votes ADD COLUMN score DOUBLE")   # per-judge ambiguity score 0-100 (rules only)
    except Exception: pass
    for tbl in ("relations", "judge_runs", "judge_votes"):
        try: con.execute(f"ALTER TABLE {tbl} ADD COLUMN batch_id VARCHAR")
        except Exception: pass
    # per-judge sampling temperature, captured per vote (NULL for legacy runs predating this)
    try: con.execute("ALTER TABLE judge_votes ADD COLUMN temperature DOUBLE")
    except Exception: pass


def _md_connect(target):
    # On Render, point DuckDB's extension/home dir at the writable /tmp so the
    # MotherDuck extension can auto-install regardless of the home-dir setup.
    cfg = {"home_directory": "/tmp"} if os.environ.get("RENDER") else {}
    return duckdb.connect(target, config=cfg)


_annot_base = None          # cached MotherDuck session (one network connection)


_md_lock = threading.Lock()  # guards the lazy session init against concurrent requests


def _md_base():
    """Open once and cache the single MotherDuck session. Both the annotation
    tables AND the `sample` source documents live in this one cloud database, so
    nothing DB-related needs to ship in git for the Render deploy.

    The init is lock-guarded: a fresh page load fires several requests at once
    (threaded dev server / gunicorn --threads), and without the lock they'd race
    on session creation and some would come back empty."""
    global _annot_base
    if _annot_base is None:
        with _md_lock:
            if _annot_base is None:   # double-checked: another thread may have won
                boot = _md_connect(f"md:?motherduck_token={MOTHERDUCK_TOKEN}")
                boot.execute(f"CREATE DATABASE IF NOT EXISTS {MOTHERDUCK_DATABASE}")
                boot.close()
                base = _md_connect(f"md:{MOTHERDUCK_DATABASE}?motherduck_token={MOTHERDUCK_TOKEN}")
                _ensure_schema(base)
                _annot_base = base
    return _annot_base


def annot_con():
    """Return an annotations connection. Route code uses it then calls .close().
    - Local: a fresh per-request connection to annotations.db (cheap, thread-safe).
    - MotherDuck: a per-request cursor over one cached cloud session; .close()
      then closes only the cursor, keeping the (expensive) session alive."""
    if USE_MOTHERDUCK:
        return _md_base().cursor()
    con = duckdb.connect(ANNOT_DB)
    _ensure_schema(con)
    return con


_sample_ro = None


def sample_con():
    """Read-only handle to the `sample` source documents — callers need NOT close it.
    - MotherDuck: a FRESH cursor over the shared cloud session per call. A cursor is
      duckdb's thread-safe unit, so each request gets its own (a single shared cursor
      would race across threads and return empty). The `sample` table lives in the
      same MotherDuck database; load it with upload_sample_to_motherduck.py.
    - Local: a cached read-only connection to sample.db."""
    global _sample_ro
    if USE_MOTHERDUCK:
        return _md_base().cursor()
    if _sample_ro is None and os.path.exists(SAMPLE_DB):
        _sample_ro = duckdb.connect(SAMPLE_DB, read_only=True)
    return _sample_ro


def make_id(*parts):
    return hashlib.sha256(":".join(str(p) for p in parts).encode()).hexdigest()[:16]


def _latest_batch(con, fid):
    r = con.execute("SELECT batch_id FROM batches WHERE file_id=? ORDER BY created_at DESC LIMIT 1",
                    [fid]).fetchone()
    return r[0] if r else None


_DB_WRITE_LOCK = threading.Lock()


@contextlib.contextmanager
def _atomic(con):
    """Run a judge save under the write lock inside one transaction (commit on
    success, rollback on error) so it's atomic to other cursors on the session.
    Hold this ONLY around DB writes — never around the slow LLM fan-out."""
    with _DB_WRITE_LOCK:
        con.execute("BEGIN TRANSACTION")
        try:
            yield
            con.execute("COMMIT")
        except Exception:
            try: con.execute("ROLLBACK")
            except Exception: pass
            raise

__all__ = ['_ensure_schema', '_md_connect', '_annot_base', '_md_lock', '_md_base', 'annot_con', '_sample_ro', 'sample_con', 'make_id', '_latest_batch', '_DB_WRITE_LOCK', '_atomic']
