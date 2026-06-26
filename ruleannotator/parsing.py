"""Deterministic text / markdown / JSON parsing helpers."""
import re, json
from .config import *   # _TAGS, used by _norm_tag

# Deterministic markdown grammar parser for unit segmentation. Guarded so a missing
# dep can't break startup — _unit_parse falls back to a pure-regex splitter.
try:
    from markdown_it import MarkdownIt
    _MD = MarkdownIt("default")   # GFM grammar (headings, lists, code fences, tables)
except Exception:
    _MD = None


def _norm_tag(t):
    t = (t or "").strip().upper()
    return t if t in _TAGS else None


def _unit_parse(content):
    """Deterministic segmentation of a document into typed UNITS, each with exact char offsets.
    The markdown grammar (markdown-it) supplies the block skeleton — headings, list items,
    paragraphs, code fences, tables — and prose blocks are sentence-split on newlines and
    [.!?;]+whitespace (commas AND colons are NOT split points — a colon is a label
    separator, so "Name: directive" stays one unit). Unit types:
      block  — heading / fenced code / table (atomic structural units, never split)
      prose  — a paragraph or list item kept whole (it split into a single sentence)
      clause — one sentence of a prose block that split into several
    Returns [{idx,type,char_start,char_end,text}]. The LLM never chooses boundaries — it only
    CLASSIFIES these fixed units, so human and model vote on identical items. Regex fallback when
    markdown-it is unavailable, so the unit grid is always produced."""
    text = content or ""
    if not text.strip():
        return []
    offs = [0]                                    # char offset of each 0-indexed line start
    for ln in text.split("\n"):
        offs.append(offs[-1] + len(ln) + 1)

    def _pieces(a, b):
        seg = text[a:b]
        bounds = {0, len(seg)}
        for m in re.finditer(r'\n', seg):            bounds.add(m.end())
        for m in re.finditer(r'[.!?;](?=\s)', seg): bounds.add(m.end())   # NOT ':' — a colon is a label separator ("Name: directive" stays one unit), not a sentence end
        out = []
        for s0, e0 in zip(sorted(bounds), sorted(bounds)[1:]):
            piece = seg[s0:e0]
            cs = a + s0 + (len(piece) - len(piece.lstrip()))
            ce = a + e0 - (len(piece) - len(piece.rstrip()))
            if ce > cs and sum(ch.isalnum() for ch in text[cs:ce]) >= 3:
                out.append((cs, ce))
        return out

    raw = []                                      # (type, cs, ce)
    if _MD is not None:
        try:
            stack, in_table = [], 0
            for t in _MD.parse(text):
                if t.type == "table_open" and t.map:
                    raw.append(("block", offs[t.map[0]], offs[t.map[1]])); in_table += 1; continue
                if t.type == "table_close":
                    if in_table: in_table -= 1
                    continue
                if in_table:
                    continue                       # a table's internal rows/cells are not separate units
                if t.type in ("fence", "code_block") and t.map:
                    raw.append(("block", offs[t.map[0]], offs[t.map[1]])); continue
                if t.type.endswith("_open") and t.map:
                    stack.append((t.type, t.map))
                elif t.type == "inline" and stack:
                    btype, bmap = stack[-1]
                    a, b = offs[bmap[0]], offs[bmap[1]]
                    seg = text[a:b]
                    a += len(seg) - len(seg.lstrip()); b -= len(seg) - len(seg.rstrip())
                    if b <= a:
                        continue
                    if btype == "heading_open":
                        raw.append(("block", a, b))
                    else:
                        ps = _pieces(a, b)
                        typ = "prose" if len(ps) <= 1 else "clause"
                        for cs, ce in ps:
                            raw.append((typ, cs, ce))
        except Exception:
            raw = []
    if not raw:
        for cs, ce in _pieces(0, len(text)):
            raw.append(("prose", cs, ce))

    raw.sort(key=lambda r: (r[1], r[2]))
    units, seen = [], set()
    for typ, a, b in raw:
        if (a, b) in seen:
            continue
        seen.add((a, b))
        units.append({"idx": len(units) + 1, "type": typ,
                      "char_start": a, "char_end": b, "text": text[a:b]})
    return units


