"""Frontend asset loading: index template + app CSS with vendor injection."""
import os, re
from .config import _VENDOR_DIR, TEMPLATES_DIR, STATIC_DIR


def _scope_css(css: str, scope: str) -> str:
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    out = []
    for chunk in re.split(r"(?<=\})", css):
        if "{" not in chunk:
            out.append(chunk); continue
        sel, _, rest = chunk.partition("{")
        if sel.lstrip().startswith("@"):          # @media/@keyframes/@font-face
            out.append(chunk); continue
        parts = []
        for s in (x.strip() for x in sel.split(",")):
            if not s:
                continue
            if s == "body" or re.match(r"^html\s*$", s):
                parts.append(scope)
            elif s.startswith("body.") or s.startswith("body "):
                parts.append(scope + s[4:])
            elif s.startswith(".vscode-"):
                parts.append(scope + s)            # container itself carries the class
            else:
                parts.append(scope + " " + s)
        out.append(", ".join(parts) + "{" + rest)
    return "".join(out)


def _vendor_text(name):
    with open(os.path.join(_VENDOR_DIR, name), encoding="utf-8") as f:
        return f.read()


_INDEX_CACHE = None
_CSS_CACHE = None


def index_html():
    """The single-page app shell (HTML markup + script/link tags)."""
    global _INDEX_CACHE
    if _INDEX_CACHE is None:
        with open(os.path.join(TEMPLATES_DIR, "index.html"), encoding="utf-8") as f:
            _INDEX_CACHE = f.read()
    return _INDEX_CACHE


def app_css():
    """app.css with the VSCode markdown-preview stylesheet scoped to #contentPre
    and inlined where the /*__VENDOR_CSS__*/ marker sits (same as the monolith)."""
    global _CSS_CACHE
    if _CSS_CACHE is None:
        with open(os.path.join(STATIC_DIR, "css", "app.css"), encoding="utf-8") as f:
            css = f.read()
        vs = _scope_css(_vendor_text("vscode-markdown.css"), "#contentPre.markdown-body")
        assert "</style" not in vs.lower(), "vendor CSS unsafe to inline"
        _CSS_CACHE = css.replace("/*__VENDOR_CSS__*/", vs)
    return _CSS_CACHE
