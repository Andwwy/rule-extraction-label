# Architecture

How the Rule Annotator is structured and why. For *what it does* and *how to run/deploy* it,
see [README.md](README.md); for the annotation **data model** see [SPEC.md](SPEC.md). This
document is for developers navigating or changing the code.

## Context

The app was a single 7,793-line `annotate.py` that mixed the Flask backend, the data layer,
the LLM pipeline, and a ~5,100-line inline HTML/CSS/JS frontend. It was split — without changing
behaviour — into a layered package plus separate frontend assets, so each concern can be found
and changed in isolation.

The split is **byte-for-byte**: every function/class body was relocated verbatim; only import
headers, blueprint wiring, and the `index`/asset routes were authored fresh. Root
[`annotate.py`](annotate.py) is now a thin shim that exposes `app`, so `gunicorn annotate:app`
and `python annotate.py` work unchanged.

## Layered design

The package is a strict dependency DAG — lower layers never import higher ones, so there are no
import cycles and any module can be read top-to-bottom.

```mermaid
graph TD
    entry["annotate.py<br/>(entrypoint)"] --> webapp["webapp.py<br/>create_app()"]
    webapp --> routes["routes/*<br/>(8 blueprints)"]
    routes --> pipeline["pipeline.py"]
    routes --> llm["llm.py"]
    routes --> parsing["parsing.py"]
    routes --> db["db.py"]
    routes --> frontend["frontend.py"]
    pipeline --> db
    pipeline --> llm
    pipeline --> parsing
    pipeline --> config["config.py<br/>(leaf)"]
    db --> config
    llm --> config
    parsing --> config
    frontend --> config
```