def _parse_unit_map(text):
    """Parse a keyed-compact judge response into {unit_idx: {"kind","tag","amb"}}.
    Shape: {"U1":"context","U7":{"t":"PRESCRIPTION","a":20}} — a context unit is the bare
    string "context"; a rule unit is an object {t: 4P deontic tag, a: 0-100 ambiguity score}.
    Omitted units / 'none' are absent. Back-compatible with the legacy {"U7":"rule"} string and
    the array-of-objects shapes (which just lack tag/ambiguity)."""
    text = re.sub(r'^```(?:json)?\s*', '', (text or "").strip())
    text = re.sub(r'\s*```$', '', text).strip()
    obj = None
    try:
        obj = json.loads(text)
    except Exception:
        m = re.search(r'\{.*\}', text, re.DOTALL)
        if m:
            try: obj = json.loads(m.group())
            except Exception: obj = None
    def _amb(v):
        try: return max(0.0, min(100.0, float(v)))
        except Exception: return None
    out = {}
    if isinstance(obj, dict):
        for k, v in obj.items():
            mm = re.search(r'(\d+)', str(k))
            if not mm: continue
            idx = int(mm.group(1))
            if isinstance(v, dict):                          # rule with tag + ambiguity
                kind = str(v.get("k") or v.get("kind") or "rule").strip().lower()
                if kind not in ("rule", "context"): kind = "rule"
                out[idx] = {"kind": kind, "tag": _norm_tag(v.get("t") or v.get("tag")),
                            "amb": _amb(v.get("a") if v.get("a") is not None else v.get("amb"))}
            else:                                            # bare "context" / legacy "rule"
                kind = str(v).strip().lower()
                if kind in ("rule", "context"):
                    out[idx] = {"kind": kind, "tag": None, "amb": None}
    elif isinstance(obj, list):                              # legacy {unit,kind,tag,amb} objects
        for it in obj:
            if not isinstance(it, dict): continue
            mm = re.search(r'(\d+)', str(it.get("unit") or it.get("u") or it.get("id") or ""))
            kind = str(it.get("kind") or "").strip().lower()
            if mm and kind in ("rule", "context"):
                out[int(mm.group(1))] = {"kind": kind, "tag": _norm_tag(it.get("tag")),
                                         "amb": _amb(it.get("amb") if it.get("amb") is not None else it.get("a"))}
    return out


def _locate_rule(content, cl, rt):
    """Return (char_start, char_end) for a rule quote, or None.
    Falls back to the longest matching prefix so quotes that span a paragraph
    break (e.g. '...respond like this: "Heads up') still anchor to the right
    spot instead of trusting the model's approximate line number."""
    rt = (rt or "").strip()
    if not rt:
        return None
    # 1. exact / case-insensitive full match
    idx = content.find(rt)
    if idx == -1:
        idx = cl.find(rt.lower())
    if idx >= 0:
        return idx, idx + len(rt)
    # 2. longest contiguous prefix that appears in the file (binary search —
    #    prefix membership is monotonic, so a longer found prefix implies the
    #    shorter ones are found too)
    rl = rt.lower()
    lo, hi, best_len, best_idx = 16, len(rl), -1, -1
    while lo <= hi:
        mid = (lo + hi) // 2
        j = cl.find(rl[:mid])
        if j != -1:
            best_len, best_idx = mid, j
            lo = mid + 1
        else:
            hi = mid - 1
    if best_idx >= 0 and best_len >= 20:
        return best_idx, best_idx + best_len
    return None


def _recover_json_objects(text):
    """Pull every complete top-level {...} object out of text, respecting
    strings/escapes. Recovers rules from a truncated JSON array (the cut-off
    final object is simply skipped)."""
    objs, depth, start, in_str, esc = [], 0, None, False, False
    for i, ch in enumerate(text):
        if in_str:
            if esc:        esc = False
            elif ch == '\\': esc = True
            elif ch == '"':  in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == '{':
            if depth == 0: start = i
            depth += 1
        elif ch == '}':
            if depth > 0:
                depth -= 1
                if depth == 0 and start is not None:
                    objs.append(text[start:i + 1]); start = None
    return objs


def _parse_llm_rules(text):
    text = re.sub(r'^```(?:json)?\s*','',text.strip())
    text = re.sub(r'\s*```$','',text).strip()
    # 1. clean whole-array parse
    try:
        d = json.loads(text)
        if isinstance(d, list): return d
    except: pass
    # 2. outermost [...] block
    m = re.search(r'\[.*\]', text, re.DOTALL)
    if m:
        try:
            d = json.loads(m.group())
            if isinstance(d, list): return d
        except: pass
    # 3. recover complete objects (handles truncated/streamed JSON — keeps every
    #    finished rule with its tag/rationale, drops only the cut-off last one)
    recovered = []
    for chunk in _recover_json_objects(text):
        try:
            obj = json.loads(chunk)
            if isinstance(obj, dict) and obj.get("rule_text"):
                recovered.append(obj)
        except: pass
    if recovered:
        return recovered
    # 4. last resort: treat non-trivial lines as bare rule text
    return [{"rule_text": re.sub(r'^[-*\d.]+\s*','',l.strip())}
            for l in text.split('\n') if len(l.strip()) > 20]

__all__ = ['_norm_tag', '_unit_parse', '_parse_unit_map', '_locate_rule', '_recover_json_objects', '_parse_llm_rules', '_MD']
