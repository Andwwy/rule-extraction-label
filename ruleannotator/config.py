"""Configuration: paths, environment, and shared domain constants.

The original monolith resolved everything relative to its own file at the repo
root. The code now lives one level down in this package, so BASE_DIR climbs to
the project root that still holds .env, sample.db, annotations.db, vendor/,
templates/ and static/.
"""
import os

BASE_DIR      = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SAMPLE_DB     = os.path.join(BASE_DIR, "sample.db")
ANNOT_DB      = os.path.join(BASE_DIR, "annotations.db")
_VENDOR_DIR   = os.path.join(BASE_DIR, "vendor")
TEMPLATES_DIR = os.path.join(BASE_DIR, "templates")
STATIC_DIR    = os.path.join(BASE_DIR, "static")

PERPLEXITY_CHAT_URL  = "https://api.perplexity.ai/chat/completions"
PERPLEXITY_AGENT_URL = "https://api.perplexity.ai/v1/agent"

# .env loader (same semantics as the monolith: setdefault only, never override).
_env_path = os.path.join(BASE_DIR, ".env")
if os.path.exists(_env_path):
    for _l in open(_env_path):
        _l = _l.strip()
        if _l and not _l.startswith("#") and "=" in _l:
            _k, _v = _l.split("=", 1)
            os.environ.setdefault(_k.strip(), _v.strip())

MOTHERDUCK_TOKEN    = os.environ.get("MOTHERDUCK_TOKEN") or os.environ.get("motherduck_token")
MOTHERDUCK_DATABASE = os.environ.get("MOTHERDUCK_DATABASE", "rules_v2_6_18")
USE_MOTHERDUCK      = bool(MOTHERDUCK_TOKEN)

# --- domain constants (sliced from the monolith) ---
_REL_COLS = ("id, file_id, source_id, target_id, relation_type, notes, source, "
             "llm_run_id, llm_rationale, annotator, created_at, llm_relation_type, "
             "accepted, vote_count, judge_total")
_NO_TEMP_MODELS = set()
_REL_TYPES = ("refinement", "exception", "define", "checkpoint", "conflict", "duplication", "trigger")
_TAGS = ("PROHIBITION", "PRESCRIPTION", "PERMISSION", "PREFERENCE")
PROMPT_KEYS = ("llm_judge_prompt", "llm_relation_prompt",
               "judge_cfg_extract", "judge_cfg_label", "judge_cfg_relation")

__all__ = ['BASE_DIR', 'SAMPLE_DB', 'ANNOT_DB', '_VENDOR_DIR', 'TEMPLATES_DIR', 'STATIC_DIR', 'PERPLEXITY_CHAT_URL', 'PERPLEXITY_AGENT_URL', 'MOTHERDUCK_TOKEN', 'MOTHERDUCK_DATABASE', 'USE_MOTHERDUCK', '_REL_COLS', '_NO_TEMP_MODELS', '_REL_TYPES', '_TAGS', 'PROMPT_KEYS']