(`routes/*` = the eight blueprints below; only `pages` reaches `frontend`, and `pages` doesn't
import `llm`/`parsing` — the arrows show the layer's overall dependencies.)

| Layer | Module(s) | Responsibility | Depends on |
|---|---|---|---|
| Config | [`config.py`](ruleannotator/config.py) | Paths, `.env` loading, MotherDuck flags, domain constants (`_TAGS`, `_REL_TYPES`, `_REL_COLS`, `PROMPT_KEYS`) | — (stdlib only) |
| Data | [`db.py`](ruleannotator/db.py) | DuckDB / MotherDuck connections, schema bootstrap, `make_id`, the write lock, `_atomic` | config |
| | [`parsing.py`](ruleannotator/parsing.py) | Markdown unit segmentation (`_unit_parse`), tag normalisation (`_norm_tag`), robust LLM-JSON recovery (`_parse_llm_rules`) | config |
| | [`llm.py`](ruleannotator/llm.py) | Perplexity client (`_perplexity_complete`, Sonar chat + Agent API) | config |
| Domain | [`pipeline.py`](ruleannotator/pipeline.py) | Multi-judge Extract/Label/Relation engine, durable jobs, fan-out, span clustering & consensus | config, db, llm, parsing |
| Web | [`routes/`](ruleannotator/routes) | HTTP handlers, grouped into blueprints | all of the above |
| | [`frontend.py`](ruleannotator/frontend.py) | Loads `index.html`; serves `app.css` with the VSCode vendor stylesheet scoped + injected | config |
| | [`webapp.py`](ruleannotator/webapp.py) | `create_app()` — builds the Flask app, registers every blueprint | routes |

### How modules talk to each other

Lower modules declare an explicit `__all__` and consumers pull names in with `from .db import *`,
`from .pipeline import *`, etc. This keeps the relocated call sites identical to the monolith
(`annot_con(...)`, `_perplexity_complete(...)`) while still being a real package. `__all__`
includes the underscore-prefixed helpers on purpose, since `import *` would otherwise skip them.

## HTTP surface

Routes are split into eight blueprints by concern; `create_app()` registers them all.

| Blueprint | File | Endpoints |
|---|---|---|
| `pages` | [pages.py](ruleannotator/routes/pages.py) | `GET /`, `GET /assets/app.css`, `GET /assets/app.js`, `GET /vendor/<fn>`, `GET /export` |
| `files` | [files.py](ruleannotator/routes/files.py) | `GET /api/files`, `GET /api/file/<fid>`, `GET·POST /api/file-comment/<fid>` |
| `rules` | [rules.py](ruleannotator/routes/rules.py) | `GET /api/all-rules`, `GET /api/rules/<fid>`, `POST /api/rules`, `PATCH·DELETE /api/rules/<rid>`, `POST /api/restore` |
| `relations` | [relations.py](ruleannotator/routes/relations.py) | `GET /api/relations/<fid>`, `POST·DELETE /api/relations`, `PATCH·DELETE /api/relations/<rid>` |
| `consensus` | [consensus.py](ruleannotator/routes/consensus.py) | `GET /api/batches/<fid>`, `GET /api/judges/<fid>`, `POST /api/aggregate/<fid>`, `POST /api/export/<fid>` |
| `llm` | [llm.py](ruleannotator/routes/llm.py) | `POST /api/llm`, `POST /api/llm-relations`, `DELETE /api/llm-runs/<run_id>` |
| `judging` | [judging.py](ruleannotator/routes/judging.py) | `POST /api/judge`, `GET /api/judge-progress/<run_id>`, `GET /api/judge-data/<fid>` |
| `meta` | [meta.py](ruleannotator/routes/meta.py) | `GET·POST /api/prompts`, `DELETE /api/prompts/<pid>`, `GET·POST /api/annotators`, `GET·POST /api/settings`, `DELETE /api/settings/<key>` |

## Data flow

Two data sources, both reached through [`db.py`](ruleannotator/db.py):

- **Source documents** — `sample_con()` → the `sample` table (the fixed 100-file set).
- **Annotations** — `annot_con()` → `extracted_rules`, `relations`, judge votes, runs, prompts, settings.

When `MOTHERDUCK_TOKEN` is set, both live in one **cloud DuckDB (MotherDuck)** database;
otherwise the app falls back to local `sample.db` / `annotations.db`. The schema is created
lazily on first connect (`_ensure_schema`).

```
Browser ── HTTP ──► Blueprint handler ──► pipeline / parsing / llm ──► db ──► MotherDuck (or local DuckDB)
                                              │
                                              └─ llm._perplexity_complete ──► Perplexity API
```

The **multi-judge run** is the one asynchronous path: `POST /api/judge` gates the request,
writes a durable job row, and spawns a worker thread (`_run_judge_job` → `_judge_extract` /
`_judge_label` / `_judge_relation`, each fanning out to N judges via `_perplexity_complete`).
The browser polls `GET /api/judge-progress/<run_id>`. Because progress is persisted in the DB,
any worker thread can answer the poll. The **consensus** endpoints aggregate stored judge votes
live (span clustering, no LLM call).

### Concurrency model

One cached MotherDuck session per process; each request gets its own **cursor** (DuckDB's
thread-safe unit). All writes take `_DB_WRITE_LOCK`. Scale with **threads, not workers** — the
Render start command is `--workers 1 --threads 8` (see [README.md](README.md#concurrency-model)).

## Frontend

The page is JS-driven: [`templates/index.html`](templates/index.html) is a thin shell that links
two assets and is populated entirely by the script.

- `GET /` → `frontend.index_html()` (cached, never browser-cached so refreshes load current code).
- `GET /assets/app.css` → `frontend.app_css()` reads [`static/css/app.css`](static/css/app.css)
  and injects the VSCode markdown-preview stylesheet **scoped to `#contentPre`** at the
  `/*__VENDOR_CSS__*/` marker (so its bare `body`/`h1`/`table` rules don't bleed into the app UI).
- `GET /assets/app.js` → [`static/js/app.js`](static/js/app.js), loaded at end of `<body>` after
  the markdown-it + mermaid bundles from `GET /vendor/<fn>`.

Document highlighting and drag-to-annotate operate on **raw-source character offsets** even when
the markdown is rendered to HTML, so offsets stay stable across the rendered/raw toggle.

## Key decisions & trade-offs

- **App factory + blueprints.** `create_app()` returns a fresh app and registers one blueprint
  per concern. Adding a feature touches one route file; testing can build an isolated app.
- **Strict layering, no cycles.** `config → {db, parsing, llm} → pipeline → routes → webapp`.
  Picking which layer a helper belongs to is the main rule when adding code.
- **`import *` + `__all__` wiring.** Trades a little explicitness for keeping the relocated bodies
  byte-identical to the original — lower risk during the split, easy to tighten later.
- **Thin entrypoint.** Deployment configs (`render.yaml`, `Dockerfile`) keep referencing
  `annotate:app` / `annotate.py`, so the split required no infra changes beyond widening the
  Docker `COPY`.
- **Frontend as static files, vendor CSS injected at serve time.** Keeps the original scoping
  behaviour (a runtime `_scope_css`) rather than baking a pre-scoped file.

## Making common changes

| Task | Where |
|---|---|
| Add/modify an API endpoint | the matching `routes/<concern>.py` blueprint |
| Add a new route group | new `routes/<name>.py` with `bp = Blueprint(...)`, then register it in [`webapp.py`](ruleannotator/webapp.py) |
| Add a shared constant | [`config.py`](ruleannotator/config.py) + add it to `__all__` |
| Change the DB schema | `_ensure_schema` in [`db.py`](ruleannotator/db.py) |
| Tune the judge pipeline / prompts | [`pipeline.py`](ruleannotator/pipeline.py); default prompts live as `<script type="text/plain">` blocks in [`index.html`](templates/index.html) |
| Edit UI styles / behaviour | [`static/css/app.css`](static/css/app.css) / [`static/js/app.js`](static/js/app.js) |
| Change LLM provider/call | [`llm.py`](ruleannotator/llm.py) |
