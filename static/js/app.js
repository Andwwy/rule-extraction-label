// ════════════════════════════════════════════════════════════════════════════
//  Rendered-markdown document viewer (VSCode markdown-preview engine + mermaid)
//
//  The document is rendered to HTML by markdown-it (the engine VSCode's preview
//  uses) and styled with VSCode's preview stylesheet. Rule highlights and
//  drag-to-annotate still operate in RAW-source character offsets: we build a
//  map between source offsets and rendered text nodes, anchored on VSCode-style
//  data-line block markers, then wrap text-node slices IN PLACE so the rendered
//  element tree is never restructured. Diagram (```mermaid) blocks render as
//  charts and are selected/labelled as one whole block.
// ════════════════════════════════════════════════════════════════════════════
function makeMarkdownIt() {
  if (!window.markdownit) return null;
  // typographer:false is REQUIRED — smart quotes/dashes would change rendered text.
  const md = window.markdownit({ html: true, linkify: true, typographer: false });
  const blockTypes = ['paragraph_open','heading_open','blockquote_open','bullet_list_open',
    'ordered_list_open','list_item_open','table_open','thead_open','tbody_open','tr_open',
    'hr','code_block'];
  const stamp = tk => { if (tk.map) { tk.attrJoin('class','code-line');
    tk.attrSet('data-line', String(tk.map[0])); tk.attrSet('data-line-end', String(tk.map[1])); } };
  for (const type of blockTypes) {
    const orig = md.renderer.rules[type] || ((t,i,o,e,self)=>self.renderToken(t,i,o));
    md.renderer.rules[type] = (t,i,o,e,self) => { stamp(t[i]); return orig(t,i,o,e,self); };
  }
  // Fenced blocks: mermaid → a selectable diagram; everything else → a code block whose
  // <pre> carries data-line. (The default fence renderer stamps the inner <code>, leaving
  // the <pre> unanchored → the code block wasn't a selectable unit.)
  md.renderer.rules.fence = (t,i,o,e,self) => {
    const tk = t[i];
    const info = (tk.info||'').trim().split(/\s+/g)[0].toLowerCase();
    const dl = tk.map ? ` data-line="${tk.map[0]}" data-line-end="${tk.map[1]}"` : '';
    if (info === 'mermaid') {
      return `<div class="mermaid-block code-line"${dl}><div class="mermaid">`
           + md.utils.escapeHtml(tk.content) + `</div></div>\n`;
    }
    const lang = info ? ` class="language-${md.utils.escapeHtml(info)}"` : '';
    return `<pre class="code-line"${dl}><code${lang}>` + md.utils.escapeHtml(tk.content) + `</code></pre>\n`;
  };
  // Top-level raw HTML blocks: the default html_block renderer emits token.content
  // verbatim and IGNORES attrs, so a plain stamp() is a no-op and the block has no
  // data-line anchor (its text would be orphaned from the offset map). Wrap it in an
  // anchored div so buildOffsetMap picks it up. (DIV + data-line* survive sanitize.)
  md.renderer.rules.html_block = (t,i,o,e,self) => {
    const tk = t[i];
    if (!tk.map) return tk.content;
    return `<div class="code-line" data-line="${tk.map[0]}" data-line-end="${tk.map[1]}">`
         + tk.content + `</div>\n`;
  };
  return md;
}
const MD = makeMarkdownIt();
if (window.mermaid) { try {
  window.mermaid.initialize({ startOnLoad:false, securityLevel:'strict', theme:'default' });
} catch(_) {} }

function renderMermaid(pre) {
  if (!window.mermaid) return;
  // Only diagrams the fence rule itself produced — never a .mermaid smuggled in via
  // raw HTML in an externally-sourced file.
  const nodes = [...pre.querySelectorAll('.mermaid-block > .mermaid:not([data-processed])')];
  if (!nodes.length) return;
  try { const p = window.mermaid.run({ nodes, suppressErrors:true }); if (p && p.catch) p.catch(()=>{}); }
  catch(_) {}
}

// ─── XSS: clause files are externally sourced; sanitize markdown-it's html:true
//     output through a detached <template> (no scripts run, no images load). ───
function sanitizeRendered(html) {
  const ALLOWED = new Set(['A','P','BR','HR','EM','STRONG','DEL','CODE','PRE','BLOCKQUOTE',
    'H1','H2','H3','H4','H5','H6','UL','OL','LI','TABLE','THEAD','TBODY','TR','TH','TD',
    'IMG','SPAN','DIV','SUP','SUB','KBD','S','I','B']);
  const ATTR = { A:new Set(['href','title']), IMG:new Set(['src','alt','title']) };
  const STAR = new Set(['class','data-line','data-line-end']);
  // Only renderer-produced classes are trusted — injected raw HTML must not be able
  // to spoof structural classes the offset map / app logic key on (block-handle,
  // rule-hl, cand-hl, exp-*, block-hl, …).
  const SAFE_CLS = new Set(['code-line','mermaid-block','mermaid']);
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const walk = node => {
    for (const el of [...node.children]) {
      if (!ALLOWED.has(el.tagName)) { el.replaceWith(document.createTextNode(el.textContent)); continue; }
      const ok = ATTR[el.tagName];
      for (const a of [...el.attributes]) {
        const n = a.name.toLowerCase();
        if (!(STAR.has(n) || (ok && ok.has(n)))) { el.removeAttribute(a.name); continue; }
        if (n.startsWith('on')) { el.removeAttribute(a.name); continue; }
        if (n === 'class') {
          const safe = (a.value || '').split(/\s+/).filter(c => SAFE_CLS.has(c)).join(' ');
          if (safe) el.setAttribute('class', safe); else el.removeAttribute('class');
          continue;
        }
        if (n==='href' || n==='src') {
          const v = (a.value||'').trim().toLowerCase().replace(/[\x00-\x20]+/g,'');
          const badScheme = v.startsWith('javascript:') || v.startsWith('vbscript:') || v.startsWith('file:');
          const okImgData = el.tagName === 'IMG' && /^data:image\/(gif|png|jpeg|webp)[;,]/.test(v);
          if (badScheme || (v.startsWith('data:') && !okImgData)) el.removeAttribute(a.name);
        }
      }
      walk(el);
    }
  };
  walk(tpl.content);
  return tpl.innerHTML;
}

// ─── Source offset ⇄ rendered-DOM map (per-block, data-line anchored) ───
function buildLineStarts(content) {
  const starts = [0];
  for (let i=0;i<content.length;i++) if (content.charCodeAt(i)===10) starts.push(i+1);
  starts.push(content.length + 1);              // sentinel
  return starts;
}
function lineToCharFn(content) {
  const ls = buildLineStarts(content);
  return ln => Math.min(ls[Math.max(0, Math.min(ln|0, ls.length-1))], content.length);
}
// Decode one HTML entity at src[i] (so normalized SOURCE matches the browser-decoded
// DOM text node — otherwise a literal &amp;/&lt;/&#39; in the source would desync the
// offset map from that point on).
const _ENT_NAMED = { amp:'&', lt:'<', gt:'>', quot:'"', apos:"'", nbsp:' ',
  copy:'©', reg:'®', trade:'™', mdash:'—', ndash:'–', hellip:'…', deg:'°' };
const _ENT_RE = /^&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/;
function decodeEnt(src, i) {
  if (src[i] !== '&') return null;
  const m = _ENT_RE.exec(src.slice(i, i + 12));
  if (!m) return null;
  const b = m[1]; let ch = null;
  if (b[0] === '#') {
    const cp = (b[1] === 'x' || b[1] === 'X') ? parseInt(b.slice(2), 16) : parseInt(b.slice(1), 10);
    if (Number.isFinite(cp)) { try { ch = String.fromCodePoint(cp); } catch (_) {} }
  } else if (_ENT_NAMED[b] != null) ch = _ENT_NAMED[b];
  return ch == null ? null : { ch, len: m[0].length };
}
// Collapse ws runs to one space (recording each kept char's source offset) and decode
// entities, so the normalized source matches the browser-decoded rendered text.
function normalizeWithMap(src, base) {
  let norm = ''; const map = []; let inWs = false;
  for (let i = 0; i < src.length; ) {
    const e = decodeEnt(src, i);
    const ch = e ? e.ch : src[i];
    const adv = e ? e.len : 1;
    if (/\s/.test(ch)) { if (!inWs) { norm += ' '; map.push(base + i); inWs = true; } }
    else { norm += ch.toLowerCase(); map.push(base + i); inWs = false; }
    i += adv;
  }
  map.push(base + src.length);
  return { norm, map };
}
// Per-rendered-char → source offset (length rtext.length+1), monotonic-clamped.
function buildCharMap(rtext, content, sStart, sEnd) {
  const charMap = new Array(rtext.length + 1);
  let s = sStart;
  for (let k=0;k<rtext.length;k++) {
    const rc = rtext[k];
    if (/\s/.test(rc)) { charMap[k]=s; while (s<sEnd && /\s/.test(content[s])) s++; }
    else { let guard=0;
      while (s<sEnd && content[s].toLowerCase()!==rc.toLowerCase() && guard++<4096) s++;
      charMap[k]=s; if (s<sEnd) s++; }
  }
  charMap[rtext.length] = Math.min(s, sEnd);
  for (let k=1;k<charMap.length;k++) if (charMap[k]<charMap[k-1]) charMap[k]=charMap[k-1];
  return charMap;
}
function longestPrefixHit(hay, needle, from) {
  let lo = Math.min(4, needle.length), hi = needle.length, best = -1;
  while (lo<=hi) { const mid=(lo+hi)>>1; const j=hay.indexOf(needle.slice(0,mid), from);
    if (j!==-1){ best=j; lo=mid+1; } else hi=mid-1; }
  return best;
}
function comparePos(a,b){ if(a===b) return 0;
  return (a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING)?-1:1; }

// includeHighlights=true → also walk text inside .rule-hl/.cand-hl/.exp-* wrappers
// (needed when mapping a LIVE selection over an already-painted DOM).
function buildOffsetMap(containerEl, rawContent, opts) {
  const includeHi = !!(opts && opts.includeHighlights);
  const content = rawContent;
  const lineToChar = lineToCharFn(content);
  const lsLen = buildLineStarts(content).length;
  const anchors = Array.from(containerEl.querySelectorAll('[data-line]'));
  const blocks = anchors.map((el,i) => {
    const startLine = parseInt(el.getAttribute('data-line'),10)||0;
    const next = anchors[i+1];
    const endLine = next ? (parseInt(next.getAttribute('data-line'),10)||0) : (lsLen-1);
    return { el, srcStart: lineToChar(startLine),
             srcEnd: Math.max(lineToChar(startLine), lineToChar(endLine)) };
  });
  if (!blocks.length) blocks.push({ el: containerEl, srcStart: 0, srcEnd: content.length });

  const HI = ['rule-hl','cand-hl','exp-acc','exp-cand'];
  function textNodesOf(root, ownerEl) {
    const out = [];
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode(n) {
      let p = n.parentElement;
      while (p && p !== ownerEl) {
        if (p.classList && (p.classList.contains('mermaid') || p.classList.contains('block-handle'))) return NodeFilter.FILTER_REJECT;
        if (p.hasAttribute && p.hasAttribute('data-line')) return NodeFilter.FILTER_REJECT;
        if (!includeHi && p.classList && HI.some(c=>p.classList.contains(c))) return NodeFilter.FILTER_REJECT;
        p = p.parentElement;
      }
      return NodeFilter.FILTER_ACCEPT;
    }});
    let n; while ((n = w.nextNode())) out.push(n);
    return out;
  }

  const segments = [];
  for (const blk of blocks) {
    if (blk.el.classList && blk.el.classList.contains('mermaid-block')) continue;  // charts aren't prose
    const slice = content.slice(blk.srcStart, blk.srcEnd);
    const { norm: srcNorm, map: srcMap } = normalizeWithMap(slice, blk.srcStart);
    let cursor = 0;
    for (const node of textNodesOf(blk.el, blk.el)) {
      const rtext = node.nodeValue; if (!rtext) continue;
      const { norm: needle } = normalizeWithMap(rtext, 0);
      const trimmed = needle.replace(/^ +| +$/g,'');
      if (!trimmed) {
        const at = srcMap[Math.min(cursor, srcMap.length-1)];
        segments.push({ node, srcStart: at, srcEnd: at, text: rtext, charMap: new Array(rtext.length+1).fill(at) });
        continue;
      }
      let hit = srcNorm.indexOf(trimmed, cursor);
      let exact = hit >= 0;
      if (hit < 0) { hit = srcNorm.indexOf(trimmed); exact = hit >= 0; }
      if (hit < 0) hit = longestPrefixHit(srcNorm, trimmed, cursor);
      if (hit < 0) {
        const at = srcMap[Math.min(cursor, srcMap.length-1)];
        segments.push({ node, srcStart: at, srcEnd: at, text: rtext, charMap: new Array(rtext.length+1).fill(at) });
        continue;
      }
      const normEnd = hit + trimmed.length;
      const sStart = srcMap[hit];
      // Prefix-only match (e.g. a blockquote '>' on the wrapped continuation breaks the
      // full-needle indexOf): normEnd overshoots, giving a too-small sEnd that truncates
      // the last char(s). Hand buildCharMap the block end so its per-char re-search
      // (which already skips markers) reaches the true source end.
      const sEnd = exact ? srcMap[Math.min(normEnd, srcMap.length-1)] : blk.srcEnd;
      cursor = exact ? normEnd : (srcMap.length - 1);
      const charMap = buildCharMap(rtext, content, sStart, sEnd);
      segments.push({ node, srcStart: charMap[0], srcEnd: charMap[rtext.length], text: rtext, charMap });
    }
  }
  segments.sort((a,b)=>(a.srcStart-b.srcStart) || comparePos(a.node,b.node));
  return { content, segments };
}

// ─── Forward painter: wrap a source range [a,b) as inline highlight span(s) ───
function srcToNodeIndex(seg, srcOff, isEnd) {
  const m = seg.charMap;
  let lo=0, hi=m.length-1, ans = isEnd ? m.length-1 : 0;
  while (lo<=hi){ const mid=(lo+hi)>>1; if (m[mid]>=srcOff){ ans=mid; hi=mid-1; } else lo=mid+1; }
  return Math.max(0, Math.min(ans, m.length-1));
}
function sourceRangeToDomRanges(map, a, b) {
  if (b<=a) return [];
  const ranges = [];
  for (const seg of map.segments) {
    if (seg.srcEnd<=a || seg.srcStart>=b || seg.text.length===0) continue;
    const lo = Math.max(a, seg.srcStart), hi = Math.min(b, seg.srcEnd);
    let s = srcToNodeIndex(seg, lo, false), e = srcToNodeIndex(seg, hi, true);
    if (e<=s) { if (!(seg.srcStart>=a && seg.srcEnd<=b)) continue; s=0; e=seg.text.length; }
    const r = document.createRange();
    try { r.setStart(seg.node, s); r.setEnd(seg.node, e); } catch(_) { continue; }
    ranges.push(r);
  }
  return ranges;
}
// Wrap LAST→FIRST so splitText shifts don't invalidate earlier ranges. mk(span)
// stamps class/dataset/style.
function wrapSourceRange(map, a, b, mk) {
  const ranges = sourceRangeToDomRanges(map, a, b);
  for (let i=ranges.length-1;i>=0;i--) {
    const r = ranges[i];
    const span = document.createElement('span');
    mk(span);
    try { r.surroundContents(span); }
    catch(_) { try { span.appendChild(r.extractContents()); r.insertNode(span); } catch(__){} }
  }
}

// ─── Whole-block source range (block selection + chart highlights) ───
function blockSourceRange(el, content) {
  const lineToChar = lineToCharFn(content);
  const s = parseInt(el.getAttribute('data-line'),10) || 0;
  const e = el.hasAttribute('data-line-end') ? (parseInt(el.getAttribute('data-line-end'),10)||(s+1)) : (s+1);
  let a = lineToChar(s), b = lineToChar(e);
  while (b>a && /\s/.test(content[b-1])) b--;          // trim trailing newline(s)
  while (a<b && content[a]==='\n') a++;
  return [a, b];
}

// ─── Constants ───────────────────────────────────────────────
const DEFAULT_EXTRACT  = document.getElementById('defaultJudgePrompt').textContent.trim();
const DEFAULT_LABEL    = document.getElementById('defaultLabelPrompt').textContent.trim();
const DEFAULT_RELATION = document.getElementById('defaultRelationPrompt').textContent.trim();
const TAGS = ['PROHIBITION', 'PRESCRIPTION', 'PERMISSION', 'PREFERENCE'];
// Sub-types of a 'context' node (parallel to a rule's deontic TAGS):
//   condition = a trigger that gates rules · reference = an illustration / pointer ·
//   definition = fixes the meaning of a term/system/action.
const CONTEXT_TYPES = ['condition', 'reference', 'definition'];
// Relation labeling (adapted from the rules-relation edge inspector). A relation
// is a directed edge between two rule/context entities, with one of these types.
const REL_TYPES = ['refinement', 'exception', 'define', 'checkpoint', 'conflict', 'duplication', 'trigger'];
const REL_COLOR = {
  'refinement': '#7d6bd9', 'exception': '#cf4f44', 'define': '#5a9e4b',
  'checkpoint': '#4aa3d8', 'conflict': '#e0762f', 'duplication': '#888',
  'trigger': '#c44f9b',   // condition → rule: the condition gates/fires the rule
};
// legacy "support (…)" labels still map to define's colour
const relColor = t => REL_COLOR[t] || ((t || '').startsWith('support') ? '#5a9e4b' : '#777');
// The three pipeline stages — each is BOTH the interface mode (S.mode) AND a
// multi-judge pass. `key` is the per-annotator settings key for its judge config.
const MODE_DEFS = [
  { id: 'extract',  label: 'Extract',  deflt: DEFAULT_EXTRACT,  key: 'judge_cfg_extract',
    blurb: 'Multiple judges identify Rule (green) / Context (yellow) spans. Spans backed by ≥ the threshold are accepted (solid); the rest are candidates (light). You add (red) or extend spans.' },
  { id: 'label',    label: 'Label',    deflt: DEFAULT_LABEL,    key: 'judge_cfg_label',
    blurb: 'Multiple judges vote a deontic tag for each LLM-extracted rule. The majority wins; the vote ring shows the split — click it to inspect every judge. Your hand-added rules and any tag you change yourself are kept — the judge never overwrites them.' },
  { id: 'relation', label: 'Relation', deflt: DEFAULT_RELATION, key: 'judge_cfg_relation',
    blurb: 'Multiple judges propose typed edges between rules. Edges backed by ≥ the threshold are accepted (editable). Your hand-drawn relations are kept.' },
];
const modeDef = id => MODE_DEFS.find(m => m.id === id) || MODE_DEFS[0];
// Default judge panel + acceptance threshold for a fresh config (per mode).
const DEFAULT_JUDGE_MODELS = ['anthropic/claude-opus-4-8', 'openai/gpt-5.5', 'google/gemini-3.5-flash'];
const DEFAULT_TEMP = 0.1;   // per-judge sampling temperature default (low → consistent judging)
// Strict-majority default: 2→2, 3→2, 4→3, 5→3 (more than half; for 2 judges both must agree).
function majorityThreshold(n) { return Math.floor(n / 2) + 1; }
function defaultJudgeCfg(modeId) {
  const judges = DEFAULT_JUDGE_MODELS.map(m => ({ model: m }));
  return { judges, threshold: majorityThreshold(judges.length), prompt: modeDef(modeId).deflt };
}
// migrate a legacy stored mode value ('rule' → 'extract') to the new 3-way set
function normMode(m) { return (m === 'extract' || m === 'label' || m === 'relation') ? m : 'extract'; }

// ─── State ───────────────────────────────────────────────────
const S = {
  allFiles:      [],
  currentFile:   null,
  rules:         [],
  batches:       [],        // shared extraction runs for the open file (newest first)
  batchId:       null,      // the selected shared batch (extraction is shared; labels per-user)
  runsOpen:      false,     // the Runs panel (judge-consensus explorer)
  judgeList:     [],        // every recorded extract/revise judge result for the open file
  judgeSel:      null,      // Set of selected "run_id:judge_idx" voters
  judgeExpanded: null,      // Set of models expanded in the explorer
  selThreshold:  2,         // >=K of the SELECTED judges must agree
  explore:       { active: false, accepted: [], candidates: [], judgeTotal: 0, threshold: 1 },
  selection:     null,
  viewMode:      localStorage.getItem('viewMode') || 'preview',   // 'preview' (rendered) | 'raw' (.md + line numbers)
  _selBlockEl:   null,      // preview: the selected atomic block element (chart/table/code)
  _selClause:    null,      // preview: the selected clause source range {start,end} (↑/↓ cursor)
  focusedRuleId: null,
  inspectorOpen: false,
  userName:      localStorage.getItem('annotatorName') || '',
  annotators:    [],
  toolMode:      false,
  commentMode:   false,   // the file-level Comment panel (⌘?)
  fileComment:   '',      // current annotator's saved comment for the open file
  // Rule-list filters:
  //   filterSrc:  'all' | 'hand' | 'llm'  — HIDE filter: shows only that category
  //   filterType: PER-MODE FADE filter. Extract filters by KIND (all/rule/context);
  //   Label by deontic tag / context sub-type (incl. 'rule:none' = untagged). The two
  //   are kept separate so a Label-only value (e.g. 'rule:none') never leaks into Extract.
  //   filterSrc: PER-MODE HIDE filter. Extract = all/you/llm (provenance);
  //   Label = all/revised (revised = a human changed the LLM's tag).
  filterSrc:     (function(){
                   const okBy = { extract: ['all','hand','llm'], label: ['all','revised'] };
                   const read = m => { const v = localStorage.getItem('filterSrc.'+m) || 'all';
                                       return okBy[m].includes(v) ? v : 'all'; };
                   return { extract: read('extract'), label: read('label') };
                 })(),
  filterType:    (function(){
                   const okBy = {
                     extract: ['all','rule','context'],
                     label: ['all','rule','rule:none','context']
                       .concat(['PROHIBITION','PRESCRIPTION','PERMISSION','PREFERENCE'].map(t=>'rule:'+t))
                       .concat(['condition','reference','definition'].map(t=>'context:'+t)),
                   };
                   const read = m => { const v = localStorage.getItem('filterType.'+m) || 'all';
                                       return okBy[m].includes(v) ? v : 'all'; };
                   return { extract: read('extract'), label: read('label') };
                 })(),
  search:        '',        // keyword search over the rule list (fades non-matches)
  editingRuleId: null,      // rule whose text is being re-selected (press E); its span greys out
  editSelection: null,      // the new {start,end,text} picked while editing
  undoStack:     [],        // Ctrl/⌘+Z revert stack (add / tag / kind / context edits), per file
  judgeRunning:  false,
  judgeProgress: null,      // {mode, judge_total, judges:[{model,status}]} while a run is polling
  // Per-mode multi-judge config (judges[], threshold, prompt). Loaded per annotator.
  judgeCfg:      { extract: defaultJudgeCfg('extract'), label: defaultJudgeCfg('label'), relation: defaultJudgeCfg('relation') },
  // Latest judge run + votes for the open file, per mode (from /api/judge-data).
  // Normalised: { run_id, threshold, judge_total, models, votes, candidates?,
  //               byRule:{id:[votes]}, byEdge:{"s::t":[votes]} }
  judge:         { extract: null, label: null, relation: null },
  // ── Pipeline mode: extract | label | relation ──
  mode:          normMode(localStorage.getItem('annotatorMode')),
  relations:     [],        // edges for the current file (this annotator)
  relSource:     null,      // rule id picked as the edge source (click)
  relTarget:     null,      // rule id picked as the edge target (⌘-click)
  relType:       REL_TYPES[0],
  focusedRelId:  null,      // relation selected in the relation list
  relFilter:     'all',     // relation-list filter by effective type
};
const INSP_WIDTH_KEY = 'annotator.inspPanelWidth';
const INSP_MIN = 300, INSP_MAX = 720;

// ─── Colour palette (per-extractor) ──────────────────────────
const COLORS = [
  { bg:'rgba(245,158,11,.20)', bdr:'#f59e0b', hov:'rgba(245,158,11,.36)', act:'rgba(245,158,11,.54)' },
  { bg:'rgba(99,102,241,.19)', bdr:'#6366f1', hov:'rgba(99,102,241,.34)', act:'rgba(99,102,241,.50)' },
  { bg:'rgba(16,185,129,.19)', bdr:'#10b981', hov:'rgba(16,185,129,.34)', act:'rgba(16,185,129,.50)' },
  { bg:'rgba(239,68,68,.19)',  bdr:'#ef4444', hov:'rgba(239,68,68,.34)',  act:'rgba(239,68,68,.50)'  },
  { bg:'rgba(236,72,153,.19)', bdr:'#ec4899', hov:'rgba(236,72,153,.34)', act:'rgba(236,72,153,.50)' },
  { bg:'rgba(14,165,233,.19)', bdr:'#0ea5e9', hov:'rgba(14,165,233,.34)', act:'rgba(14,165,233,.50)' },
  { bg:'rgba(168,85,247,.19)', bdr:'#a855f7', hov:'rgba(168,85,247,.34)', act:'rgba(168,85,247,.50)' },
];
const _cc = {};
function colorFor(name) {
  if (!name) name = 'unknown';
  if (_cc[name]) return _cc[name];
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return (_cc[name] = COLORS[h % COLORS.length]);
}
function rcVars(col) { return `--rc-bdr:${col.bdr};--rc-bg:${col.bg}`; }
function extractorOf(r) { return r.extracted_by || (r.source === 'hand' ? S.userName : r.source) || '?'; }
// Rule highlights by provenance: human=red, pristine LLM=blue, LLM a human has
// reviewed (re-tagged / re-kinded / commented)=purple.
const HAND_COLOR    = { bg:'rgba(239,68,68,.20)', bdr:'#ef4444', hov:'rgba(239,68,68,.36)', act:'rgba(239,68,68,.55)' };
const LLM_COLOR     = { bg:'rgba(59,130,246,.20)', bdr:'#3b82f6', hov:'rgba(59,130,246,.36)', act:'rgba(59,130,246,.55)' };
const REVIEWED_COLOR = { bg:'rgba(139,92,246,.20)', bdr:'#8b5cf6', hov:'rgba(139,92,246,.36)', act:'rgba(139,92,246,.55)' };
// Reserved for the relations interface (edges drawn between entities).
const RELATION_COLOR = { bg:'rgba(168,85,247,.20)',  bdr:'#a855f7', hov:'rgba(168,85,247,.36)', act:'rgba(168,85,247,.54)' };
// An entity is one of two kinds; relations are edges between entities, not a kind.
function ruleKind(r) { return r.kind === 'context' ? 'context' : 'rule'; }
// The displayed deontic tag: one of the 4 tags, or null. The sentinel 'NONE' (the Label
// judges saw the rule but didn't agree) and NULL (never labeled) both display as untagged.
function deonticTag(r) { return TAGS.includes(r.tag) ? r.tag : null; }
// ── Ambiguity-for-action score (0-100), rules only ──
//   0 = specific / maps to one concrete operation (enforceable) · 100 = vague aim / tone (open to many readings)
//   r.ambiguity = this user's GOLD score; r.llm_ambiguity = the 3-judge LLM mean.
function ambColor(s) { return s < 34 ? '#0e7490' : (s < 67 ? '#b45309' : '#b91c1c'); }   // teal → amber → red
function ambiguityBadge(r) {
  if (ruleKind(r) !== 'rule') return '';
  const human = (r.ambiguity != null) ? Math.round(r.ambiguity) : null;
  const llm = (r.llm_ambiguity != null) ? Math.round(r.llm_ambiguity) : null;
  const score = (human != null) ? human : llm;
  if (score == null) return '';
  const mark = (human != null) ? '' : '~';   // ~ prefix = LLM mean shown (no human gold yet)
  return `<span class="amb-badge" style="background:${ambColor(score)}" title="${human != null ? 'Your' : 'LLM mean'} ambiguity ${score}/100 (0 specific · 100 vague)">${mark}${score}</span>`;
}
// True once a human has touched an LLM-extracted item — either changed its
// classification (reviewed flag, set on a tag/kind/context edit) or left a comment.
function isReviewed(r) {
  return r.source !== 'hand' && (!!r.reviewed || !!(r.notes && r.notes.trim()));
}
// Colour by provenance (rule AND context alike): human red, pristine machine blue,
// human-reviewed machine purple. Rule vs context is shown by the badge.
function colorForRule(r) {
  if (r.source === 'hand') return HAND_COLOR;
  return isReviewed(r) ? REVIEWED_COLOR : LLM_COLOR;
}
// Re-apply a card's provenance colour in place (and refresh the doc highlight) after
// a human edit flips an LLM item to "reviewed" (blue→purple) — without rebuilding the
// panel, so an open comment textarea isn't disturbed.
function refreshCardColor(r) {
  const col = listBarColor(r);   // mode-aware: Extract → kind colour, Label → tag colour
  const el = document.getElementById('rl-' + r.id);
  if (el) { el.style.setProperty('--rc-bdr', col.bdr); el.style.setProperty('--rc-bg', col.bg); }
  renderViewer();
}
// Colour by ENTITY TYPE (deontic tag / context) — used in relation mode so the
// highlight hue hints what kind of rule you're linking, regardless of who made it.
const TYPE_COLOR = {
  PROHIBITION:  { bg: 'rgba(222,64,58,.32)',   act: 'rgba(222,64,58,.58)'   },
  PRESCRIPTION: { bg: 'rgba(48,104,228,.32)',  act: 'rgba(48,104,228,.58)'  },
  PERMISSION:   { bg: 'rgba(24,158,86,.32)',   act: 'rgba(24,158,86,.58)'   },
  PREFERENCE:   { bg: 'rgba(150,76,224,.32)',  act: 'rgba(150,76,224,.58)'  },
};
// a saturated slate (not a faint grey), but a touch more transparent than the rest
const CONTEXT_TYPE_COLOR = { bg: 'rgba(104,112,152,.25)', act: 'rgba(104,112,152,.52)' };
const UNTAGGED_TYPE_COLOR = { bg: 'rgba(108,150,106,.32)', act: 'rgba(108,150,106,.58)' };
function typeColorForRule(r) {
  if (ruleKind(r) === 'context') return CONTEXT_TYPE_COLOR;
  return TYPE_COLOR[deonticTag(r)] || UNTAGGED_TYPE_COLOR;
}
// Solid type colour (for the source/target badges & list text) — by entity type,
// matching the legend, so source/target are coloured by what they ARE, not by role.
const TYPE_BADGE = { PROHIBITION: '#cf4436', PRESCRIPTION: '#2f6cdf', PERMISSION: '#1c9b54', PREFERENCE: '#8a4fd0' };
function typeBadgeColor(r) {
  if (!r) return '#9a9aab';
  if (ruleKind(r) === 'context') return '#6b7196';
  return TYPE_BADGE[deonticTag(r)] || '#6f9a6c';
}
function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }

// Provenance (human / LLM / reviewed) is conveyed by COLOUR in both the list and the
// document — it is not a fade-filter. Only the TYPE axis and the keyword search fade.
function ruleCtxType(r) { return r.context_type || null; }   // condition|example|definition
// The active TYPE filter for the CURRENT mode (Relation uses its own relFilter).
function curFilterType() { return (S.filterType && S.filterType[S.mode]) || 'all'; }
// Type axis: Extract → 'all'|'rule'|'context' (kind only); Label → also '<TAG>' /
// 'rule:none' (untagged) / 'context:<subtype>'. Kept per-mode so an untagged/tag
// filter from Label never fades anything during rule Extraction.
function matchesType(r, ft) {
  ft = ft || curFilterType() || 'all';
  if (ft === 'all') return true;
  const [kind, sub] = ft.split(':');
  if (ruleKind(r) !== kind) return false;
  if (!sub) return true;
  if (kind === 'rule') return sub === 'none' ? !deonticTag(r) : deonticTag(r) === sub;
  return ruleCtxType(r) === sub;
}
// Keyword search over the rule text, comment, and LLM rationale (case-insensitive).
function matchesSearch(r) {
  const q = (S.search || '').trim().toLowerCase();
  if (!q) return true;
  return ((r.rule_text || '') + ' ' + (r.notes || '') + ' ' + (r.llm_rationale || ''))
    .toLowerCase().includes(q);
}
function matchesFilter(r) { return matchesType(r) && matchesSearch(r); }
// A filter is "active" (i.e. fades non-matches) when the TYPE dropdown is narrowed or a
// search term is set. Provenance (human/LLM) never fades — it's shown by colour.
function filterActive() {
  return (curFilterType() !== 'all') || !!(S.search && S.search.trim());
}
// True when a human changed the tag away from the LLM vote's pick (llm_tag preserved).
// The recorded baseline tag for a rule, or undefined if none recorded. 'NONE' sentinel
// means "baselined as untagged". Prefers the explicit base_tag (captured on first edit),
// falling back to the LLM Label vote's pick (llm_tag).
function tagBaseline(r) {
  if (r.base_tag != null) return r.base_tag === 'NONE' ? null : r.base_tag;   // captured on first edit
  if (r.llm_tag != null) return r.llm_tag;                                     // the Label vote's pick
  // No recorded baseline: if the human has clearly assigned the tag — they edited this
  // LLM item (reviewed) or created it themselves (hand) — treat the LLM's pick as
  // "untagged" (null), so a human-assigned tag counts as revised and untagging reverts it.
  if (r.reviewed || r.source === 'hand') return null;
  return undefined;   // untouched, never-labeled → not tracked
}
// Revised = the human's current tag differs from the recorded baseline (which may be
// "untagged"). So tagging a previously-untagged rule counts, and reverting to the
// baseline (a tag, or back to untagged) clears it. Untouched rules have no baseline → not revised.
function tagRevised(r) {
  if ((r.kind || 'rule') !== 'rule') return false;
  const base = tagBaseline(r);
  if (base === undefined) return false;
  return (deonticTag(r) || null) !== (base || null);   // 'NONE'/null → untagged (not a revision on its own)
}
// The active SOURCE filter for the current mode.
function curFilterSrc() { return (S.filterSrc && S.filterSrc[S.mode]) || 'all'; }
// SOURCE filter is a HIDE filter — shows only the chosen category. Extract = provenance
// (you / LLM); Label = 'revised' (human re-tagged). visibleRules() is what the list AND
// the document render; the TYPE filter + search then FADE within that set. Relation mode
// shows everything (all entities must stay pickable).
// Diff between YOUR hand labels and the LLM extraction, matched by span overlap (>=0.5):
//   human-only = you labeled it, the LLM produced no overlapping unit (LLM missed it)
//   llm-only   = the LLM labeled it, you have no overlapping unit (not in your gold)
//   mismatch   = both cover the same span but disagree on rule vs context
//   agree      = both, same kind
function _spanOv(a, b) {
  const a0 = +a.char_start, a1 = +a.char_end, b0 = +b.char_start, b1 = +b.char_end;
  const inter = Math.min(a1, b1) - Math.max(a0, b0);
  return inter <= 0 ? 0 : inter / Math.max(1, Math.min(a1 - a0, b1 - b0));
}
function diffStatus(r) {
  const isHand = r.source === 'hand';
  let best = null, bo = 0;
  for (const x of S.rules) {
    if ((x.source === 'hand') === isHand) continue;   // compare against the OTHER source only
    const o = _spanOv(r, x); if (o > bo) { bo = o; best = x; }
  }
  if (!best || bo < 0.5) return isHand ? 'human-only' : 'llm-only';
  return ruleKind(r) === ruleKind(best) ? 'agree' : 'mismatch';
}
function matchesSrc(r, src) {
  src = src || curFilterSrc();
  if (src === 'all') return true;
  if (S.mode === 'label') return src === 'revised' ? tagRevised(r) : true;
  if (src === 'human-only' || src === 'llm-only' || src === 'mismatch') return diffStatus(r) === src;
  // LLM by panel agreement (vote_count vs judge_total). 'below' = sub-threshold candidates,
  // which the pipeline doesn't store (it commits only accepted units), so it's normally empty.
  if (src === 'llm-unanimous') return r.source !== 'hand' && Number(r.vote_count) >= Number(r.judge_total || 0) && Number(r.judge_total || 0) > 0;
  if (src === 'llm-majority')  return r.source !== 'hand' && Number(r.vote_count) > 0 && Number(r.vote_count) < Number(r.judge_total || 0);
  return src === 'hand' ? r.source === 'hand' : r.source !== 'hand';   // extract
}
// The KIND a type filter restricts to ('rule' / 'context'), or null for 'all'. A
// Rule-* filter shows ONLY rules; a Context-* filter shows ONLY context — the other
// kind is HIDDEN (not just faded). The specific tag / sub-type still FADES within.
function typeFilterKind() {
  const ft = curFilterType();
  return ft === 'all' ? null : ft.split(':')[0];
}
function visibleRules() {
  if (S.mode === 'relation') return S.rules;
  const k = typeFilterKind();
  return S.rules.filter(r => matchesSrc(r) && (!k || ruleKind(r) === k));
}

function setFilterSrc(v) {
  if (v === curFilterSrc()) return;
  S.filterSrc[S.mode] = v; localStorage.setItem('filterSrc.' + S.mode, v);   // per-mode
  afterFilterChange();
}
function setFilterType(v) {
  if (v === curFilterType()) return;
  S.filterType[S.mode] = v; localStorage.setItem('filterType.' + S.mode, v);   // per-mode
  afterFilterChange();
}
function afterFilterChange() {
  // the source filter HIDES — if the focused rule is now hidden, collapse it.
  if (S.focusedRuleId && !visibleRules().some(r => r.id === S.focusedRuleId)) S.focusedRuleId = null;
  renderViewer();        // source-hidden rules drop out of the document; type/search fade within
  renderRightPanel();    // re-render the rule list + filter selects
  scrollToFirstMatch();  // jump to the first item in the chosen filter
}
// Bring the user to the first item matching the active filter — scrolls both the rule
// list and the document to it. (Same idea as the search box's auto-scroll.)
function scrollToFirstMatch() {
  let vis = visibleRules();
  if (filterActive()) vis = vis.filter(matchesFilter);
  const first = vis[0];
  if (!first) return;
  document.getElementById('rl-' + first.id)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  scrollDocToNode(first.id);
}
// Live keyword search: re-fade matching/non-matching cards IN PLACE (so the search box
// keeps focus while typing) and re-fade the document. Full re-renders honour S.search
// via matchesFilter too, so the two stay consistent.
let _searchScrollTimer = null;
function liveSearch(val) {
  S.search = val;
  const vis = visibleRules();         // the source-filtered set the list is showing
  const active = filterActive();
  let match = 0;
  for (const r of vis) {
    const ok = matchesFilter(r);
    if (ok) match++;
    document.getElementById('rl-' + r.id)?.classList.toggle('rl-faded', active && !ok);
  }
  const head = document.querySelector('.rl-head');
  if (head) head.textContent = `${vis.length} rule${vis.length === 1 ? '' : 's'}${active ? ` · ${match} match` : ''}`;
  renderViewer();        // fade the document highlights to match
  // jump the document to the FIRST matching rule (debounced so it settles after you pause
  // typing rather than lurching on every keystroke). rules are in document order.
  clearTimeout(_searchScrollTimer);
  _searchScrollTimer = setTimeout(() => {
    if (!(S.search || '').trim()) return;
    const first = visibleRules().find(r => matchesFilter(r) && getRuleSpans(r).length);
    if (first) scrollDocToNode(first.id);
  }, 180);
}

// blend rgba backgrounds — more overlap → more opaque
function parseRgba(s) {
  const m = s.match(/rgba?\((\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?),?\s*(\d*\.?\d+)?\)/);
  return m ? [+m[1], +m[2], +m[3], m[4] !== undefined ? +m[4] : 1] : [200, 200, 220, 0.18];
}
function blendBgs(bgs) {
  if (bgs.length === 1) return bgs[0];
  const vals = bgs.map(parseRgba);
  const r = Math.round(vals.reduce((s, v) => s + v[0], 0) / vals.length);
  const g = Math.round(vals.reduce((s, v) => s + v[1], 0) / vals.length);
  const b = Math.round(vals.reduce((s, v) => s + v[2], 0) / vals.length);
  const baseA = vals.reduce((s, v) => s + v[3], 0) / vals.length;
  const a = Math.min(0.7, baseA * Math.sqrt(bgs.length));
  return `rgba(${r},${g},${b},${a.toFixed(2)})`;
}
// Scale the alpha of an rgba() string (for the faded relation-mode highlights).
function fadeRgba(c, mult) {
  const v = parseRgba(c);
  return `rgba(${v[0]},${v[1]},${v[2]},${(v[3] * mult).toFixed(3)})`;
}

// ─── Resizable inspector panel ───────────────────────────────
function setInspWidth(px, save=true) {
  const layout = document.querySelector('.layout');
  const filePanel = document.querySelector('.file-panel');
  const runsPanel = document.querySelector('.runs-panel');
  const sideW = (filePanel ? filePanel.clientWidth : 0) + (runsPanel ? runsPanel.clientWidth : 0);
  const maxW = layout
    ? Math.max(INSP_MIN, Math.min(INSP_MAX, layout.clientWidth - sideW - 340 - 8))
    : INSP_MAX;
  const width = clamp(Math.round(px), INSP_MIN, maxW);
  document.documentElement.style.setProperty('--insp-panel-width', `${width}px`);
  if (save) localStorage.setItem(INSP_WIDTH_KEY, String(width));
}
function initResizablePanel() {
  const saved = parseInt(localStorage.getItem(INSP_WIDTH_KEY) || '', 10);
  setInspWidth(Number.isNaN(saved) ? 420 : saved, false);
  const resizer = document.getElementById('panelResizer');
  const layout = document.querySelector('.layout');
  if (!resizer || !layout) return;
  function onMove(e) { setInspWidth(layout.getBoundingClientRect().right - e.clientX); }
  function stop() {
    document.body.classList.remove('resizing'); resizer.classList.remove('active');
    window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', stop);
  }
  resizer.addEventListener('mousedown', e => {
    e.preventDefault(); document.body.classList.add('resizing'); resizer.classList.add('active');
    window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', stop);
  });
}

// Load the per-mode judge config for the CURRENT annotator: reset to built-in
// defaults, then apply any saved config (judge panel + threshold + prompt). The
// config is stored as one JSON blob per mode under judge_cfg_<mode>. Re-run
// whenever the annotator changes (config is per-person).
async function loadJudgeSettings() {
  S.judgeCfg = { extract: defaultJudgeCfg('extract'), label: defaultJudgeCfg('label'), relation: defaultJudgeCfg('relation') };
  const aq = S.userName ? `?annotator=${encodeURIComponent(S.userName)}` : '';
  const settings = await api('/api/settings' + aq);
  if (settings && !settings.error) {
    for (const m of MODE_DEFS) {
      const raw = settings[m.key];
      if (!raw) continue;
      try {
        const cfg = JSON.parse(raw);
        const judges = Array.isArray(cfg.judges) && cfg.judges.length
          ? cfg.judges.map(j => (typeof j === 'string'
              ? { model: j || 'sonar' }
              : { model: j.model || 'sonar' }))
          : S.judgeCfg[m.id].judges;
        S.judgeCfg[m.id] = {
          judges,
          threshold: Math.max(1, Math.min(parseInt(cfg.threshold, 10) || Math.ceil(judges.length / 2), judges.length)),
          prompt: (typeof cfg.prompt === 'string' && cfg.prompt.trim()) ? cfg.prompt : m.deflt,
        };
      } catch (e) { /* leave default */ }
    }
  }
}

// Normalise /api/judge-data into S.judge, indexing votes by rule id and by edge
// so the vote rings + inspection panel can look them up cheaply.
function normalizeJudgeData(data) {
  S.judge = { extract: null, label: null, relation: null };
  if (!data || data.error) return;
  for (const mode of ['extract', 'label', 'relation']) {
    const info = data[mode];
    if (!info) continue;
    const byRule = {}, byEdge = {};
    for (const v of (info.votes || [])) {
      if (v.rule_id) (byRule[v.rule_id] = byRule[v.rule_id] || []).push(v);
      if (v.source_id && v.target_id) {
        const k = v.source_id + '::' + v.target_id;
        (byEdge[k] = byEdge[k] || []).push(v);
      }
    }
    info.byRule = byRule; info.byEdge = byEdge;
    S.judge[mode] = info;
  }
}

// ─── Boot ────────────────────────────────────────────────────
async function init() {
  initResizablePanel();
  await loadAnnotators();
  await loadJudgeSettings();
  const files = await api(filesUrl());
  if (files.error) { return; }
  S.allFiles = files;
  document.getElementById('fileCountLabel').textContent = files.length;
  renderFileList(files);
  renderModeToggle();   // reflect the persisted Rule/Relation mode
  // Click empty space (in the document margins or in the inspector) to de-select the
  // focused rule. Attached once — #viewerBody / #inspector persist across re-renders.
  document.getElementById('viewerBody').addEventListener('click', onViewerBodyClick);
  document.getElementById('inspector').addEventListener('click', onInspectorClick);
}

// De-select on a click in the viewer that isn't on a highlight and isn't a drag.
// Empty space INSIDE <pre> is handled by the <pre> click listener; this catches the
// gutter / area below the text. (Relation mode keeps its own click-to-pick UX.)
function onViewerBodyClick(e) {
  if (S.mode === 'relation' || S.editingRuleId) return;
  if (e.target.closest('.rule-hl')) return;       // highlight click focuses a rule
  if (e.target.closest('#contentPre')) return;    // empty space in <pre> handled there
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;            // a drag-select isn't a deselect click
  if (S.focusedRuleId) setFocusedRule(null);
}
// De-select on a click in the inspector that isn't on a rule card or a control.
function onInspectorClick(e) {
  if (S.mode === 'relation') return;
  if (e.target.closest('.rl-item, .rl-headbar, input, select, textarea, button')) return;
  if (S.focusedRuleId) setFocusedRule(null);
}

// ─── Annotators ──────────────────────────────────────────────
function filesUrl() {
  return S.userName ? `/api/files?annotator=${encodeURIComponent(S.userName)}` : '/api/files';
}

async function loadAnnotators() {
  const list = await api('/api/annotators');
  S.annotators = Array.isArray(list) ? list : [];
  // keep a sensible active annotator
  if (!S.userName && S.annotators.length) S.userName = S.annotators[0];
  renderAnnotatorSelect();
}

function renderAnnotatorSelect() {
  const sel = document.getElementById('annotatorSelect');
  if (!sel) return;
  const names = [...S.annotators];
  // include the current annotator even if they have no rows in this DB yet
  if (S.userName && !names.includes(S.userName)) names.unshift(S.userName);
  const opts = names.map(a =>
    `<option value="${esc(a)}"${a === S.userName ? ' selected' : ''}>${esc(a)}</option>`).join('');
  // A disabled placeholder when nobody is selected, so "＋ New annotator…" is ALWAYS a
  // distinct value — picking it always fires onchange (the old code pre-selected
  // __new__, so re-picking it did nothing and you couldn't add the first annotator).
  const placeholder = S.userName ? '' : `<option value="" disabled selected hidden>Select annotator…</option>`;
  sel.innerHTML = placeholder + opts + `<option value="__new__">＋ New annotator…</option>`;
}

async function onAnnotatorChange(v) {
  if (v === '__new__') { addAnnotatorPrompt(); return; }   // modal handles the rest
  S.userName = v;
  localStorage.setItem('annotatorName', S.userName);
  renderAnnotatorSelect();
  await refreshForAnnotator();
}

// Inline "new annotator" modal (replaces the native prompt(), which can be blocked /
// not fire). Creates the annotator, switches to it, and reloads their view.
function addAnnotatorPrompt() {
  document.getElementById('annotModal')?.remove();
  const modal = document.createElement('div');
  modal.id = 'annotModal'; modal.className = 'modal-backdrop';
  modal.innerHTML = `<div class="confirm-card">
    <div class="confirm-title">New annotator</div>
    <input id="annotNameInput" class="name-input" autocomplete="off" spellcheck="false"
      placeholder="Annotator name" style="width:100%;padding:8px 10px;margin:12px 0;font-size:14px;border:1px solid #c7c7e0;border-radius:8px">
    <div class="confirm-actions">
      <button class="confirm-cancel">Cancel</button>
      <button class="confirm-ok">Add</button>
    </div></div>`;
  document.body.appendChild(modal);
  const inp = modal.querySelector('#annotNameInput'); inp.focus();
  const close = (restore) => {
    modal.remove();
    document.removeEventListener('keydown', onKey, true);
    if (restore) renderAnnotatorSelect();   // put the <select> back to a valid value
  };
  const submit = async () => {
    const name = inp.value.trim();
    if (!name) { inp.focus(); return; }
    close(false);
    const res = await api('/api/annotators', 'POST', { name });
    if (res && res.error) { renderAnnotatorSelect(); return; }
    S.userName = name;
    if (!S.annotators.includes(name)) S.annotators.push(name);
    S.annotators.sort();
    localStorage.setItem('annotatorName', name);
    renderAnnotatorSelect();
    await refreshForAnnotator();
  };
  const onKey = e => {
    if (e.key === 'Escape') { e.stopPropagation(); close(true); }
    else if (e.key === 'Enter') { e.stopPropagation(); e.preventDefault(); submit(); }
  };
  document.addEventListener('keydown', onKey, true);
  modal.addEventListener('mousedown', e => { if (e.target === modal) close(true); });
  modal.querySelector('.confirm-cancel').onclick = () => close(true);
  modal.querySelector('.confirm-ok').onclick = submit;
}

// Reload the file list (counts) and the current file's rules for the active annotator.
async function refreshForAnnotator() {
  await loadJudgeSettings();   // judge prompts are per-annotator — load this person's
  const files = await api(filesUrl());
  if (Array.isArray(files)) { S.allFiles = files; renderFiles(); }
  loadFileComment();   // the comment is per-annotator — refetch on switch
  if (S.currentFile) {
    // Batches are SHARED (same list), but the per-user batch pick + labels/relations follow the
    // new annotator — re-pick the default batch and reload everything scoped to (batch, user).
    const id = S.currentFile.id;
    const bs = await api(`/api/batches/${id}`);
    S.batches = Array.isArray(bs) ? bs : [];
    S.batchId = pickDefaultBatch(id);
    S.explore = { active: false, accepted: [], candidates: [], judgeTotal: 0, threshold: 1 };
    const aq = scopeQS();
    const [rules, relations, jdata] = await Promise.all([
      api(`/api/rules/${id}${aq}`), api(`/api/relations/${id}${aq}`), api(`/api/judge-data/${id}${aq}`),
    ]);
    if (Array.isArray(rules)) { S.rules = rules; sortRules(); }
    S.relations = Array.isArray(relations) ? relations : [];
    normalizeJudgeData(jdata);
    S.focusedRuleId = null; S.selection = null; S.toolMode = false; S.undoStack = [];
    S.relSource = S.relTarget = S.focusedRelId = null;
    document.getElementById('addBtn').disabled = true;
    document.getElementById('judgeBtn').classList.remove('active');
    renderRunsPanel();
    renderJudgeModal();
    renderViewer();
    renderRightPanel();
    renderRunsModal();
  }
}

// ─── File list ───────────────────────────────────────────────
function renderFileList(files) {
  const el = document.getElementById('fileList');
  if (!files.length) { el.innerHTML = '<div class="insp-empty">No files</div>'; return; }
  const idxMap = {};
  S.allFiles.forEach((f, i) => idxMap[f.id] = i + 1);
  el.innerHTML = files.map(f => {
    const name = f.repo_name ? f.repo_name.split('/').pop()
      : (f.source_url || f.id).split('/').pop() || f.id;
    // Count badges: red ✎ = human labels; machine ⚖ = blue for LLM extraction, GREEN
    // once a "revise" pass has been run on the file.
    const badge =
      ((f.hand_count || 0) ? `<span class="badge hand" title="${f.hand_count} human label${f.hand_count === 1 ? '' : 's'}">✎ ${f.hand_count}</span>` : '') +
      ((f.llm_count  || 0) ? `<span class="badge ${f.revised ? 'revised' : 'llm'}" title="${f.llm_count} ${f.revised ? 'revised' : 'LLM'} label${f.llm_count === 1 ? '' : 's'}">⚖ ${f.llm_count}</span>` : '');
    const active = S.currentFile?.id === f.id ? ' active' : '';
    return `<div class="file-item${active}" id="fi-${f.id}" onclick="selectFile('${f.id}')">
      <div class="file-idx">${idxMap[f.id] || '?'}</div>
      <div class="file-info">
        <div class="file-name" title="${esc(f.source_url || f.id)}">${esc(name)}</div>
        <div class="file-meta">
          <span>${esc(f.file_type || '—')}</span>
          <span>${fmtSize(f.content_len)}</span>
          ${badge}
        </div>
      </div>
    </div>`;
  }).join('');
}

function filterFiles(q) {
  q = (q || '').toLowerCase();
  renderFileList(q
    ? S.allFiles.filter(f =>
        (f.repo_name || '').toLowerCase().includes(q) ||
        (f.source_url || '').toLowerCase().includes(q) ||
        (f.file_type || '').toLowerCase().includes(q))
    : S.allFiles);
}

// Re-render the file list HONOURING the current filter box — so selecting a file or switching
// annotator doesn't reset an active search; it persists until the user clears the box.
function renderFiles() {
  filterFiles(document.getElementById('fileSearch')?.value || '');
}

// ─── Select file ─────────────────────────────────────────────
function batchKey(fid) { return 'batch.' + (S.userName || '') + '.' + fid; }
// Query string scoping every per-file fetch to the current annotator + selected batch.
function scopeQS() {
  const p = [];
  if (S.userName) p.push('annotator=' + encodeURIComponent(S.userName));
  if (S.batchId)  p.push('batch=' + encodeURIComponent(S.batchId));
  return p.length ? '?' + p.join('&') : '';
}
function pickDefaultBatch(fid) {
  if (!S.batches.length) return null;
  const want = localStorage.getItem(batchKey(fid));
  if (want && S.batches.some(b => b.batch_id === want)) return want;
  return S.batches[0].batch_id;   // newest
}
async function selectFile(id) {
  if (S.judgeRunning) return;   // locked while a judge run is in flight
  // Load the file + its SHARED batch history first, choose the active batch, then load that
  // batch's rules/relations/votes (extraction is shared; labels/relations are per-user).
  const [file, batches] = await Promise.all([api(`/api/file/${id}`), api(`/api/batches/${id}`)]);
  if (file.error) return;
  S.currentFile = file;
  S.batches = Array.isArray(batches) ? batches : [];
  S.batchId = pickDefaultBatch(id);
  S.judgeList = []; S.judgeSel = null; S.judgeExpanded = null;   // explorer is per-file
  S.explore = { active: false, accepted: [], candidates: [], judgeTotal: 0, threshold: 1 };
  const aq = scopeQS();
  const [rules, relations, jdata] = await Promise.all([
    api(`/api/rules/${id}${aq}`), api(`/api/relations/${id}${aq}`), api(`/api/judge-data/${id}${aq}`),
  ]);
  S.rules = Array.isArray(rules) ? rules : []; sortRules();
  refreshFileBadge(S.currentFile && S.currentFile.id);   // sync the open file's count tag
  S.relations = Array.isArray(relations) ? relations : [];
  normalizeJudgeData(jdata);
  S.relSource = S.relTarget = S.focusedRelId = null;
  S.selection = null; S.focusedRuleId = null; S.toolMode = false; S.inspectorOpen = false; S.search = '';
  S.editingRuleId = null; S.editSelection = null;
  S.undoStack = [];   // undo history is per file
  S.commentMode = false; S.fileComment = '';
  S.runsOpen = false;
  document.getElementById('addBtn').disabled = true;
  document.getElementById('judgeBtn').classList.remove('active');
  document.getElementById('commentBtn').classList.remove('active');
  setSelInfo(null);
  renderFiles();
  renderRunsPanel();
  renderViewerHead(file);
  renderViewer();
  document.getElementById('viewerBody').scrollTop = 0;   // new file → start at the top
  renderRightPanel();
  renderJudgeModal();     // close the judge modal if it was open
  renderCommentModal();   // close the comment panel if it was open
  renderRunsModal();      // close the runs panel if it was open
  renderRunsBtn();        // reset the ⚖ Runs button (explore was cleared for the new file)
  renderModeToggle();     // apply +Add visibility for the current mode
  renderRelBuild();       // hide the relation-build bar for the new file
  loadFileComment();      // async; fills the green has-comment indicator
}

// Switch the SELECTED shared batch: reload that batch's rules + this user's labels/relations/votes.
// (Extraction is shared; labels/relations are per-user, scoped to the batch.)
async function selectBatch(batchId) {
  if (S.judgeRunning || !S.currentFile || batchId === S.batchId) return;
  S.batchId = batchId;
  S.explore = { active: false, allSpans: [], accepted: [], candidates: [], judgeTotal: 0, threshold: 1 };   // leave the consensus view
  S.runsOpen = false; S.judgeList = []; S.judgeSel = null;   // close the stale Runs modal; judges reload for the new batch
  localStorage.setItem(batchKey(S.currentFile.id), batchId);
  const id = S.currentFile.id, aq = scopeQS();
  const [rules, relations, jdata] = await Promise.all([
    api(`/api/rules/${id}${aq}`), api(`/api/relations/${id}${aq}`), api(`/api/judge-data/${id}${aq}`),
  ]);
  S.rules = Array.isArray(rules) ? rules : []; sortRules();
  refreshFileBadge(S.currentFile && S.currentFile.id);   // sync the open file's count tag
  S.relations = Array.isArray(relations) ? relations : [];
  normalizeJudgeData(jdata);
  S.focusedRuleId = null; S.selection = null; S.relSource = S.relTarget = S.focusedRelId = null;
  S.editingRuleId = null; S.editSelection = null; S.undoStack = [];
  document.getElementById('addBtn').disabled = true;
  setSelInfo(null);
  renderRunsPanel(); renderViewer(); renderRightPanel(); renderJudgeModal(); renderRunsModal();
}

function fmtBatchTime(ts) {
  try { return new Date((ts || '').replace(' ', 'T') + 'Z').toLocaleString([], {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'}); }
  catch (e) { return ts || ''; }
}
// The "Runs" toggle in the top bar: a dropdown of the file's SHARED extraction runs. The
// selected batch drives the view (its shared spans + this user's labels/relations).
function renderRunsPanel() {
  renderRunsBtn();
  const sel = document.getElementById('runSelect');
  if (!sel) return;
  if (!S.currentFile || !S.batches.length) {
    sel.innerHTML = '<option value="">— no runs yet —</option>';
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  sel.innerHTML = S.batches.map(b => {
    const models = (b.models || []).map(prettyModel).join(', ');
    const lab = `${fmtBatchTime(b.created_at)}${b.mode === 'revise' ? ' · revise' : ''} · ${b.rule_count}`
              + ` · ${b.creator || '—'}${models ? ' [' + models + ']' : ''}`;
    return `<option value="${b.batch_id}"${b.batch_id === S.batchId ? ' selected' : ''}>${esc(lab)}</option>`;
  }).join('');
}

// The top-bar "⚖ Runs" button; lit with the live threshold while a consensus view is active.
function renderRunsBtn() {
  const btn = document.getElementById('runsBtn');
  if (!btn) return;
  // Only lit while the overlay is actually shown (Extract stage); Label/Relation hide it.
  if (S.explore && S.explore.active && S.mode === 'extract') {
    btn.textContent = `⚖ ≥${S.explore.threshold}/${S.explore.judgeTotal}`;
    btn.classList.add('active');
  } else {
    btn.textContent = '⚖ Runs';
    btn.classList.remove('active');
  }
}

// ─── Runs / judge-consensus explorer ─────────────────────────────────────────
// The Runs panel lists EVERY judge result recorded for this file (grouped by model,
// expandable across re-runs) with a checkbox each. The checked judges' stored span
// votes are pooled and clustered; a span is "accepted" when >= threshold distinct
// checked judges proposed it. Pure recompute from judge_votes — NO LLM. View-only:
// it paints a read-only consensus overlay on the document (S.rules is untouched).
function selKey(j) { return j.run_id + ':' + j.judge_idx; }

async function loadJudges() {
  S.judgeList = [];
  if (!S.currentFile) return;
  const list = await api(`/api/judges/${S.currentFile.id}`);
  S.judgeList = Array.isArray(list) ? list : [];
  // Default selection = the judges of the most recent run; threshold = strict majority.
  if (!S.judgeSel || !S.judgeSel.size) {
    S.judgeSel = new Set();
    const newest = S.judgeList[0];
    if (newest) for (const j of S.judgeList.filter(x => x.run_id === newest.run_id)) S.judgeSel.add(selKey(j));
    S.selThreshold = majorityThreshold(S.judgeSel.size || 1);
  }
}

// Group judge results by model (each group keeps its run instances, newest first).
function judgeGroups() {
  const m = new Map();
  for (const j of (S.judgeList || [])) {
    if (!m.has(j.model)) m.set(j.model, []);
    m.get(j.model).push(j);
  }
  return [...m.entries()].map(([model, items]) => ({ model, items }))
    .sort((a, b) => prettyModel(a.model).localeCompare(prettyModel(b.model)));
}

async function toggleRuns() {
  if (!S.currentFile) return;
  S.runsOpen = !S.runsOpen;
  if (S.runsOpen) {
    if (!S.judgeList || !S.judgeList.length) await loadJudges();
    await recomputeExplore();   // paints the consensus overlay + lights the button
  }
  renderRunsModal();
}

function toggleJudge(runId, judgeIdx) {
  if (!S.judgeSel) S.judgeSel = new Set();
  const k = runId + ':' + judgeIdx;
  if (S.judgeSel.has(k)) S.judgeSel.delete(k); else S.judgeSel.add(k);
  S.selThreshold = Math.max(1, Math.min(S.selThreshold, S.judgeSel.size || 1));
  recomputeExplore().then(renderRunsModal);
}

function toggleExpand(model) {
  if (!S.judgeExpanded) S.judgeExpanded = new Set();
  if (S.judgeExpanded.has(model)) S.judgeExpanded.delete(model); else S.judgeExpanded.add(model);
  renderRunsModal();
}

// Live label while dragging (no fetch); the recompute fires on release (onchange).
function selThrLabel(v) {
  const N = (S.judgeSel && S.judgeSel.size) || 1;
  const k = Math.max(1, Math.min(parseInt(v, 10) || 1, N));
  const el = document.getElementById('selThrVal');
  if (el) el.innerHTML = `${k} / ${N} selected <small>(${Math.round(100 * k / N)}%)</small>`;
}
// Threshold changes need NO re-fetch — the pooled clusters are already loaded; we just
// re-split them. (Kept as a thin alias for any older caller.)
function applySelThreshold(v) { applyThresholdLive(v); }

// Re-split the pooled clusters at threshold K — CLIENT-SIDE, instant (no fetch). Drives the
// live slider: a cluster is accepted when vote_count >= K, else it's a below-threshold
// candidate. Updates the document overlay, the right-panel list, the Runs button, and the
// modal's label/footer IN PLACE (no renderRunsModal, so the slider keeps focus mid-drag).
function applyThresholdLive(v) {
  const E = S.explore;
  if (!E || !E.allSpans) { selThrLabel(v); return; }
  const N = (S.judgeSel && S.judgeSel.size) || E.judgeTotal || 1;
  const K = Math.max(1, Math.min(parseInt(v, 10) || 1, N));
  S.selThreshold = K;
  const accepted = [], candidates = [];
  for (const s of E.allSpans) ((s.vote_count || 0) >= K ? accepted : candidates).push(s);
  E.accepted = accepted; E.candidates = candidates; E.threshold = K; E.active = true;
  const lbl = document.getElementById('selThrVal');
  if (lbl) lbl.innerHTML = `${K} / ${N} selected <small>(${Math.round(100 * K / N)}%)</small>`;
  const foot = document.getElementById('runsThrFoot');
  if (foot) foot.textContent = `${accepted.length} accepted · ${candidates.length} below threshold`;
  renderRunsBtn(); renderViewer(); renderRightPanel();
}

// Pool the checked judges' votes → consensus clusters (view-only, no LLM). Fetches EVERY
// cluster once (threshold 1 → server returns them all); the slider then re-splits them
// client-side via applyThresholdLive, so dragging is instant. Re-runs only when the judge
// SELECTION changes (the clusters themselves change), not on threshold change.
async function recomputeExplore() {
  if (!S.currentFile) return;
  const selection = [...(S.judgeSel || [])].map(k => {
    const i = k.lastIndexOf(':');
    return { run_id: k.slice(0, i), judge_idx: parseInt(k.slice(i + 1), 10) };
  });
  if (!selection.length) {
    S.explore = { active: false, allSpans: [], accepted: [], candidates: [], judgeTotal: 0, threshold: S.selThreshold };
    S.exploreFocus = null;
    renderRunsBtn(); renderViewer(); renderRightPanel();
    return;
  }
  const res = await api(`/api/aggregate/${S.currentFile.id}`, 'POST', { selection, threshold: 1 });
  const all = [...((res && res.accepted) || []), ...((res && res.candidates) || [])];
  S.explore = {
    active: true,
    allSpans: all,
    accepted: [], candidates: [],
    judgeTotal: (res && res.judge_total) || selection.length,
    threshold: Math.max(1, Math.min(S.selThreshold, selection.length)),
  };
  S.exploreFocus = null;
  applyThresholdLive(S.explore.threshold);   // split at the current threshold + render
}

function resetExplore() {
  // Keep allSpans/judgeTotal so the slider stays live — dragging it re-activates the consensus
  // (applyThresholdLive sets active=true). Clearing only hides the overlay for now.
  const prev = S.explore || {};
  S.explore = { active: false, allSpans: prev.allSpans || [], accepted: [], candidates: [],
                judgeTotal: prev.judgeTotal || 0, threshold: 1 };
  S.exploreFocus = null;
  renderRunsBtn(); renderViewer(); renderRightPanel(); renderRunsModal();
}

// A relation-style donut for an extract span: `n` of `judge_total` segments filled in the
// kind colour, the rest grey. (Extract votes have no per-judge breakdown, so this is the
// aggregate agreement, not a per-model ring.)
function extractRingHTML(n, m, kind, eid) {
  m = Math.max(m || 0, n || 0, 1);
  const col = EXTRACT_COL[kind === 'context' ? 'context' : 'rule'].act;
  const grey = 'rgba(150,150,170,0.22)';
  const seg = 100 / m, stops = [];
  for (let i = 0; i < m; i++)
    stops.push(`${i < n ? col : grey} ${(i * seg).toFixed(2)}% ${((i + 1) * seg).toFixed(2)}%`);
  const click = eid ? ` onclick="event.stopPropagation();openExploreVotes('${eid}')"` : '';
  return `<span class="vote-ring" title="${n}/${m} judges proposed this — click for each model's decision"${click} style="background:conic-gradient(${stops.join(',')})"></span>`;
}

// Ring click: every SELECTED judge's decision for this consensus span (rule / context /
// didn't propose) — the per-model breakdown for the current view, from /api/aggregate voters.
function openExploreVotes(eid) {
  const E = S.explore || {};
  const span = [...(E.accepted || []), ...(E.candidates || [])].find(s => (s.char_start + '-' + s.char_end) === eid);
  if (!span) return;
  const voters = {};
  for (const v of (span.voters || [])) voters[v.run_id + ':' + v.judge_idx] = v;
  const sel = (S.judgeList || []).filter(j => S.judgeSel && S.judgeSel.has(j.run_id + ':' + j.judge_idx));
  const rows = sel.map(j => {
    const v = voters[j.run_id + ':' + j.judge_idx];
    return { model: j.model, time: j.created_at, kind: v ? v.kind : null, voted: !!v };
  }).sort((a, b) => (b.voted - a.voted) || prettyModel(a.model).localeCompare(prettyModel(b.model)));
  const content = S.currentFile?.content || '';
  const quote = content.slice(span.char_start, span.char_end).replace(/\s+/g, ' ').trim();
  const colOf = k => k === 'context' ? '#a16207' : (k === 'rule' ? '#15803d' : '#b0b0c0');
  const body = rows.map(r => `<tr>
    <td class="vi-model">${esc(prettyModel(r.model))}</td>
    <td class="vi-vote" style="color:${colOf(r.kind)}">${r.voted ? r.kind.toUpperCase() : '— no span'}</td>
    <td class="vi-rat">${esc(fmtBatchTime(r.time))}</td></tr>`).join('');
  document.getElementById('exploreVotes')?.remove();
  const modal = document.createElement('div');
  modal.id = 'exploreVotes'; modal.className = 'modal-backdrop';
  modal.addEventListener('mousedown', e => { if (e.target === modal) modal.remove(); });
  modal.innerHTML = `<div class="modal-card vi-card">
    <div class="modal-head"><span class="tool-title">Model decisions · extract</span>
      <span style="font-size:11px;color:#9090b0;margin-left:6px">${span.vote_count}/${E.judgeTotal} agreed ${esc(span.kind)} · accept ≥ ${E.threshold}</span>
      <div style="flex:1"></div>
      <button class="insp-exit" onclick="document.getElementById('exploreVotes').remove()" title="Close (Esc)">✕</button></div>
    <div class="modal-body" style="overflow:auto;display:block">
      <div class="vi-quote">${esc(quote)}</div>
      <table class="vi-table"><thead><tr><th>Judge</th><th>Decision</th><th>Run</th></tr></thead>
      <tbody>${body}</tbody></table>
    </div></div>`;
  document.body.appendChild(modal);
}

function setExploreKind(v) { S.exploreKind = v; renderExploreList(); }

// Link a consensus span <-> its card: highlight + scroll both ways (view-only).
function focusExplore(eid) {
  S.exploreFocus = (S.exploreFocus === eid) ? null : eid;
  document.querySelectorAll('#contentPre [data-eid]').forEach(el =>
    el.classList.toggle('exp-focused', el.dataset.eid === S.exploreFocus));
  renderExploreList();
  if (S.exploreFocus) {
    document.getElementById('ex-' + S.exploreFocus)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    document.querySelector(`#contentPre [data-eid="${S.exploreFocus}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

// Right-panel list for the consensus explorer: accepted spans as cards with an agreement
// ring; below-threshold candidates shown (shaded) only once a kind/category is chosen.
function renderExploreList() {
  const el = document.getElementById('inspector');
  if (!el) return;
  const E = S.explore || {};
  const acc = E.accepted || [], cand = E.candidates || [], m = E.judgeTotal || 0;
  const content = S.currentFile?.content || '';
  const kind = S.exploreKind || 'all';
  const kindOf = s => (s.kind === 'context' ? 'context' : 'rule');
  const nRule = acc.filter(s => kindOf(s) === 'rule').length;
  const nCtx = acc.filter(s => kindOf(s) === 'context').length;
  const fAcc = acc.filter(s => kind === 'all' || kindOf(s) === kind).sort((a, b) => a.char_start - b.char_start);
  const showCand = kind !== 'all';
  const fCand = (showCand ? cand.filter(s => kindOf(s) === kind) : []).sort((a, b) => a.char_start - b.char_start);
  const fbtn = (v, label, n) => `<button class="ex-fbtn${kind === v ? ' active' : ''}" onclick="setExploreKind('${v}')">${label}<span class="ex-fn">${n}</span></button>`;
  const head = `<div class="rl-headbar">
    <div class="rl-head-top"><div class="rl-head">${acc.length} accepted${showCand ? ` · ${fCand.length} below` : ''}</div></div>
    <div class="ex-filter">${fbtn('all', 'All', acc.length)}${fbtn('rule', 'Rules', nRule)}${fbtn('context', 'Context', nCtx)}</div>
    <div class="ex-hint">Consensus of the selected judges (view-only).${kind === 'all' ? ' Pick a kind to also see below-threshold spans.' : ''}</div>
  </div>`;
  const card = (s, isCand) => {
    const k = kindOf(s), eid = s.char_start + '-' + s.char_end;
    const focused = S.exploreFocus === eid;
    const line = content.slice(0, s.char_start).split('\n').length;
    const txt = content.slice(s.char_start, s.char_end).replace(/\s+/g, ' ').trim();
    const ring = extractRingHTML(s.vote_count || 0, m, k, eid);
    return `<div class="rl-item ex-card${isCand ? ' ex-cand' : ''}${focused ? ' active' : ''}" id="ex-${eid}" style="${rcVars({ bdr: EXTRACT_COL[k].act, bg: EXTRACT_COL[k].light })}" onclick="focusExplore('${eid}')">
      <div class="rl-bar"></div>
      <div class="rl-body"><div class="rl-header">
        <div class="rl-top"><span class="rl-kind ${k}">${k.toUpperCase()}</span>${isCand ? '<span class="ex-below">below</span>' : ''}<span class="ex-pos">Line ${line}</span>
          <span class="rl-flags rl-ring-wrap">${ring}<span class="rl-ring-cnt">${s.vote_count || 0}/${m}</span></span></div>
        <div class="rl-text">${esc(txt.slice(0, 90))}${txt.length > 90 ? '…' : ''}</div>
      </div></div>
    </div>`;
  };
  const cards = fAcc.map(s => card(s, false)).join('') + fCand.map(s => card(s, true)).join('');
  el.innerHTML = head + (cards || '<div class="insp-empty">No accepted spans for this kind.</div>');
}

function renderRunsModal() {
  let modal = document.getElementById('runsModal');
  if (!S.runsOpen || !S.currentFile) { if (modal) modal.remove(); return; }
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'runsModal';
    modal.className = 'modal-backdrop runs-backdrop';
    modal.addEventListener('mousedown', e => { if (e.target === modal) toggleRuns(); });
    document.body.appendChild(modal);
  }
  const f = S.currentFile;
  const fileName = f.repo_name ? f.repo_name.split('/').pop()
    : (f.source_url || f.id).split('/').pop() || f.id;
  if (!S.judgeSel) S.judgeSel = new Set();
  if (!S.judgeExpanded) S.judgeExpanded = new Set();
  const groups = judgeGroups();

  const judgeHTML = groups.length ? groups.map(g => {
    const items = g.items;
    const selN = items.filter(j => S.judgeSel.has(selKey(j))).length;
    const expanded = S.judgeExpanded.has(g.model);
    const head = `<div class="je-model je-exp" onclick="toggleExpand('${esc(g.model)}')">
        <span class="je-caret">${expanded ? '▾' : '▸'}</span>
        <span class="je-mname">${esc(prettyModel(g.model))}</span>
        <span class="je-count">${selN}/${items.length}</span>
      </div>`;
    const leaves = expanded ? items.map(j => `
        <div class="je-run">
          <input type="checkbox" class="je-cb" ${S.judgeSel.has(selKey(j)) ? 'checked' : ''}
                 onchange="toggleJudge('${esc(j.run_id)}', ${j.judge_idx})">
          <span class="je-time">${esc(fmtBatchTime(j.created_at))}</span>
          ${j.temperature != null ? `<span class="je-temp" title="sampling temperature">temp ${Number.isInteger(j.temperature) ? j.temperature.toFixed(1) : j.temperature}</span>` : ''}
          <span class="je-spans">${j.span_count} span${j.span_count === 1 ? '' : 's'}</span>
        </div>`).join('') : '';
    return `<div class="je-group">${head}${leaves}</div>`;
  }).join('') : '<div class="insp-empty">No LLM judge runs recorded for this file.</div>';

  const N = S.judgeSel.size;
  const K = Math.max(1, Math.min(S.selThreshold, N || 1));
  const E = S.explore || { accepted: [], candidates: [], active: false, judgeTotal: 0 };

  const thrBlock = N >= 1 ? `
      <div class="runs-thr">
        <div class="runs-thr-head">Acceptance threshold <span class="runs-muted">· ${N} judge${N === 1 ? '' : 's'} selected · no LLM</span></div>
        <div class="thr-row">
          <span class="lbl">Accept ≥</span>
          <input type="range" id="selThrRange" min="1" max="${N}" value="${K}"
                 oninput="applyThresholdLive(this.value)">
          <span class="thr-val" id="selThrVal">${K} / ${N} selected <small>(${Math.round(100 * K / N)}%)</small></span>
        </div>
        <div class="runs-thr-foot">
          <span class="runs-muted" id="runsThrFoot">${(E.accepted || []).length} accepted · ${(E.candidates || []).length} below threshold</span>
          ${E.active ? `<button class="btn ghost" onclick="resetExplore()">↺ Clear view</button>` : ''}
        </div>
      </div>` : `<div class="runs-thr"><span class="runs-muted">Check one or more judges to see their consensus.</span></div>`;

  modal.innerHTML = `
    <div class="modal-card runs-card">
      <div class="modal-head">
        <span class="tool-title">Runs · judges</span>
        <span class="runs-sub">${esc(fileName)}</span>
        <div style="flex:1"></div>
        <button class="insp-exit" onclick="toggleRuns()" title="Close (Esc)">✕</button>
      </div>
      <div class="modal-body" style="overflow:auto;display:block">
        <div class="je-hint">Check the judge results to pool, then set the threshold. The document shows the accepted consensus (view-only).</div>
        <div class="je-list">${judgeHTML}</div>
        ${thrBlock}
      </div>
    </div>`;
}

// View-only consensus overlay painter (used by renderContent when S.explore.active).
// Consensus overlay painted over the rendered DOM (Extract stage only).
function paintExplore(map) {
  const E = S.explore, content = S.currentFile.content;
  const ivs = [];
  for (const s of (E.accepted || []))   if (s.char_end > s.char_start) ivs.push({ a: s.char_start, b: s.char_end, acc: s });
  for (const s of (E.candidates || [])) if (s.char_end > s.char_start) ivs.push({ a: s.char_start, b: s.char_end, cand: s });
  if (!ivs.length) return;
  const pts = new Set([0, content.length]);
  for (const iv of ivs) { pts.add(iv.a); pts.add(iv.b); }
  const sorted = [...pts].filter(p => p >= 0 && p <= content.length).sort((x, y) => x - y);
  const jobs = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const p = sorted[i], q = sorted[i + 1]; if (q <= p) continue;
    const cover = ivs.filter(iv => iv.a <= p && iv.b >= q);
    const acc = cover.filter(c => c.acc), cand = cover.filter(c => c.cand);
    if (acc.length || cand.length) jobs.push({ p, q, acc, cand });
  }
  for (let i = jobs.length - 1; i >= 0; i--) {        // descending source order
    const { p, q, acc, cand } = jobs[i];
    if (acc.length) {
      const sp = acc[0].acc, kind = sp.kind === 'context' ? 'context' : 'rule', eid = sp.char_start + '-' + sp.char_end;
      wrapSourceRange(map, p, q, span => {
        span.className = 'exp-acc' + (S.exploreFocus === eid ? ' exp-focused' : '');
        span.dataset.eid = eid; span.style.background = EXTRACT_COL[kind].act;
        span.title = `accepted ${kind} · ${sp.vote_count}/${E.judgeTotal} judges — click to locate`;
      });
    } else {
      const sp = cand[0].cand, kind = sp.kind === 'context' ? 'context' : 'rule', eid = sp.char_start + '-' + sp.char_end;
      wrapSourceRange(map, p, q, span => {
        span.className = 'cand-hl exp-cand' + (S.exploreFocus === eid ? ' exp-focused' : '');
        span.dataset.eid = eid; span.style.background = EXTRACT_COL[kind].light;
        span.title = `candidate ${kind} · ${sp.vote_count}/${E.judgeTotal} judges (below threshold) — click to locate`;
      });
    }
  }
}

// Eye = rendered preview; eye-with-slash = raw .md. Click toggles.
const EYE_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>`;
const EYE_OFF_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.9 4.24A9.1 9.1 0 0 1 12 4c6.5 0 10 7 10 7a13.2 13.2 0 0 1-1.67 2.43M6.6 6.6A13.3 13.3 0 0 0 2 11s3.5 7 10 7a9 9 0 0 0 4.5-1.2"/><path d="M14.1 14.1a3 3 0 0 1-4.2-4.2"/><path d="m2 2 20 20"/></svg>`;

function renderViewerHead(file) {
  const title = file.repo_name
    ? `${file.repo_name}  /  ${(file.source_url || '').split('/').pop()}`
    : (file.source_url || file.id).split('/').pop();
  document.getElementById('viewerHead').innerHTML = `
    <span class="viewer-title" title="${esc(file.source_url || '')}">${esc(title)}</span>
    <button class="vm-btn" id="viewModeBtn" onclick="toggleViewMode()"></button>
    ${file.source_url ? `<a href="${esc(file.source_url)}" target="_blank">↗ source</a>` : ''}
    <span style="font-size:11px;color:#aaa;flex-shrink:0">${fmtSize(file.content_len)}</span>
  `;
  updateViewModeBtn();
}

function updateViewModeBtn() {
  const b = document.getElementById('viewModeBtn');
  if (!b) return;
  const raw = S.viewMode === 'raw';
  b.classList.toggle('raw', raw);
  b.innerHTML = raw ? EYE_OFF_SVG : EYE_SVG;
  b.title = raw ? 'Showing raw .md (with line numbers) — click for rendered preview'
                : 'Showing rendered preview — click for raw .md (with line numbers)';
}

function toggleViewMode() {
  S.viewMode = (S.viewMode === 'raw') ? 'preview' : 'raw';
  localStorage.setItem('viewMode', S.viewMode);
  _renderedFor = null;            // force a full rebuild of the document body
  updateViewModeBtn();
  renderViewer();
}

// ─── Char ranges ─────────────────────────────────────────────
function getRuleCharRange(rule) {
  const content = S.currentFile?.content;
  if (!content) return null;
  const cs = rule.char_start, ce = rule.char_end;
  if (cs != null && cs !== '' && ce != null && ce !== '') {
    const a = Number(cs), b = Number(ce);
    if (Number.isFinite(a) && Number.isFinite(b) && b > a)
      return [clamp(Math.min(a, b), 0, content.length), clamp(Math.max(a, b), 0, content.length)];
  }
  // fallback: derive from line range
  const lsRaw = rule.line_start;
  if (lsRaw == null || lsRaw === '') return null;
  const leRaw = rule.line_end != null && rule.line_end !== '' ? rule.line_end : lsRaw;
  const ls = Math.max(1, Number(lsRaw)), le = Math.max(ls, Number(leRaw));
  if (!Number.isFinite(ls) || !Number.isFinite(le)) return null;
  const lines = content.split('\n');
  let off = 0;
  for (let i = 0; i < ls - 1 && i < lines.length; i++) off += lines[i].length + 1;
  const start = off;
  let end = off;
  for (let i = ls - 1; i < le && i < lines.length; i++) end += lines[i].length + 1;
  end = Math.min(end, content.length);
  return [start, Math.max(start, end)];
}

// ─── Viewer (document or tool) ───────────────────────────────
// Markdown is rendered (+ diagrams drawn) ONCE per file; mode/focus/filter changes
// only repaint highlights over the cached tree, so scroll position stays stable.
let _renderedFor = null, _renderedMode = null;
function renderViewer() {
  const body = document.getElementById('viewerBody');
  if (!S.currentFile) { body.innerHTML = '<div class="viewer-empty">← pick a file</div>'; _renderedFor = null; return; }
  if (S.viewMode === 'raw') renderRawViewer(body);
  else renderPreviewViewer(body);
}

// Preview: rendered markdown (VSCode preview engine). The render + diagrams happen
// ONCE per file; mode/focus/filter changes only repaint highlights over the cached
// tree, so scroll position stays stable.
function renderPreviewViewer(body) {
  const content = S.currentFile.content;
  const prevScroll = body.scrollTop;
  let pre = document.getElementById('contentPre');
  if (!pre || _renderedFor !== content || _renderedMode !== 'preview') {
    body.innerHTML = `<div class="content-pre markdown-body vscode-light" id="contentPre"></div>`;
    pre = document.getElementById('contentPre');
    pre.innerHTML = MD ? sanitizeRendered(MD.render(content)) : escHtml(content);
    _renderedFor = content; _renderedMode = 'preview';
    attachViewerHandlers(pre);
    renderMermaid(pre);                 // draw mermaid fenced diagrams (async, self-contained)
  }
  renderHighlights();                   // clears + rebuilds map + paints
  body.scrollTop = prevScroll;
}

// Raw: the .md source verbatim with a line-number gutter. Labels are the same
// stored char offsets, so they appear here too (string-based, like the original).
function renderRawViewer(body) {
  const content = S.currentFile.content;
  const prevScroll = body.scrollTop;
  const lineCount = (content.match(/\n/g) || []).length + 1;
  const lineNums = Array.from({ length: lineCount }, (_, i) => `<span class="line-num">${i + 1}</span>`).join('');
  body.innerHTML = `<div class="line-nums">${lineNums}</div><pre class="content-pre raw-pre" id="contentPre"></pre>`;
  const pre = document.getElementById('contentPre');
  pre.innerHTML = rawContentHTML(content, visibleRules());
  _renderedFor = content; _renderedMode = 'raw';
  document.getElementById('blockHandle')?.classList.remove('show');
  attachViewerHandlers(pre);
  body.scrollTop = prevScroll;
}

function attachViewerHandlers(pre) {
  if (pre._handlersAttached) return;
  pre._handlersAttached = true;

  // drag-select → Add is captured by a document-level 'mouseup' (added once below).
  pre.addEventListener('click', e => {
    if (e.target.closest?.('.block-handle')) return;          // handled by its own listener
    if (S.explore && S.explore.active) {
      const ex = e.target.closest?.('[data-eid]'); if (ex) focusExplore(ex.dataset.eid); return;
    }
    if (e.target.closest?.('a[href]')) e.preventDefault();    // links in rules don't navigate
    const span = e.target.closest?.('.rule-hl, .block-hl');
    if (S.mode === 'relation') {
      if (!span) return;
      const isTarget = e.metaKey || e.ctrlKey;               // plain = source, ⌘/Ctrl = target
      const sel = window.getSelection();
      if (!isTarget && sel && !sel.isCollapsed) return;
      if (isTarget) window.getSelection()?.removeAllRanges();
      pickRelNode(span, isTarget); return;
    }
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;   // (raw) native text selection handled on mouseup
    if (S.editingRuleId) { cancelRuleEdit(); return; }
    if (span) { focusSpan(span); return; }
    // Preview: an atomic block (chart/table/code) selects whole; prose clause
    // selection is handled on mousedown/drag. Only a click on empty space deselects.
    if (S.viewMode === 'preview') {
      const atomic = e.target.closest?.('#contentPre .mermaid-block[data-line], #contentPre table[data-line], #contentPre pre[data-line]');
      if (atomic) { selectBlockEl(atomic); return; }
      if (e.target.closest?.('#contentPre [data-line]')) return;   // prose: mousedown already selected the clause
    }
    clearSelection();
    if (S.focusedRuleId) setFocusedRule(null);
  });

  // ── Clause selection by press + drag (preview prose): press auto-selects the
  //    clause under the cursor; dragging beyond it extends clause-by-clause. ──
  pre.addEventListener('mousedown', e => {
    if (S.viewMode !== 'preview' || S.mode === 'relation' || e.button !== 0) return;
    if (e.target.closest?.('.block-handle, a[href], .rule-hl, .block-hl')) return;   // those have their own click behavior
    if (e.target.closest?.('#contentPre .mermaid-block[data-line], #contentPre table[data-line], #contentPre pre[data-line]')) return;  // atomic → click
    const map = buildOffsetMap(pre, S.currentFile.content, { includeHighlights: true });
    const clauses = clauseList();
    const c = clauseAtPoint(e.clientX, e.clientY, map, clauses);   // hit-test rendered rects (works on bold/headings)
    if (!c || c.atomic) return;
    _clauseDrag = { anchor: c, map, clauses, moved: false };
    selectClause(c);                                  // auto-select the clause on press
  });
  pre.addEventListener('mousemove', e => {
    if (!_clauseDrag) return;
    const c = clauseAtPoint(e.clientX, e.clientY, _clauseDrag.map, _clauseDrag.clauses);
    if (!c) return;
    const atAnchor = c.start === _clauseDrag.anchor.start && c.end === _clauseDrag.anchor.end;
    if (atAnchor) { if (_clauseDrag.moved) { selectClause(_clauseDrag.anchor); _clauseDrag.moved = false; } return; }
    _clauseDrag.moved = true;
    selectClauseRange(_clauseDrag.anchor, c, _clauseDrag.clauses, _clauseDrag.map);
  });

  // multi-segment hover: repaint EVERY segment sharing the hovered rule id(s).
  const setHover = (rids, on) => {
    pre.querySelectorAll('.rule-hl').forEach(el => {
      const ids = el.dataset.rids.split(',');
      if (!ids.some(id => rids.includes(id))) return;
      if (ids.includes(S.focusedRuleId)) return;            // focused stays at act
      el.style.background = on ? el.dataset.hov : el.dataset.bg;
    });
  };
  pre.addEventListener('mouseover', e => { const el=e.target.closest?.('.rule-hl'); if (el) setHover(el.dataset.rids.split(','), true); });
  pre.addEventListener('mouseout',  e => { const el=e.target.closest?.('.rule-hl'); if (el) setHover(el.dataset.rids.split(','), false); });

  if (S.viewMode !== 'raw') attachBlockHandle(pre);   // block grab-handle only in preview
}

// ─── Whole-block selection (handle in the margin + click on a chart) ───
// Atomic-block outline cursor (chart / table / code shown selected as a whole unit).
function setBlockCursor(el) {
  if (S._selBlockEl && S._selBlockEl !== el) S._selBlockEl.classList.remove('block-selected');
  S._selBlockEl = el || null;
  if (el) { el.classList.add('block-selected'); el.scrollIntoView({ block: 'nearest' }); }
}

// Ordered block units: atomic blocks (chart/table/code) + leaf prose blocks.
function navUnits() {
  const pre = document.getElementById('contentPre'); if (!pre) return [];
  const out = [];
  for (const el of pre.querySelectorAll('[data-line]')) {
    if (el.parentElement && el.parentElement.closest('.mermaid-block, table, pre')) continue;  // inside an atomic block
    if (el.matches('.mermaid-block, table, pre')) { out.push(el); continue; }                  // atomic block = one unit
    if (!el.querySelector('[data-line]')) out.push(el);                                         // leaf prose block
  }
  return out;
}

// Split a prose source slice into sentence-clause [start,end] ranges (absolute
// offsets). Boundary = . ! ? followed by whitespace/end, unless it looks like an
// abbreviation (next non-space char is lowercase). Whole slice if no boundary.
function splitClauses(slice, base) {
  const out = []; const n = slice.length; let i = 0;
  while (i < n) {
    while (i < n && /\s/.test(slice[i])) i++;
    if (i >= n) break;
    const start = i;
    while (i < n) {
      if (/[.!?]/.test(slice[i])) {
        const lead = slice.slice(start, i).trimStart();       // sentence text before this punctuation
        while (i < n && /[.!?]/.test(slice[i])) i++;          // consume . ! ?
        while (i < n && /[*_~`)\]]/.test(slice[i])) i++;      // and trailing markdown close markers (** _ ` ) ])
        let j = i; while (j < n && /\s/.test(slice[j])) j++;  // skip whitespace
        // Boundary when whitespace followed (so "3.14"/"e.g." don't split) AND the next word
        // starts a new sentence — but NOT when the "sentence" is just a number ("1." "2.",
        // i.e. an ordered-list marker).
        if (!/^\d+$/.test(lead) && (j >= n || (j > i && /[A-Z0-9"'(\[*_]/.test(slice[j])))) break;
      } else i++;
    }
    out.push([base + start, base + i]);
  }
  return out.length ? out : [[base, base + n]];
}

// Flat ordered clause list. Each block contributes its OWN text (from its data-line
// up to its first nested data-line child) split into sentence clauses — so a list item
// with sub-bullets yields its own clause AND the sub-items separately, instead of the
// whole list collapsing into one block. Atomic blocks (chart/table/code) → one clause.
function clauseList() {
  const pre = document.getElementById('contentPre');
  if (!S.currentFile || !pre) return [];
  const content = S.currentFile.content;
  const lineToChar = lineToCharFn(content);
  const out = [];
  for (const el of pre.querySelectorAll('[data-line]')) {
    if (el.parentElement && el.parentElement.closest('.mermaid-block, table, pre')) continue;  // inside an atomic block
    if (el.matches('.mermaid-block, table, pre')) {
      const [bs, be] = blockSourceRange(el, content);
      if (be > bs) out.push({ start: bs, end: be, el, atomic: true });
      continue;
    }
    // This block's OWN text: data-line → start of its first nested data-line child
    // (so a list item's text is separate from its sub-bullets).
    const child = el.querySelector('[data-line]');
    let bs = lineToChar(parseInt(el.getAttribute('data-line'), 10) || 0);
    let be = child ? lineToChar(parseInt(child.getAttribute('data-line'), 10) || 0)
                   : blockSourceRange(el, content)[1];
    while (be > bs && /\s/.test(content[be - 1])) be--;
    if (be <= bs) continue;                       // pure container (bare <ol>/<ul>) — no own text
    const mk = content.slice(bs, be).match(/^\s*(?:\d+[.)]|[-*+])\s+/);   // strip a leading list marker
    if (mk) bs += mk[0].length;
    if (be <= bs) continue;
    for (const [s, e] of splitClauses(content.slice(bs, be), bs)) {
      let a = s, b = e; while (b > a && /\s/.test(content[b - 1])) b--;
      if (b > a) out.push({ start: a, end: b, el, atomic: false });
    }
  }
  out.sort((x, y) => x.start - y.start || x.end - y.end);   // document order
  return out;
}
function clauseForOffset(off) {
  const list = clauseList();
  for (const c of list) if (off >= c.start && off < c.end) return c;
  let best = null, bd = Infinity;                       // nearest clause as a fallback
  for (const c of list) { const d = Math.min(Math.abs(off - c.start), Math.abs(off - c.end)); if (d < bd) { bd = d; best = c; } }
  return best;
}
// The existing rule covering a selection range — searched across ALL rules (not just
// the filtered/visible set, so a context rule isn't lost), preferring a hand rule.
function ruleAtSel(sel) {
  if (!sel) return null;
  const at = rr => getRuleSpans(rr).some(([a, b]) => b > sel.start && a < sel.end);
  const hits = (S.rules || []).filter(at);
  return hits.find(r => r.source === 'hand') || hits[0] || null;
}

// Source offset → a DOM point (text node + offset). When the offset falls in a
// consumed-marker gap (e.g. the leading `##` / `**` of a clause), snap to the nearest
// rendered text — forward for a start point, backward for an end point — so the clause
// highlight still covers headings and bold-at-start lines.
function sourceOffsetToDomPoint(map, off, isEnd) {
  const segs = map.segments; if (!segs.length) return null;
  for (const seg of segs) {                            // exact containment
    if (off >= seg.srcStart && off <= seg.srcEnd) {
      const m = seg.charMap; let lo = 0, hi = m.length - 1, ans = m.length - 1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (m[mid] >= off) { ans = mid; hi = mid - 1; } else lo = mid + 1; }
      const len = seg.node.nodeValue ? seg.node.nodeValue.length : 0;
      return { node: seg.node, offset: Math.max(0, Math.min(ans, len)) };
    }
  }
  if (isEnd) {                                          // end point → end of the last text before off
    let before = null; for (const seg of segs) if (seg.srcStart < off) before = seg;
    const seg = before || segs[0];
    return { node: seg.node, offset: before ? (seg.node.nodeValue ? seg.node.nodeValue.length : 0) : 0 };
  }
  let after = null; for (const seg of segs) if (seg.srcStart >= off) { after = seg; break; }  // start → start of next text
  const seg = after || segs[segs.length - 1];
  return { node: seg.node, offset: after ? 0 : (seg.node.nodeValue ? seg.node.nodeValue.length : 0) };
}
// Paint the selected clause with the CSS Custom Highlight API (no DOM mutation, no
// focus dependency); fall back to the native selection where unsupported. Pass a
// cached map (and scroll:false) during a drag to avoid rebuilding per mousemove.
function showClauseHighlight(start, end, map, scroll) {
  const pre = document.getElementById('contentPre'); if (!pre) return;
  const m = map || buildOffsetMap(pre, S.currentFile.content, { includeHighlights: true });
  const a = sourceOffsetToDomPoint(m, start, false), b = sourceOffsetToDomPoint(m, end, true);
  if (!a || !b) return;
  try {
    const r = document.createRange(); r.setStart(a.node, a.offset); r.setEnd(b.node, b.offset);
    if (window.CSS && CSS.highlights && window.Highlight) CSS.highlights.set('clausesel', new Highlight(r));
    else { const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r); }
    if (scroll !== false) a.node.parentElement?.scrollIntoView({ block: 'nearest' });
  } catch (_) {}
}
function clearClauseHighlight() {
  try { if (window.CSS && CSS.highlights) CSS.highlights.delete('clausesel'); } catch (_) {}
}
// Link a doc selection to its entry in the rule list: highlight + scroll the card of
// the rule covering the selected clause (without focusing it — so r/c still work).
function linkSelectionToList() {
  document.querySelectorAll('.rl-item.rl-linked').forEach(el => el.classList.remove('rl-linked'));
  const sel = S._selClause || S.selection; if (!sel) return;
  const r = ruleAtSel(sel); if (!r) return;
  const card = document.getElementById('rl-' + r.id);
  if (card) { card.classList.add('rl-linked'); card.scrollIntoView({ block: 'nearest' }); }
}

// A viewport point → source offset (via caretRangeFromPoint), for clause drag/click.
function pointToSourceOffset(x, y, map) {
  const pre = document.getElementById('contentPre'); if (!pre) return null;
  const caret = document.caretRangeFromPoint?.(x, y);
  if (!caret || !pre.contains(caret.startContainer)) return null;
  const m = map || buildOffsetMap(pre, S.currentFile.content, { includeHighlights: true });
  return domPointToSourceOffset(m, caret.startContainer, caret.startOffset);
}
// The prose clause under a viewport point, by hit-testing each clause's RENDERED
// rects. Robust where caretRangeFromPoint fails (bold <strong>, headings).
function clauseAtPoint(x, y, map, clauses) {
  const pre = document.getElementById('contentPre'); if (!pre || !S.currentFile) return null;
  const el = document.elementFromPoint(x, y);
  const block = el && pre.contains(el) ? el.closest('#contentPre [data-line]') : null;
  if (!block) return null;
  const content = S.currentFile.content;
  const m = map || buildOffsetMap(pre, content, { includeHighlights: true });
  const list = clauses || clauseList();
  const [bs, be] = blockSourceRange(block, content);
  const inBlock = list.filter(c => c.start >= bs && c.start < be);
  if (!inBlock.length) return null;
  let vBand = null;                                   // clause whose vertical band contains y (right-margin clicks)
  for (const c of inBlock) {
    for (const r of sourceRangeToDomRanges(m, c.start, c.end)) {
      for (const rect of r.getClientRects()) {
        if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return c;
        if (!vBand && y >= rect.top && y <= rect.bottom) vBand = c;
      }
    }
  }
  return vBand || inBlock[0];
}
// Select every clause between the anchor clause and the current one (drag-extend).
function selectClauseRange(anchor, cur, clauses, map) {
  const list = clauses || clauseList();
  const lo = Math.min(anchor.start, cur.start), hi = Math.max(anchor.end, cur.end);
  const cov = list.filter(c => c.end > lo && c.start < hi);
  if (!cov.length) return;
  const start = Math.min(...cov.map(c => c.start)), end = Math.max(...cov.map(c => c.end));
  if (S.focusedRuleId) setFocusedRule(null);
  const content = S.currentFile.content, txt = content.slice(start, end);
  S._selClause = { start, end };
  setBlockCursor(null);
  showClauseHighlight(start, end, map, false);
  if (S.editingRuleId) { S.editSelection = { start, end, text: txt }; }
  else { S.selection = { start, end, text: txt }; document.getElementById('addBtn').disabled = false; }
  setSelInfo(null);
  linkSelectionToList();
}
let _clauseDrag = null;   // { anchor, map, clauses, moved } during a clause drag

// Select a clause: prose → native selection of the sentence; atomic block → whole-
// block outline. Sets S.selection (arms Add) + S._selClause (the ↑/↓ cursor).
function selectClause(c) {
  if (!c || !S.currentFile) return;
  if (S.focusedRuleId) setFocusedRule(null);          // selection ≠ rule focus → plain a/s = add
  const content = S.currentFile.content;
  const text = content.slice(c.start, c.end);
  const pv = text.slice(0, 55).replace(/\s+/g, ' ');
  const unit = c.atomic ? (c.el.tagName === 'TABLE' ? 'table' : 'block') : 'clause';
  S._selClause = { start: c.start, end: c.end };
  if (c.atomic) { clearClauseHighlight(); setBlockCursor(c.el); }
  else { setBlockCursor(null); showClauseHighlight(c.start, c.end); }
  if (S.editingRuleId) {                               // editing: redefine THIS rule
    S.editSelection = { start: c.start, end: c.end, text };
    setSelInfo(`new ${unit}: "${pv}${text.length > 55 ? '…' : ''}" — <kbd>↵</kbd> save · <kbd>Esc</kbd> cancel`);
    return;
  }
  S.selection = { start: c.start, end: c.end, text };
  setSelInfo(null);                                    // no inline hint (keys shown in the bottom bar)
  document.getElementById('addBtn').disabled = false;
  linkSelectionToList();
}
// Click a whole block (chart/table/code or the ⧉ handle) → select it as one clause.
function selectBlockEl(el) {
  if (!el || !S.currentFile) return;
  const [start, end] = blockSourceRange(el, S.currentFile.content);
  if (end > start) selectClause({ start, end, el, atomic: true });
}
function clauseNavActive() {
  return S.viewMode === 'preview' && !S.focusedRuleId && !S.editingRuleId && !!S._selClause;
}
function moveClauseSelection(dir) {
  const list = clauseList(); if (!list.length) return;
  let idx = -1;
  if (S._selClause) {
    idx = list.findIndex(c => c.start === S._selClause.start && c.end === S._selClause.end);
    if (idx < 0) idx = list.findIndex(c => c.start >= S._selClause.start);   // nearest following
  }
  if (idx < 0) idx = dir > 0 ? -1 : list.length;
  const next = list[Math.max(0, Math.min(list.length - 1, idx + dir))];
  if (next) selectClause(next);
}

let _blockHandleBodyInit = false;
function attachBlockHandle(pre) {
  const body = document.getElementById('viewerBody');
  let handle = document.getElementById('blockHandle');
  if (!handle) {
    handle = document.createElement('div');
    handle.id = 'blockHandle'; handle.className = 'block-handle';
    handle.textContent = '⧉'; handle.title = 'Select this whole block';
    body.appendChild(handle);
    handle.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });
    handle.addEventListener('click', e => {
      e.preventDefault(); e.stopPropagation();
      if (handle._block) selectBlockEl(handle._block);
    });
  }
  if (!_blockHandleBodyInit) {           // attach the body-level listener exactly once
    _blockHandleBodyInit = true;
    body.addEventListener('mouseleave', () => document.getElementById('blockHandle')?.classList.remove('show'));
  }
  pre.addEventListener('mousemove', e => {
    if (S.mode === 'relation' || S.explore?.active) { handle.classList.remove('show'); return; }
    // Handle only over whole-block units (chart/table/code); prose is clause-click.
    const blk = e.target.closest?.('#contentPre > .mermaid-block[data-line], #contentPre > table[data-line], #contentPre > pre[data-line]');
    if (!blk) { handle.classList.remove('show'); return; }
    handle._block = blk;
    const br = blk.getBoundingClientRect(), pr = body.getBoundingClientRect();
    handle.style.top = (br.top - pr.top + body.scrollTop) + 'px';
    handle.classList.add('show');
  });
}

// ─── Raw mode: segment the RAW text on rule boundaries and wrap each piece in a
//     span (the original offset-into-<pre> approach). Same stored char offsets as
//     preview mode, so labels appear identically in both views. ───
function rawContentHTML(content, rules) {
  if (S.explore && S.explore.active && S.mode === 'extract') return rawExploreHTML(content);
  const ivs = [];
  for (const r of rules) { for (const [a, b] of getRuleSpans(r)) if (b > a) ivs.push({ a, b, r }); }
  const cands = (S.mode === 'extract' && S.judge.extract) ? (S.judge.extract.candidates || []) : [];
  for (const c of cands) {
    if (c.char_start != null && c.char_end != null && c.char_end > c.char_start)
      ivs.push({ a: c.char_start, b: c.char_end, cand: c });
  }
  if (!ivs.length) return escHtml(content);
  const pts = new Set([0, content.length]);
  for (const iv of ivs) { pts.add(iv.a); pts.add(iv.b); }
  const sorted = [...pts].filter(p => p >= 0 && p <= content.length).sort((x, y) => x - y);
  let html = '';
  for (let i = 0; i < sorted.length - 1; i++) {
    const p = sorted[i], q = sorted[i + 1];
    if (q <= p) continue;
    const seg = content.slice(p, q);
    const cover = ivs.filter(iv => iv.a <= p && iv.b >= q);
    if (!cover.length) { html += escHtml(seg); continue; }
    const ruleCover = cover.filter(c => c.r);
    const candCover = cover.filter(c => c.cand);
    if (ruleCover.length) {
      const rids = ruleCover.map(c => c.r.id);
      const title = escAttr(ruleCover.map(c => extractorOf(c.r) + ': ' + c.r.rule_text.slice(0, 60)).join(' | '));
      if (S.mode === 'relation') {
        const [hs, ht] = relHlPair();
        const cs = hs && rids.includes(hs), ct = ht && rids.includes(ht);
        const full = blendBgs(ruleCover.map(c => typeColorForRule(c.r).act));
        const bg = (cs || ct) ? full : fadeRgba(blendBgs(ruleCover.map(c => typeColorForRule(c.r).bg)), 0.6);
        const uline = (cs && ct) ? ' hl-both' : cs ? ' hl-src' : ct ? ' hl-tgt' : '';
        html += `<span class="rule-hl rel-hl${uline}" data-rids="${rids.join(',')}"`
          + ` data-bg="${bg}" data-hov="${bg}" data-act="${bg}" style="background:${bg}" title="${title}">${escHtml(seg)}</span>`;
        continue;
      }
      let bg, hov, act;
      if (S.mode === 'extract') {
        bg  = blendBgs(ruleCover.map(c => extractColForRule(c.r).solid));
        hov = blendBgs(ruleCover.map(c => extractColForRule(c.r).hov));
        act = blendBgs(ruleCover.map(c => extractColForRule(c.r).act));
      } else {
        bg  = blendBgs(ruleCover.map(c => fadeRgba(typeColorForRule(c.r).bg, 0.5)));
        hov = blendBgs(ruleCover.map(c => typeColorForRule(c.r).bg));
        act = blendBgs(ruleCover.map(c => typeColorForRule(c.r).act));
      }
      const focused = rids.includes(S.focusedRuleId);
      const editing = S.editingRuleId && rids.includes(S.editingRuleId);
      const dim = filterActive() && !ruleCover.some(c => matchesFilter(c.r));
      const rest = editing ? 'rgba(150,150,170,0.28)' : (dim ? fadeRgba(bg, 0.3) : bg);
      html += `<span class="rule-hl${focused && !editing ? ' focused' : ''}" data-rids="${rids.join(',')}"`
        + ` data-bg="${rest}" data-hov="${editing || dim ? rest : hov}" data-act="${editing ? rest : act}"`
        + ` style="background:${focused && !editing ? act : rest}" title="${title}">${escHtml(seg)}</span>`;
      continue;
    }
    if (candCover.length) {
      const kind = candCover[0].cand.kind === 'context' ? 'context' : 'rule';
      const nj = Math.max(...candCover.map(c => c.cand.vote_count || 1));
      const title = escAttr(`candidate ${kind} · ${nj} judge${nj === 1 ? '' : 's'} (below threshold)`);
      html += `<span class="cand-hl" style="background:${EXTRACT_COL[kind].light}" title="${title}">${escHtml(seg)}</span>`;
      continue;
    }
    html += escHtml(seg);
  }
  return html;
}

function rawExploreHTML(content) {
  const E = S.explore;
  const ivs = [];
  for (const s of (E.accepted || [])) if (s.char_end > s.char_start) ivs.push({ a: s.char_start, b: s.char_end, acc: s });
  for (const s of (E.candidates || [])) if (s.char_end > s.char_start) ivs.push({ a: s.char_start, b: s.char_end, cand: s });
  if (!ivs.length) return escHtml(content);
  const pts = new Set([0, content.length]);
  for (const iv of ivs) { pts.add(iv.a); pts.add(iv.b); }
  const sorted = [...pts].filter(p => p >= 0 && p <= content.length).sort((x, y) => x - y);
  let html = '';
  for (let i = 0; i < sorted.length - 1; i++) {
    const p = sorted[i], q = sorted[i + 1];
    if (q <= p) continue;
    const seg = content.slice(p, q);
    const cover = ivs.filter(iv => iv.a <= p && iv.b >= q);
    const acc = cover.filter(c => c.acc), cand = cover.filter(c => c.cand);
    if (acc.length) {
      const sp = acc[0].acc, kind = sp.kind === 'context' ? 'context' : 'rule';
      const eid = sp.char_start + '-' + sp.char_end;
      const title = escAttr(`accepted ${kind} · ${sp.vote_count}/${E.judgeTotal} judges — click to locate`);
      html += `<span class="exp-acc${S.exploreFocus === eid ? ' exp-focused' : ''}" data-eid="${eid}" style="background:${EXTRACT_COL[kind].act}" title="${title}">${escHtml(seg)}</span>`;
    } else if (cand.length) {
      const sp = cand[0].cand, kind = sp.kind === 'context' ? 'context' : 'rule';
      const eid = sp.char_start + '-' + sp.char_end;
      const title = escAttr(`candidate ${kind} · ${sp.vote_count}/${E.judgeTotal} judges (below threshold) — click to locate`);
      html += `<span class="cand-hl exp-cand${S.exploreFocus === eid ? ' exp-focused' : ''}" data-eid="${eid}" style="background:${EXTRACT_COL[kind].light}" title="${title}">${escHtml(seg)}</span>`;
    } else {
      html += escHtml(seg);
    }
  }
  return html;
}

// One rule can map to several highlight segments — e.g. a quote that spans a
// paragraph gap ("…respond like this: \"Heads up…") matches in two pieces, and
// both get highlighted together under the same rule.
function getRuleSpans(rule) {
  const content = S.currentFile?.content;
  if (!content) return [];
  if (rule._spans && rule._spansFor === content) return rule._spans;
  const rt = (rule.rule_text || '').trim();
  let spans = null;
  // If the stored char range EXACTLY contains this rule's text, use it — this pins the
  // rule to ITS OWN occurrence, so two rules with identical text highlight different
  // spots (instead of both snapping to the first text match).
  const cr = getRuleCharRange(rule);
  if (cr && content.slice(cr[0], cr[1]).trim() === rt && rt) spans = [cr];
  // Otherwise locate by text (handles multi-segment quotes / drifted offsets), then
  // fall back to the stored range as a last resort.
  if (!spans) {
    spans = locateSpans(content, rt);
    if (!spans.length && cr) spans = [cr];
  }
  rule._spans = spans; rule._spansFor = content;
  return spans;
}

// Greedy multi-segment matcher: anchor the longest matching prefix, then keep
// matching the remainder (skipping separator junk) to recover non-contiguous
// segments of the same quote.
function locateSpans(content, rt) {
  if (!rt) return [];
  const cl = content.toLowerCase();
  let idx = content.indexOf(rt);                 // fast path: contiguous match
  if (idx === -1) idx = cl.indexOf(rt.toLowerCase());
  if (idx >= 0) return [[idx, idx + rt.length]];
  let rem = rt.toLowerCase(), from = 0, guard = 0;
  const spans = [];
  while (rem.length >= 6 && guard++ < 60) {
    let lo = 6, hi = rem.length, bestLen = 0, bestIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const j = cl.indexOf(rem.slice(0, mid), from);
      if (j !== -1) { bestLen = mid; bestIdx = j; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (bestIdx < 0 || bestLen < 6) { rem = rem.slice(1); continue; }
    spans.push([bestIdx, bestIdx + bestLen]);
    from = bestIdx + bestLen;
    rem = rem.slice(bestLen).replace(/^[\s"'>\-—:.,()]+/, '');  // drop separator junk
  }
  spans.sort((a, b) => a[0] - b[0]);             // merge touching/overlapping
  const merged = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s[0] <= last[1] + 2) last[1] = Math.max(last[1], s[1]);
    else merged.push([s[0], s[1]]);
  }
  return merged;
}

// Extract-mode palette: by kind (rule green / context yellow), plus red for human
// spans. solid = accepted (≥ threshold); light = candidate; act = focused; hov = hover.
const EXTRACT_COL = {
  // `light` = candidate (sub-threshold) spans — kept faint (~2/3 of the prior alpha)
  // so accepted (solid) spans clearly stand out.
  rule:    { solid: 'rgba(34,197,94,.30)',  light: 'rgba(34,197,94,.087)', act: 'rgba(34,197,94,.52)',  hov: 'rgba(34,197,94,.42)'  },
  context: { solid: 'rgba(234,179,8,.34)',  light: 'rgba(234,179,8,.10)',  act: 'rgba(234,179,8,.56)',  hov: 'rgba(234,179,8,.46)'  },
  hand:    { solid: 'rgba(239,68,68,.30)',  light: 'rgba(239,68,68,.10)',  act: 'rgba(239,68,68,.54)',  hov: 'rgba(239,68,68,.44)'  },
};
// True when an LLM extraction currently differs from its recorded baseline (the LLM's
// original kind/span, or — for legacy rows — the kind/span captured at first edit).
// Computed by comparison, so changing it BACK to the baseline → green again.
function extractEdited(r) {
  if (r.source === 'hand') return false;          // hand spans are always "yours" (red), handled below
  if (r.llm_kind != null && ruleKind(r) !== r.llm_kind) return true;            // kind changed
  if (r.llm_char_start != null &&
      (Number(r.char_start) !== Number(r.llm_char_start) ||
       Number(r.char_end)   !== Number(r.llm_char_end))) return true;           // span changed
  return false;
}
// Capture the CURRENT kind/span as the baseline the first time a human edits an LLM
// extraction that has none recorded (legacy rows). No-op for hand spans or rows that
// already have a baseline (e.g. new judge extractions).
function ensureLlmBaseline(r, patch) {
  if (r.source === 'hand') return;
  if (r.llm_kind == null) { r.llm_kind = ruleKind(r); patch.llm_kind = r.llm_kind; }
  if (r.llm_char_start == null && r.char_start != null) {
    r.llm_char_start = Number(r.char_start); r.llm_char_end = Number(r.char_end);
    patch.llm_char_start = r.llm_char_start; patch.llm_char_end = r.llm_char_end;
  }
}
function extractColForRule(r) {
  // Red for your own spans AND for LLM extractions you changed (kind/span differs from
  // the original). Reverting to the original makes it green again.
  if (r.source === 'hand' || extractEdited(r)) return EXTRACT_COL.hand;
  return EXTRACT_COL[ruleKind(r)] || EXTRACT_COL.rule;
}
// Left-edge bar colour for a rule-list card: Extract → kind (green/yellow/red),
// Label → deontic tag / context type.
function listBarColor(r) {
  if (S.mode === 'extract') { const c = extractColForRule(r); return { bdr: c.act, bg: c.light }; }
  const c = typeColorForRule(r);
  return { bdr: c.act, bg: c.bg };
}

// ─── Paint rule/candidate highlights over the rendered markdown DOM ───
// Unwrap every highlight span (restoring + merging original text nodes) and strip
// whole-block highlight classes. REQUIRED before rebuilding the offset map.
function clearHighlights(pre) {
  pre.querySelectorAll('.rule-hl, .cand-hl, .exp-acc, .exp-cand').forEach(sp => {
    const parent = sp.parentNode; if (!parent) return;
    while (sp.firstChild) parent.insertBefore(sp.firstChild, sp);
    parent.removeChild(sp);
  });
  pre.querySelectorAll('.block-hl').forEach(el => {
    el.classList.remove('block-hl','focused');
    el.removeAttribute('data-rids'); el.removeAttribute('title');
    el.style.removeProperty('--block-hl-col'); el.style.removeProperty('--block-hl-bg');
  });
  pre.normalize();                          // merge adjacent text nodes
}

// Idempotent repaint: clear → rebuild map against the clean tree → paint. Called
// on every mode/focus/filter change (markdown itself is rendered once per file).
function renderHighlights() {
  const pre = document.getElementById('contentPre'); if (!pre || !S.currentFile) return;
  const content = S.currentFile.content;
  clearHighlights(pre);
  const map = buildOffsetMap(pre, content);
  S._offsetMap = map;
  // Consensus-explorer overlay takes over the document while active (Extract stage only) —
  // mirrors the raw-mode branch in rawContentHTML. Paints accepted/candidate spans (with
  // data-eid, so card↔document locate works) and suppresses the normal rule highlights.
  if (S.explore && S.explore.active && S.mode === 'extract') { paintExplore(map); return; }

  const ivs = [];
  for (const r of visibleRules()) for (const [a,b] of getRuleSpans(r)) if (b>a) ivs.push({ a, b, r });
  const cands = (S.mode==='extract' && S.judge.extract) ? (S.judge.extract.candidates||[]) : [];
  for (const c of cands)
    if (c.char_start!=null && c.char_end!=null && c.char_end>c.char_start) ivs.push({ a:c.char_start, b:c.char_end, cand:c });

  if (ivs.length) {
    const pts = new Set([0, content.length]);
    for (const iv of ivs) { pts.add(iv.a); pts.add(iv.b); }
    const sorted = [...pts].filter(p=>p>=0 && p<=content.length).sort((x,y)=>x-y);
    const jobs = [];
    for (let i=0;i<sorted.length-1;i++){
      const p=sorted[i], q=sorted[i+1]; if (q<=p) continue;
      const cover = ivs.filter(iv => iv.a<=p && iv.b>=q); if (!cover.length) continue;
      jobs.push({ p, q, ruleCover: cover.filter(c=>c.r), candCover: cover.filter(c=>c.cand) });
    }
    for (let i=jobs.length-1;i>=0;i--){       // descending source order: splits don't shift earlier jobs
      const j = jobs[i];
      if (j.ruleCover.length) paintRuleSegment(map, j.p, j.q, j.ruleCover);
      else if (j.candCover.length) paintCandSegment(map, j.p, j.q, j.candCover);
    }
  }
  // Charts (text-less blocks) can't be shown by wrapping text → outline them.
  paintBlockHighlights(pre, content, ivs);
  if (S.focusedRuleId) paintFocus();
}

function paintRuleSegment(map, p, q, ruleCover) {
  const rids = ruleCover.map(c=>c.r.id);
  const title = ruleCover.map(c=>extractorOf(c.r)+': '+c.r.rule_text.slice(0,60)).join(' | ');
  let cls, bg, hov, act;
  if (S.mode === 'relation') {
    const [hs, ht] = relHlPair();
    const cs = hs && rids.includes(hs), ct = ht && rids.includes(ht);
    const full = blendBgs(ruleCover.map(c=>typeColorForRule(c.r).act));
    bg = (cs||ct) ? full : fadeRgba(blendBgs(ruleCover.map(c=>typeColorForRule(c.r).bg)),0.6);
    hov = act = bg;
    cls = 'rule-hl rel-hl' + ((cs&&ct)?' hl-both':cs?' hl-src':ct?' hl-tgt':'');
  } else {
    if (S.mode === 'extract') {
      bg=blendBgs(ruleCover.map(c=>extractColForRule(c.r).solid));
      hov=blendBgs(ruleCover.map(c=>extractColForRule(c.r).hov));
      act=blendBgs(ruleCover.map(c=>extractColForRule(c.r).act));
    } else {
      bg=blendBgs(ruleCover.map(c=>fadeRgba(typeColorForRule(c.r).bg,0.5)));
      hov=blendBgs(ruleCover.map(c=>typeColorForRule(c.r).bg));
      act=blendBgs(ruleCover.map(c=>typeColorForRule(c.r).act));
    }
    const focused = rids.includes(S.focusedRuleId);
    const editing = S.editingRuleId && rids.includes(S.editingRuleId);
    const dim = filterActive() && !ruleCover.some(c=>matchesFilter(c.r));
    const rest = editing ? 'rgba(150,150,170,0.28)' : (dim ? fadeRgba(bg,0.3) : bg);
    bg = rest; hov = (editing||dim) ? rest : hov; act = editing ? rest : act;
    cls = 'rule-hl' + (focused && !editing ? ' focused' : '');
  }
  wrapSourceRange(map, p, q, span => {
    span.className = cls;
    span.dataset.rids = rids.join(',');
    span.dataset.bg = bg; span.dataset.hov = hov; span.dataset.act = act;
    span.title = title;
    span.style.background = cls.includes('focused') ? act : bg;
  });
}

function paintCandSegment(map, p, q, candCover) {
  const kind = candCover[0].cand.kind === 'context' ? 'context' : 'rule';
  const nj = Math.max(...candCover.map(c=>c.cand.vote_count||1));
  wrapSourceRange(map, p, q, span => {
    span.className = 'cand-hl';
    span.style.background = EXTRACT_COL[kind].light;
    span.title = `candidate ${kind} · ${nj} judge${nj===1?'':'s'} (below threshold)`;
  });
}

// Whole-block (chart) highlights: outline a .mermaid-block whose source range a
// rule covers. Charts have no text nodes, so they need element-level painting.
function paintBlockHighlights(pre, content, ivs) {
  pre.querySelectorAll('.mermaid-block[data-line]').forEach(el => {
    const [a, b] = blockSourceRange(el, content);
    if (b <= a) return;
    const cover = ivs.filter(iv => iv.r && iv.a <= a + 3 && iv.b >= b - 3);
    if (!cover.length) return;
    const rids = cover.map(c => c.r.id);
    const col = (S.mode === 'extract') ? extractColForRule(cover[0].r) : typeColorForRule(cover[0].r);
    el.classList.add('block-hl');
    el.dataset.rids = rids.join(',');
    el.style.setProperty('--block-hl-col', col.act);
    el.style.setProperty('--block-hl-bg', col.light || fadeRgba(col.act, 0.18));
    el.title = cover.map(c => extractorOf(c.r)+': '+c.r.rule_text.slice(0,60)).join(' | ');
    if (rids.includes(S.focusedRuleId)) el.classList.add('focused');
  });
}

// ─── Text selection / click-to-focus ─────────────────────────
// Document-level so a drag released anywhere (incl. outside the <pre>, past the end
// of a line) still registers. Relation mode never adds rules; collapsed clicks are
// handled by the <pre> click listener.
function onViewerMouseUp() {
  _clauseDrag = null;                            // end any clause drag (preview)
  if (S.mode === 'relation' || !S.currentFile) return;   // add rules in Extract + Label (not Relation)
  if (S.viewMode === 'preview') return;          // preview selection is clause-based (mousedown/drag), not native
  const pre = document.getElementById('contentPre');
  if (!pre) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return;          // not a drag-selection
  const offsets = getSelectionOffsets(pre);
  if (!offsets) return;                          // selection isn't in the document
  const preview = offsets.text.slice(0, 55).replace(/\s+/g, ' ');
  // Editing a rule's text: the drag re-defines THIS rule, not a new one.
  if (S.editingRuleId) {
    S.editSelection = offsets;
    setSelInfo(`new text: "${preview}${offsets.text.length > 55 ? '…' : ''}" — <kbd>↵</kbd> save · <kbd>Esc</kbd> cancel`);
    return;
  }
  S.selection = offsets;
  setSelInfo(`"${preview}${offsets.text.length > 55 ? '…' : ''}" (${offsets.end - offsets.start} chars) — ${addKeyHint()}`);
  document.getElementById('addBtn').disabled = false;
}
document.addEventListener('mouseup', onViewerMouseUp);

// ── Edit a rule's TEXT by re-selecting (press E on a focused rule) ──
function startRuleEdit() {
  if (!S.focusedRuleId) return;
  S.editingRuleId = S.focusedRuleId;
  S.editSelection = null;
  window.getSelection()?.removeAllRanges();
  document.getElementById('addBtn').disabled = true;
  setSelInfo('editing rule text — drag-select the new text · <kbd>↵</kbd> save · <kbd>Esc</kbd> cancel');
  renderViewer();          // grey out the rule's current highlight
  renderKbBar();
}
function commitRuleEdit() {
  const r = ruleById(S.editingRuleId);
  const sel = S.editSelection;
  if (r && sel && sel.text.trim()) {            // new text picked → save it to the rule
    const content = S.currentFile.content;
    const prev = { rule_text: r.rule_text, char_start: r.char_start, char_end: r.char_end,
                   line_start: r.line_start, line_end: r.line_end, reviewed: !!r.reviewed,
                   llm_kind: r.llm_kind, llm_char_start: r.llm_char_start, llm_char_end: r.llm_char_end };
    const patch = {};
    ensureLlmBaseline(r, patch);                // capture the pre-edit span/kind as baseline if missing
    r.rule_text  = sel.text.trim();
    r.char_start = sel.start; r.char_end = sel.end;
    r.line_start = content.slice(0, sel.start).split('\n').length;
    r.line_end   = content.slice(0, sel.end).split('\n').length;
    r._spans = null;                            // force the highlight to re-derive
    Object.assign(patch, { rule_text: r.rule_text, char_start: r.char_start, char_end: r.char_end,
                    line_start: r.line_start, line_end: r.line_end });
    if (markReviewed(r)) patch.reviewed = true; // editing an LLM rule = human review
    // (red is computed: span now differs from the baseline → red; reverting → green)
    api(`/api/rules/${r.id}`, 'PATCH', patch);
    pushUndo('edit', () => restoreRuleFields(r.id, prev));
  }
  endRuleEdit();                                 // no selection → abort (just exits)
}
function cancelRuleEdit() { endRuleEdit(); }
function endRuleEdit() {
  S.editingRuleId = null; S.editSelection = null;
  window.getSelection()?.removeAllRanges();
  setSelInfo(null);
  sortRules();             // position may have changed
  renderViewer(); renderRuleList(); renderKbBar();
}

function focusSpan(span) {
  const rids = span.dataset.rids.split(',');
  let id = rids[0];
  const cur = rids.indexOf(S.focusedRuleId);
  if (cur >= 0 && rids.length > 1) id = rids[(cur + 1) % rids.length];
  clearSelection();
  setFocusedRule(id);
}

function clearSelection() {
  S.selection = null;
  S._selClause = null;             // drop the clause ↑/↓ cursor
  setBlockCursor(null);            // and any atomic-block outline
  clearClauseHighlight();          // and the clause highlight
  document.querySelectorAll('.rl-item.rl-linked').forEach(el => el.classList.remove('rl-linked'));
  window.getSelection()?.removeAllRanges();
  document.getElementById('addBtn').disabled = true;
  setSelInfo(null);
}

function setSelInfo(html) {
  const el = document.getElementById('selInfo');
  if (el) el.innerHTML = html || '';
}

// ─── Selection (rendered DOM) → RAW source offsets, via the offset map ───
function segForNode(map, node) { for (const s of map.segments) if (s.node === node) return s; return null; }
function firstOrLastTextNode(root, first) {
  if (root.nodeType === Node.TEXT_NODE) return root;
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); let n, last = null;
  while ((n = w.nextNode())) { if (first) return n; last = n; } return last;
}
function nearestSegmentOffset(map, node) {
  for (const s of map.segments) { if (node.compareDocumentPosition(s.node) & Node.DOCUMENT_POSITION_FOLLOWING) return s.srcStart; }
  const last = map.segments[map.segments.length - 1]; return last ? last.srcEnd : 0;
}
function domPointToSourceOffset(map, node, offset) {
  if (node.nodeType === Node.TEXT_NODE) {
    const seg = segForNode(map, node);
    if (seg) return seg.charMap[Math.max(0, Math.min(offset, seg.charMap.length - 1))];
  }
  if (node.nodeType === Node.ELEMENT_NODE) {
    const after = !!node.childNodes[offset];
    const probe = node.childNodes[offset] || node.childNodes[offset - 1] || node;
    const t = firstOrLastTextNode(probe, after);
    const seg = t && segForNode(map, t);
    if (seg) return after ? seg.charMap[0] : seg.charMap[seg.charMap.length - 1];
  }
  return nearestSegmentOffset(map, node);
}

// Raw mode: the <pre> text IS the source verbatim, so DOM text offset === source
// offset (the original approach, before the rendered-DOM offset map).
function boundaryOffset(container, node, offset) {
  const r = document.createRange();
  r.selectNodeContents(container);
  r.setEnd(node, offset);
  return r.toString().length;
}
function getSelectionOffsetsRaw(container) {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  let range = sel.getRangeAt(0);
  const full = document.createRange();
  full.selectNodeContents(container);
  if (range.compareBoundaryPoints(Range.START_TO_END, full) < 0 ||
      range.compareBoundaryPoints(Range.END_TO_START, full) > 0) return null;
  range = range.cloneRange();
  if (range.compareBoundaryPoints(Range.START_TO_START, full) < 0) range.setStart(full.startContainer, full.startOffset);
  if (range.compareBoundaryPoints(Range.END_TO_END, full) > 0) range.setEnd(full.endContainer, full.endOffset);
  const text = range.toString();
  if (!text.trim()) return null;
  const start = boundaryOffset(container, range.startContainer, range.startOffset);
  const end = boundaryOffset(container, range.endContainer, range.endOffset);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { start, end: Math.max(start, end), text };
}

// Preview: a drag snaps to the clause(s) it covers — prose is labeled at CLAUSE
// (sentence) granularity; an atomic block counts as one whole clause.
function getSelectionOffsetsPreview(container) {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const full = document.createRange();
  full.selectNodeContents(container);
  if (range.compareBoundaryPoints(Range.START_TO_END, full) < 0 ||
      range.compareBoundaryPoints(Range.END_TO_START, full) > 0) return null;
  if (!range.toString().trim()) return null;
  const content = S.currentFile.content;
  const map = buildOffsetMap(container, content, { includeHighlights: true });
  let s = domPointToSourceOffset(map, range.startContainer, range.startOffset);
  let e = domPointToSourceOffset(map, range.endContainer, range.endOffset);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  if (e < s) { const t = s; s = e; e = t; }
  const cov = clauseList().filter(c => c.end > s && c.start < e);
  if (!cov.length) { const c = clauseForOffset(s); if (!c) return null; return { start: c.start, end: c.end, text: content.slice(c.start, c.end) }; }
  const start = Math.min(...cov.map(c => c.start)), end = Math.max(...cov.map(c => c.end));
  return { start, end, text: content.slice(start, end) };
}

function getSelectionOffsets(container) {
  return S.viewMode === 'raw' ? getSelectionOffsetsRaw(container) : getSelectionOffsetsPreview(container);
}

// opts (optional): { kind: 'rule'|'context', tag: '<DEONTIC>' } to classify on creation
// (e.g. ⌘S = add Rule, ⌘A = add Context in Extract; ⌘A/S/D/F = add+tag in Label).
async function addHandRule(opts) {
  if (!S.selection || !S.currentFile) return;
  const { start, end, text } = S.selection;
  const content = S.currentFile.content;
  const line_start = content.slice(0, start).split('\n').length;
  const line_end   = content.slice(0, end).split('\n').length;
  const saved = await api('/api/rules', 'POST', {
    file_id: S.currentFile.id, rule_text: text.trim(),
    char_start: start, char_end: end, line_start, line_end,
    extracted_by: S.userName || 'unknown',
    annotator: S.userName || 'unknown',
    kind: (opts && opts.kind) || 'rule',
    tag: (opts && opts.tag) || null,
  });
  if (saved.error) return;
  S.rules.push(saved); sortRules();
  // Clause labeling: keep the ↑/↓ cursor on the current clause so the next ↓ moves to
  // the following clause — instead of jumping focus to the new rule.
  const keepClause = (S.viewMode === 'preview' && S._selClause) ? S._selClause : null;
  clearSelection();
  window.getSelection()?.removeAllRanges();
  renderViewer();
  renderRightPanel();                          // refresh the rule list so the new rule shows
  refreshFileBadge(S.currentFile.id);
  if (keepClause) S._selClause = keepClause;   // cursor only (Add disarmed until ↓ moves on)
  else setFocusedRule(saved.id);
  pushUndo('add', async () => {                       // Ctrl+Z → delete the rule just added
    await api(`/api/rules/${saved.id}`, 'DELETE');
    S.rules = S.rules.filter(r => r.id !== saved.id);
    if (S.focusedRuleId === saved.id) S.focusedRuleId = null;
    renderViewer(); renderRightPanel(); refreshFileBadge(S.currentFile?.id);
  });
}

// ─── Undo (Ctrl/⌘+Z): revert the last add / labeling action ──
function pushUndo(desc, fn) {
  S.undoStack.push({ desc, fn });
  if (S.undoStack.length > 50) S.undoStack.shift();
}
async function undoLast() {
  const e = S.undoStack.pop();
  if (!e) { flashSel('Nothing to undo'); return; }
  try { await e.fn(); flashSel('↩ undid ' + e.desc); }
  catch (err) { flashSel('Undo failed'); }
}
let _flashTimer = null;
function flashSel(msg) {
  setSelInfo(esc(msg));
  clearTimeout(_flashTimer);
  _flashTimer = setTimeout(() => { if (!S.selection && !S.editingRuleId) setSelInfo(null); }, 1400);
}
// Restore a rule's fields (used by undo) — applies locally, re-renders, persists. Does
// NOT push a new undo entry. Mode-safe (setFocusedRule is a rule-list concern).
async function restoreRuleFields(id, fields) {
  const r = S.rules.find(x => x.id === id);
  if (!r) return;
  Object.assign(r, fields);
  r._spans = null;
  if (S.mode === 'relation') { renderViewer(); renderRightPanel(); }
  else { setFocusedRule(id); renderViewer(); }   // surface the reverted rule
  await api(`/api/rules/${id}`, 'PATCH', fields);
}
// Re-insert deleted rules/relations verbatim (used by undo of a delete). Repopulates
// client state, re-renders, and persists via /api/restore.
async function restoreItems(rules, rels, focusId) {
  rules = rules || []; rels = rels || [];
  for (const r of rules) { r._spans = null; if (!S.rules.some(x => x.id === r.id)) S.rules.push(r); }
  for (const e of rels)  { if (!S.relations.some(x => x.id === e.id)) S.relations.push(e); }
  sortRules();
  if (focusId && S.mode !== 'relation') S.focusedRuleId = focusId;
  await api('/api/restore', 'POST', { rules, relations: rels });
  renderViewer(); renderRightPanel(); refreshFileBadge(S.currentFile?.id);
}

// ─── Focus / navigation ──────────────────────────────────────
// Order rules by where they appear in the document (line, then char).
function sortRules() {
  const k = v => (v == null || v === '' ? Infinity : Number(v));
  S.rules.sort((a, b) =>
    (k(a.line_start) - k(b.line_start)) ||
    (k(a.char_start) - k(b.char_start)));
}

function paintFocus() {
  document.querySelectorAll('#contentPre .rule-hl').forEach(el => {
    const ids = el.dataset.rids.split(',');
    const on = ids.includes(S.focusedRuleId);
    el.style.background = on ? el.dataset.act : el.dataset.bg;
    el.classList.toggle('focused', on);
  });
  document.querySelectorAll('#contentPre .block-hl').forEach(el => {   // chart blocks: CSS handles the visual
    el.classList.toggle('focused', (el.dataset.rids || '').split(',').includes(S.focusedRuleId));
  });
}

function setFocusedRule(id) {
  S.focusedRuleId = id;
  paintFocus();
  renderRuleList();
  if (id) {
    document.getElementById('rl-' + id)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    // center the rule's highlighted text (or chart block) in the document viewer
    const span = [...document.querySelectorAll('#contentPre .rule-hl, #contentPre .block-hl')]
      .find(el => (el.dataset.rids || '').split(',').includes(id));
    span?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

function renderRightPanel() {
  // Runs/consensus explorer takes over the right panel while active (Extract stage only);
  // Label/Relation keep their own interface.
  if (S.explore && S.explore.active && S.mode === 'extract') return renderExploreList();
  if (S.mode === 'relation') renderRelationList();
  else renderRuleList();
}

// ─── Extract / Label / Relation mode ─────────────────────────
// Per-mode document highlight legend.
const MODE_LEGEND = {
  extract: `<span class="tl-label">Extract:</span>
    <span class="tl-item"><i style="background:#22c55e"></i>Rule</span>
    <span class="tl-item"><i style="background:#eab308"></i>Context</span>
    <span class="tl-item"><i style="background:#ef4444"></i>You / edited</span>
    <span class="tl-item" style="opacity:.6"><i style="background:#9aa6b2"></i>candidate (light)</span>`,
  label: `<span class="tl-label">Colours:</span>
    <span class="tl-item"><i style="background:#cf4436"></i>Prohibition</span>
    <span class="tl-item"><i style="background:#2f6cdf"></i>Prescription</span>
    <span class="tl-item"><i style="background:#1c9b54"></i>Permission</span>
    <span class="tl-item"><i style="background:#8a4fd0"></i>Preference</span>
    <span class="tl-item"><i style="background:#6b7196"></i>Context</span>`,
  relation: `<span class="tl-label">Colours:</span>
    <span class="tl-item"><i style="background:#cf4436"></i>Prohibition</span>
    <span class="tl-item"><i style="background:#2f6cdf"></i>Prescription</span>
    <span class="tl-item"><i style="background:#1c9b54"></i>Permission</span>
    <span class="tl-item"><i style="background:#8a4fd0"></i>Preference</span>
    <span class="tl-item"><i style="background:#6b7196"></i>Context</span>`,
};
function renderModeToggle() {
  const t = document.getElementById('modeToggle');
  if (t) t.className = 'mode-toggle m-' + S.mode;
  // + Add (select text → new span) only makes sense in Extract — that's where
  // rules are created. Label tags them; Relation links them.
  const add = document.getElementById('addBtn');
  if (add) add.style.display = S.mode === 'relation' ? 'none' : '';   // add rules in Extract + Label
  // Per-mode colour legend strip.
  const leg = document.getElementById('typeLegend');
  if (leg) { leg.innerHTML = MODE_LEGEND[S.mode] || ''; leg.style.display = 'flex'; }
  renderKbBar();
}

// The shortcut hint bar — reflects the active mode + focus state.
function renderKbBar() {
  const kb = document.getElementById('kbBar');
  if (!kb) return;
  if (S.mode === 'relation') {
    kb.innerHTML = `<span><kbd>click</kbd> source</span><span><kbd>⌘+click</kbd> target</span><span><kbd>⌘↵</kbd> add</span><span><kbd>Del</kbd> cancel</span>`;
    return;
  }
  if (S.editingRuleId) {   // re-selecting a rule's text
    kb.innerHTML = `<span>drag to re-select text</span><span><kbd>↵</kbd> save</span><span><kbd>Esc</kbd> cancel</span>`;
    return;
  }
  const r = S.focusedRuleId && S.rules.find(x => x.id === S.focusedRuleId);
  const segs = [];
  if (S.mode === 'label') {                    // Label: a/s/d/f set the deontic tag; ⌘+key adds tagged
    segs.push(r && ruleKind(r) === 'rule'
      ? `<span><kbd>a</kbd><kbd>s</kbd><kbd>d</kbd><kbd>f</kbd> tag</span>`
      : `<span>pick a rule to tag</span>`);
    segs.push(`<span>${addKeyHint()}</span>`);
  } else {                                     // Extract: ⌘S add Rule · ⌘A add Context
    segs.push(`<span>${addKeyHint()}</span>`);
    if (r) segs.push(`<span><kbd>c</kbd> context · <kbd>r</kbd> rule</span>`);   // set kind on focused
    if (r) segs.push(`<span><kbd>e</kbd> edit/extend</span>`);
  }
  segs.push(`<span><kbd>j</kbd><kbd>k</kbd> nav</span>`);
  if (r) segs.push(`<span><kbd>⌫</kbd> del</span>`);
  kb.innerHTML = segs.join('');
}
// Per-mode "add the selection" key hint (⌘ + a choosing key adds + classifies).
function addKeyHint() {
  if (S.mode === 'extract') return `<kbd>r</kbd> add rule · <kbd>c</kbd> add context`;
  if (S.mode === 'label')   return `<kbd>a</kbd><kbd>s</kbd><kbd>d</kbd><kbd>f</kbd> add + tag`;
  return `<kbd>⌘↵</kbd> add`;
}
function setMode(m) {
  if (m === S.mode || !['extract', 'label', 'relation'].includes(m)) return;
  S.mode = m;
  localStorage.setItem('annotatorMode', m);
  S.relSource = S.relTarget = S.focusedRelId = null;   // drop any in-progress/focused edge
  S.focusedRuleId = null;                  // collapse rule inspector when leaving
  S.editingRuleId = null; S.editSelection = null;      // abort any in-progress text edit
  renderModeToggle();
  setSelInfo(null);
  clearSelection();
  renderViewer();
  renderRightPanel();
  renderRunsBtn();        // overlay only shows in Extract → reflect that on the ⚖ button
  renderRelBuild();
}

// The (source,target) pair currently driving the document highlight: the edge
// being built if any, else the relation focused in the list.
function relHlPair() {
  if (S.relSource || S.relTarget) return [S.relSource, S.relTarget];
  const rel = S.relations.find(r => r.id === S.focusedRelId);
  return rel ? [rel.source_id, rel.target_id] : [null, null];
}
function ruleById(id) { return S.rules.find(x => x.id === id); }
// The label to show for an edge: the user's label takes priority; fall back to
// the LLM's suggested label. (Both are stored so they can be contrasted.)
function effectiveType(rel) { return rel.relation_type || rel.llm_relation_type || null; }
function ruleShort(id, n = 46) {
  const r = ruleById(id);
  if (!r) return '(missing rule)';
  const t = (r.rule_text || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}
// A clicked highlight may cover several rules — pick the most specific (shortest).
function pickRuleFromSpan(span) {
  const rids = (span.dataset.rids || '').split(',').filter(Boolean);
  if (rids.length <= 1) return rids[0] || null;
  let best = rids[0], bestLen = Infinity;
  for (const id of rids) {
    const r = ruleById(id);
    const len = r ? (r.rule_text || '').length : Infinity;
    if (len < bestLen) { bestLen = len; best = id; }
  }
  return best;
}
function pickRelNode(span, isTarget) {
  const id = pickRuleFromSpan(span);
  if (!id) return;
  // ⌘-click only means "target" once a source exists; otherwise it picks the source.
  if (isTarget && S.relSource) {
    if (id === S.relSource) return;        // target can't equal source
    S.relTarget = id;
  } else {
    S.relSource = id;
    if (S.relTarget === id) S.relTarget = null;
  }
  S.focusedRelId = null;                    // building a new edge, not viewing one
  renderViewer();
  renderRelBuild();
}
function swapRel() {
  if (!S.relTarget) return;
  const s = S.relSource; S.relSource = S.relTarget; S.relTarget = s;
  renderViewer(); renderRelBuild();
}
function clearRelBuild() {
  S.relSource = S.relTarget = null;
  renderViewer(); renderRelBuild();
}
async function addRelation() {
  if (!S.relSource || !S.relTarget) return;
  const res = await api('/api/relations', 'POST', {
    file_id: S.currentFile.id, source_id: S.relSource, target_id: S.relTarget,
    relation_type: S.relType, annotator: S.userName || 'unknown',
  });
  if (res.error) { setSelInfo(`<span class="sel-err">${esc(res.error)}</span>`); return; }
  if (!S.relations.some(r => r.id === res.id)) S.relations.push(res);
  S.relSource = S.relTarget = null;
  S.focusedRelId = res.id;
  renderViewer(); renderRelBuild(); renderRightPanel();
  pushUndo('add relation', async () => {                 // Ctrl+Z → remove the edge just added
    await api(`/api/relations/${res.id}`, 'DELETE');
    S.relations = S.relations.filter(r => r.id !== res.id);
    if (S.focusedRelId === res.id) S.focusedRelId = null;
    renderViewer(); renderRightPanel();
  });
}
// Floating bar shown while picking the two endpoints of a new relation.
function renderRelBuild() {
  const bar = document.getElementById('relBuild');
  if (!bar) return;
  if (S.mode !== 'relation' || !S.relSource) { bar.style.display = 'none'; bar.innerHTML = ''; return; }
  const tgt = S.relTarget;
  const opts = REL_TYPES.map(t => `<option value="${esc(t)}"${t === S.relType ? ' selected' : ''}>${esc(t)}</option>`).join('');
  bar.style.display = 'flex';
  bar.innerHTML = `
    <span class="rb-pill s" title="source" style="background:${typeBadgeColor(ruleById(S.relSource))}">${esc(ruleShort(S.relSource, 30))}</span>
    <button class="rb-ico" title="swap source/target" onclick="swapRel()">⇄</button>
    ${tgt ? `<span class="rb-pill t" title="target" style="background:${typeBadgeColor(ruleById(tgt))}">${esc(ruleShort(tgt, 30))}</span>`
          : `<span class="rb-hint">⌘-click a target rule…</span>`}
    <select class="rb-type" onchange="S.relType=this.value"${tgt ? '' : ' disabled'}>${opts}</select>
    <button class="rb-add" title="Add relation (⌘↵)" onclick="addRelation()"${tgt ? '' : ' disabled'}>＋ Add relation <span class="rb-kbd">⌘↵</span></button>
    <button class="rb-ico" title="cancel (Delete)" onclick="clearRelBuild()">✕</button>`;
}

// ─── Relation list (right panel in relation mode) ────────────
function focusRelation(id) {
  S.focusedRelId = (S.focusedRelId === id) ? null : id;
  S.relSource = S.relTarget = null;
  renderViewer(); renderRightPanel();
  if (S.focusedRelId) {
    // the pair is now highlighted (relHlPair) — scroll the document so the source
    // (and ideally the target) comes into view. scrollIntoView is a no-op on the
    // flex .viewer-body, so use the direct-scrollTop helper.
    const rel = S.relations.find(r => r.id === id);
    if (rel) scrollDocToRelation(rel);
  }
}
// Scroll the document viewer to a node's highlight (used from the relation detail).
// scrollIntoView doesn't move the flex .viewer-body reliably, so set scrollTop directly.
function scrollDocToNode(id) {
  const span = [...document.querySelectorAll('#contentPre .rule-hl, #contentPre .block-hl')].find(el => (el.dataset.rids || '').split(',').includes(id));
  if (!span) return;
  const vb = document.querySelector('.viewer-body');
  if (!vb) { span.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
  const sr = span.getBoundingClientRect(), br = vb.getBoundingClientRect();
  const h = vb.clientHeight || br.height || 600;
  vb.scrollTop = Math.max(0, vb.scrollTop + (sr.top - br.top) - h / 2 + sr.height / 2);
}
// Bring a whole relation into view: if both endpoints fit on screen, centre their
// span together; otherwise fall back to centring the source.
function scrollDocToRelation(rel) {
  const findSpan = id => [...document.querySelectorAll('#contentPre .rule-hl, #contentPre .block-hl')].find(el => (el.dataset.rids || '').split(',').includes(id));
  const ss = findSpan(rel.source_id), ts = findSpan(rel.target_id);
  const vb = document.querySelector('.viewer-body');
  if (!vb || !ss) { scrollDocToNode(rel.source_id); return; }
  const br = vb.getBoundingClientRect();
  const h = vb.clientHeight || br.height || 600;
  const sr = ss.getBoundingClientRect();
  if (ts) {
    const tr = ts.getBoundingClientRect();
    const top = Math.min(sr.top, tr.top), bot = Math.max(sr.bottom, tr.bottom);
    if (bot - top <= h - 24) {                 // both fit — centre the pair
      vb.scrollTop = Math.max(0, vb.scrollTop + ((top + bot) / 2 - br.top) - h / 2);
      return;
    }
  }
  vb.scrollTop = Math.max(0, vb.scrollTop + (sr.top - br.top) - h / 2 + sr.height / 2);
}
async function deleteRelation(evt, id) {
  evt?.stopPropagation();
  const snap = S.relations.find(r => r.id === id);
  const copy = snap ? { ...snap } : null;
  await api(`/api/relations/${id}`, 'DELETE');
  S.relations = S.relations.filter(r => r.id !== id);
  if (S.focusedRelId === id) S.focusedRelId = null;
  renderViewer(); renderRightPanel();
  if (copy) pushUndo('delete relation', async () => {
    await api('/api/restore', 'POST', { relations: [copy] });
    if (!S.relations.some(r => r.id === copy.id)) S.relations.push(copy);
    renderViewer(); renderRightPanel();
  });
}
function deleteAllRelations() {
  const n = S.relations.length;
  if (!n || !S.currentFile) return;
  confirmDanger(
    'Delete all relations?',
    `This permanently removes all ${n} relation${n === 1 ? '' : 's'} in this file. You can undo with ⌘Z.`,
    'Delete all',
    async () => {
      const snaps = S.relations.map(r => ({ ...r }));   // capture for undo
      const q = `?file_id=${encodeURIComponent(S.currentFile.id)}` +
                (S.userName ? `&annotator=${encodeURIComponent(S.userName)}` : '');
      await api('/api/relations' + q, 'DELETE');
      S.relations = []; S.focusedRelId = S.relSource = S.relTarget = null;
      renderViewer(); renderRightPanel(); renderRelBuild();
      pushUndo('delete all relations', async () => {
        await api('/api/restore', 'POST', { relations: snaps });
        S.relations = snaps;
        renderViewer(); renderRightPanel();
      });
    });
}
// Swap an edge's source ↔ target (click the arrow in the relation row).
async function swapRelation(evt, id) {
  evt?.stopPropagation();
  const rel = S.relations.find(r => r.id === id);
  if (!rel) return;
  const os = rel.source_id, ot = rel.target_id;
  const ns = rel.target_id, nt = rel.source_id;
  rel.source_id = ns; rel.target_id = nt;          // optimistic
  renderViewer(); renderRightPanel();
  await api(`/api/relations/${id}`, 'PATCH', { source_id: ns, target_id: nt });
  pushUndo('swap relation', async () => {
    const rr = S.relations.find(r => r.id === id);
    if (rr) { rr.source_id = os; rr.target_id = ot; }
    renderViewer(); renderRightPanel();
    await api(`/api/relations/${id}`, 'PATCH', { source_id: os, target_id: ot });
  });
}
// A styled danger confirmation (replaces the native confirm()).
function confirmDanger(title, message, confirmLabel, onConfirm) {
  document.getElementById('confirmModal')?.remove();
  const modal = document.createElement('div');
  modal.id = 'confirmModal'; modal.className = 'modal-backdrop';
  modal.innerHTML = `
    <div class="confirm-card">
      <div class="confirm-title">${esc(title)}</div>
      <div class="confirm-msg">${esc(message)}</div>
      <div class="confirm-actions">
        <button class="confirm-cancel">Cancel</button>
        <button class="confirm-ok">${esc(confirmLabel)}</button>
      </div>
    </div>`;
  document.body.appendChild(modal);
  const close = () => { modal.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  modal.addEventListener('mousedown', e => { if (e.target === modal) close(); });
  modal.querySelector('.confirm-cancel').onclick = close;
  modal.querySelector('.confirm-ok').onclick = () => { close(); onConfirm(); };
  modal.querySelector('.confirm-ok').focus();
}
async function patchRelation(id, fields) {
  const rel = S.relations.find(r => r.id === id);
  const prev = {};
  if (rel) { for (const k in fields) prev[k] = rel[k] ?? null; Object.assign(rel, fields); }
  await api(`/api/relations/${id}`, 'PATCH', fields);
  renderRightPanel();
  if (rel) pushUndo('relation edit', async () => {
    const rr = S.relations.find(r => r.id === id);
    if (rr) Object.assign(rr, prev);
    await api(`/api/relations/${id}`, 'PATCH', prev);
    renderViewer(); renderRightPanel();
  });
}
function relDetailHTML(rel) {
  const sr = ruleById(rel.source_id), tr = ruleById(rel.target_id);
  // The Type select edits the USER label. Show the current effective value selected.
  const cur = effectiveType(rel);
  const opts = REL_TYPES.map(t => `<option value="${esc(t)}"${t === cur ? ' selected' : ''}>${esc(t)}</option>`).join('');
  // Contrast: only when an LLM label exists do we surface user-vs-llm.
  let contrast = '';
  if (rel.llm_relation_type) {
    const overridden = rel.relation_type && rel.relation_type !== rel.llm_relation_type;
    contrast = `<div class="rel-contrast">
      <span class="rc-llm">LLM: <b style="color:${relColor(rel.llm_relation_type)}">${esc(rel.llm_relation_type)}</b></span>
      ${rel.relation_type ? `<span class="rc-user">you: <b style="color:${relColor(rel.relation_type)}">${esc(rel.relation_type)}</b></span>` : '<span class="rc-user rc-none">you: (using LLM)</span>'}
      ${overridden ? `<button class="rc-revert" title="Revert to the LLM label" onclick="patchRelation('${rel.id}', {relation_type: null})">revert</button>` : ''}
    </div>`;
  }
  return `<div class="rel-detail" onclick="event.stopPropagation()">
    <div class="rel-full rel-jump" title="Jump to this line in the document" onclick="scrollDocToNode('${rel.source_id}')"><span class="rel-role" style="background:${typeBadgeColor(sr)}">source</span><span>${esc(sr ? sr.rule_text : '(missing)')}</span></div>
    <div class="rel-full rel-jump" title="Jump to this line in the document" onclick="scrollDocToNode('${rel.target_id}')"><span class="rel-role" style="background:${typeBadgeColor(tr)}">target</span><span>${esc(tr ? tr.rule_text : '(missing)')}</span></div>
    <div class="insp-label">Type</div>
    <select class="rel-type-sel" onchange="patchRelation('${rel.id}', {relation_type: this.value})">${opts}</select>
    ${contrast}
    <div class="insp-label">Comment</div>
    <textarea class="insp-comment" placeholder="Note on this relation…"
      onblur="patchRelation('${rel.id}', {notes: this.value})">${esc(rel.notes || '')}</textarea>
    <div class="insp-actions"><span class="insp-status"></span>
      <button class="insp-del" onclick="deleteRelation(event, '${rel.id}')">Delete relation</button></div>
  </div>`;
}
function relFilterHTML() {
  const types = [...new Set(S.relations.map(effectiveType).filter(Boolean))].sort();
  const cnt = t => S.relations.filter(r => effectiveType(r) === t).length;
  const sel = v => S.relFilter === v ? ' selected' : '';
  const opt = (v, label, n) => `<option value="${esc(v)}"${sel(v)}>${esc(label)} (${n})</option>`;
  return `<select class="rl-filter-select" onchange="setRelFilter(this.value)">
    ${opt('all', 'All', S.relations.length)}
    ${types.map(t => opt(t, t, cnt(t))).join('')}
  </select>`;
}
function setRelFilter(v) {
  if (v === S.relFilter) return;
  S.relFilter = v;
  if (S.focusedRelId && !visibleRelations().some(r => r.id === S.focusedRelId)) S.focusedRelId = null;
  renderViewer(); renderRightPanel();
}
function visibleRelations() {
  if (S.relFilter === 'all') return S.relations;
  return S.relations.filter(r => effectiveType(r) === S.relFilter);
}
function renderRelationList() {
  const el = document.getElementById('inspector');
  if (!S.currentFile) { el.innerHTML = `<div class="insp-empty">Select a file.</div>`; return; }
  const rels = S.relations;
  if (S.relFilter !== 'all' && !rels.some(r => effectiveType(r) === S.relFilter)) S.relFilter = 'all';
  const head = `<div class="rl-headbar">
    <div class="rl-head">${rels.length} relation${rels.length === 1 ? '' : 's'}</div>
    <div class="rel-head-actions">
      ${rels.length ? relFilterHTML() : ''}
      ${rels.length ? `<button class="rel-delall" onclick="deleteAllRelations()" title="Delete every relation in this file">Delete all</button>` : ''}
    </div>
  </div>`;
  if (!rels.length) { el.innerHTML = head + `<div class="insp-empty">No relations yet.</div>`; return; }
  const vis = visibleRelations();
  if (!vis.length) { el.innerHTML = head + `<div class="insp-empty">No relations match this filter.</div>`; return; }
  const items = vis.map(rel => {
    const focused = rel.id === S.focusedRelId;
    const eff = effectiveType(rel);
    const c = relColor(eff);
    const llm = (rel.source === 'llm' || rel.source === 'revise');
    const overridden = rel.llm_relation_type && rel.relation_type && rel.relation_type !== rel.llm_relation_type;
    return `<div class="rel-item${focused ? ' active' : ''}" id="rel-${rel.id}" onclick="focusRelation('${rel.id}')">
      <div class="rel-row1">
        <span class="rel-type" style="color:${c}">${esc(eff || '—')}</span>
        ${relRingHTML(rel)}
        ${overridden ? `<span class="rel-over" title="You changed the LLM label from ${esc(rel.llm_relation_type)}">✎ edited</span>` : ''}
        ${rel.notes ? '<span class="rl-flag" title="Has comment">✎</span>' : ''}
        ${llm ? '<span class="rel-llm">llm</span>' : ''}
        ${rel.vote_count != null ? `<span class="rl-ring-cnt">${rel.vote_count}/${rel.judge_total}</span>` : ''}
        <span class="rel-caret">${focused ? '▾' : '▸'}</span>
      </div>
      <div class="rel-pair"><span class="rel-node" style="color:${typeBadgeColor(ruleById(rel.source_id))}">${esc(ruleShort(rel.source_id, 38))}</span>
        <button class="rel-arrow" title="Swap source ↔ target" onclick="swapRelation(event, '${rel.id}')">→</button>
        <span class="rel-node" style="color:${typeBadgeColor(ruleById(rel.target_id))}">${esc(ruleShort(rel.target_id, 38))}</span></div>
      ${focused ? relDetailHTML(rel) : ''}
    </div>`;
  }).join('');
  el.innerHTML = head + items;
}

// collapse the currently expanded rule (Esc, red ✕)
function exitInspector() { setFocusedRule(null); }

// accordion: clicking a rule expands it; clicking it again (or another) collapses
function toggleRuleExpand(id, evt) {
  evt?.stopPropagation();
  setFocusedRule(S.focusedRuleId === id ? null : id);
}

function renderRuleList() {
  const el = document.getElementById('inspector');
  if (!S.currentFile) {
    el.innerHTML = `<div class="insp-empty">Select a file, then click a highlight or select text and press <b>+ Add</b>.</div>`;
    return;
  }
  if (!S.rules.length) {
    const hint = S.mode === 'label'
      ? `No rules to label yet.<br><br>Switch to <b>Extract</b> to identify rules first, then open <b>LLM judge</b> here to vote tags.`
      : `No rules yet.<br><br>Open <b>LLM judge</b> and press <b>Run</b> to let the judges extract rules, or select text and press <b>+ Add</b> to mark one yourself.`;
    el.innerHTML = `<div class="insp-empty">${hint}</div>`;
    return;
  }
  const vis = visibleRules();          // source-filtered (the source filter hides; type/search fade within)
  const active = filterActive();
  const matchN = active ? vis.filter(matchesFilter).length : vis.length;
  const noun = S.mode === 'label' ? 'rule' : 'item';
  const head = `<div class="rl-headbar">
    <div class="rl-head-top">
      <div class="rl-head">${vis.length} ${noun}${vis.length === 1 ? '' : 's'}${active ? ` · ${matchN} match` : ''}</div>
      <input type="search" class="rl-search" id="ruleSearch" placeholder="Search keyword…"
        value="${escAttr(S.search || '')}" oninput="liveSearch(this.value)" autocomplete="off" spellcheck="false">
    </div>
    ${filterBarHTML()}
  </div>`;
  const items = vis.map((r) => {
    const col = listBarColor(r);
    const expanded = r.id === S.focusedRuleId;
    const faded = active && !matchesFilter(r);
    const tag = badgeHTML(r);
    const flags = [
      (S.mode === 'label' && tagRevised(r)) ? `<span class="rl-flag rl-flag-rev" title="You changed this tag (was: ${esc(tagBaseline(r) || 'untagged')})">↺</span>` : '',
      r.llm_rationale ? '<span class="rl-flag" title="Has LLM rationale">⚖</span>' : '',
      r.notes ? '<span class="rl-flag" title="Has comment">✎</span>' : '',
    ].join('');
    const preview = r.rule_text.replace(/\s+/g, ' ').slice(0, 90);
    return `<div class="rl-item${expanded ? ' active expanded' : ''}${faded ? ' rl-faded' : ''}" id="rl-${r.id}" style="${rcVars(col)}">
      <div class="rl-bar"></div>
      <div class="rl-body">
        <div class="rl-header" onclick="toggleRuleExpand('${r.id}', event)">
          <div class="rl-top">${tag}${ambiguityBadge(r)}<span class="rl-pos">${posLabel(r)}</span>
            <span class="rl-flags">${flags}<span class="rl-caret">${expanded ? '▾' : '▸'}</span></span></div>
          <div class="rl-text">${esc(preview)}${r.rule_text.length > 90 ? '…' : ''}</div>
        </div>
        ${expanded ? ruleDetailHTML(r) : ''}
      </div>
    </div>`;
  }).join('');
  el.innerHTML = head + items + extractCandHTML();
  if (S.focusedRuleId) {
    autoGrow(document.getElementById('inspRationale'));
    autoGrow(document.getElementById('inspComment'));
  }
  renderKbBar();   // reflect whether the focused rule is awaiting a tag
}

// Two dropdowns: SOURCE (human/LLM) HIDES to show only that category; TYPE (deontic
// tags · context sub-types) FADES non-matches. Counts are cross-aware (each respects
// the other dropdown's selection).
function filterBarHTML() {
  const cap = s => s ? s[0].toUpperCase() + s.slice(1) : s;
  // Source counts (You/LLM/Revised) are independent of the TYPE filter (which only
  // fades) — so e.g. "Revised (3)" shows the true count even with a tag/Untagged filter on.
  const cntSrc  = src => S.rules.filter(r => matchesSrc(r, src)).length;
  const cntType = ft  => S.rules.filter(r => matchesType(r, ft) && matchesSrc(r)).length;
  const selS = v => curFilterSrc() === v ? ' selected' : '';
  const selT = v => curFilterType() === v ? ' selected' : '';
  const optS = (v, label) => `<option value="${v}"${selS(v)}>${label} (${cntSrc(v)})</option>`;
  const optT = (v, label) => `<option value="${v}"${selT(v)}>${label} (${cntType(v)})</option>`;
  // Extract = provenance (you / LLM). Label = show only rules a human re-tagged.
  const src = (S.mode === 'label')
    ? `<select class="rl-filter-select" title="Show only rules you re-tagged (the LLM's pick is kept)" onchange="setFilterSrc(this.value)">
        ${optS('all', 'All')}${optS('revised', 'Revised')}
      </select>`
    : `<select class="rl-filter-select" title="Show only this category, or a you-vs-LLM diff" onchange="setFilterSrc(this.value)">
        ${optS('all', 'All')}${optS('hand', 'You')}${optS('llm', 'LLM')}
        <optgroup label="LLM by panel agreement">
          ${optS('llm-unanimous', 'LLM · unanimous 3/3')}${optS('llm-majority', 'LLM · majority 2/3 (split)')}
        </optgroup>
        <optgroup label="Diff · you vs LLM (matched by span)">
          ${optS('human-only', 'You only — LLM missed')}${optS('llm-only', 'LLM only — not in yours')}${optS('mismatch', 'Mismatch · rule vs context')}
        </optgroup>
      </select>`;
  // Extract = filter by KIND (Rule/Context, the green/yellow axis). Label = by
  // deontic tag (+ Untagged) and context sub-type.
  const type = (S.mode === 'extract')
    ? `<select class="rl-filter-select" title="Filter by kind / action axis — fades non-matches" onchange="setFilterType(this.value)">
        ${optT('all', 'All kinds')}${optT('rule', 'Rule')}${optT('context', 'Context')}
      </select>`
    : `<select class="rl-filter-select" title="Filter by tag / context type — fades non-matches" onchange="setFilterType(this.value)">
        ${optT('all', 'All types')}
        <optgroup label="Rule">
          ${optT('rule', 'Rule · All')}
          ${TAGS.map(t => optT('rule:' + t, cap(t.toLowerCase()))).join('')}
          ${optT('rule:none', 'None')}
        </optgroup>
        <optgroup label="Context">
          ${optT('context', 'Context · All')}
          ${CONTEXT_TYPES.map(t => optT('context:' + t, cap(t))).join('')}
        </optgroup>
      </select>`;
  return `<div class="rl-filter-row">${src}${type}</div>`;
}

function moveFocus(delta) {
  // When a type filter / search is active, navigate only the MATCHING (non-faded)
  // items — j/k jumps to the next filtered result, skipping the faded ones.
  let vis = visibleRules();
  if (filterActive()) vis = vis.filter(matchesFilter);
  if (!vis.length) return;
  const idx = vis.findIndex(r => r.id === S.focusedRuleId);
  const next = idx < 0
    ? (delta > 0 ? 0 : vis.length - 1)
    : clamp(idx + delta, 0, vis.length - 1);
  setFocusedRule(vis[next].id);
}

// ─── Inspector ───────────────────────────────────────────────
function posLabel(r) {
  if (r.line_start) return `Line ${r.line_start}${r.line_end && r.line_end !== r.line_start ? '–' + r.line_end : ''}`;
  if (r.char_start != null) return `chars ${r.char_start}–${r.char_end}`;
  return 'no position';
}

// Expanded detail rendered inline inside the focused rule's accordion card.
function ruleDetailHTML(r) {
  // Extract mode = decide the SPAN's kind (Rule/Context). Label mode = assign the
  // deontic tag (or context sub-type) and inspect the judge votes.
  const kindToggle = (S.mode === 'extract') ? `<div class="kind-toggle k-${ruleKind(r)}">
      <button class="${ruleKind(r) === 'context' ? 'active' : ''}" onclick="setKind('context')">Context</button>
      <button class="${ruleKind(r) === 'rule' ? 'active' : ''}" onclick="setKind('rule')">Rule</button>
    </div>` : '';
  const tagSec = (S.mode === 'label') ? `<div id="tagSection">${tagSectionHTML(r)}</div>` : '';
  // Ambiguity-for-action slider — rules only, shown in both Extract and Label.
  const actionSec = (ruleKind(r) === 'rule') ? `<div id="ambSection">${ambiguitySectionHTML(r)}</div>` : '';
  const ring = (S.mode === 'label') ? voteInspectRow(r) : '';
  return `<div class="rl-detail">
    ${kindToggle}
    ${tagSec}
    ${actionSec}
    ${ring}
    <div class="insp-label">Comment</div>
    <textarea class="insp-comment" id="inspComment" placeholder="Your comment… (Enter to save · Shift+Enter for newline)"
      oninput="autoGrow(this)" onblur="saveComment()" onkeydown="commentKey(event)">${esc(r.notes || '')}</textarea>

    <div class="insp-actions">
      <span class="insp-status" id="inspStatus"></span>
      <button class="insp-del" onclick="deleteFocusedRule()">Delete ${ruleKind(r) === 'context' ? 'context' : 'rule'}</button>
    </div>
  </div>`;
}
// A "judge votes: 2/3 PRESCRIPTION — inspect" row in the Label detail panel.
function voteInspectRow(r) {
  const info = S.judge.label;
  const votes = info && info.byRule ? info.byRule[r.id] : null;
  if (!votes || !votes.length) return '';
  const ring = voteRingHTML(votes, 'label',
    `event.stopPropagation();openVoteInspector('label','${r.id}')`, 'inspect all judges');
  return `<div class="insp-label">Judge votes</div>
    <div class="rl-ring-wrap" style="cursor:pointer" onclick="openVoteInspector('label','${r.id}')">
      ${ring}<span class="rl-ring-cnt">${votes.length} judges · click to inspect</span></div>`;
}

// Type picker: deontic tag for 'rule' items, sub-type for 'context' items.
function tagSectionHTML(r) {
  if (ruleKind(r) === 'context') {
    const btns = CONTEXT_TYPES.map(t =>
      `<button class="tag-btn ctx${r.context_type === t ? ' active ctx' : ''}" onclick="setContextType('${t}')">${t[0].toUpperCase() + t.slice(1)}</button>`
    ).join('');
    return `<div class="insp-label">Context type</div><div class="tag-row ctx">${btns}</div>`;
  }
  const tagBtns = TAGS.map(t =>
    `<button class="tag-btn${deonticTag(r) === t ? ' active ' + t.toLowerCase() : ''}" onclick="setTag('${t}')">${t}</button>`
  ).join('');
  // Show the baseline (the LLM vote's pick, or what it was before you changed it) so a
  // change is visible and revertable. Re-rendered in place by refreshTagSection.
  let contrast = '';
  const base = tagBaseline(r);               // undefined = no baseline; null = untagged baseline
  if (r.llm_tag) {
    contrast = tagRevised(r)
      ? `<div class="tag-contrast revised">LLM picked <b style="color:${TYPE_BADGE[r.llm_tag] || '#888'}">${esc(r.llm_tag)}</b> — you changed it
           <button class="tag-revert" onclick="revertTag()" title="Restore the original tag">↺ revert</button></div>`
      : `<div class="tag-contrast">LLM picked <b style="color:${TYPE_BADGE[r.llm_tag] || '#888'}">${esc(r.llm_tag)}</b> — kept</div>`;
  } else if (tagRevised(r)) {                 // human-set tag with no LLM pick (e.g. judge left it untagged)
    contrast = `<div class="tag-contrast revised">Originally <b>${base ? esc(base) : 'untagged'}</b> — you changed it
           <button class="tag-revert" onclick="revertTag()" title="Restore the original tag">↺ revert</button></div>`;
  }
  return `<div class="insp-label">Tag</div><div class="tag-row">${tagBtns}</div>${contrast}`;
}
// Ambiguity-for-action slider (rules only): 0 = specific/enforceable → 100 = vague/aspirational.
// The slider holds YOUR gold score; the 3-judge LLM mean is shown beside it as a reference.
// If you haven't scored it yet, the thumb sits at the LLM mean (or 50) and is marked "unset".
function ambiguitySectionHTML(r) {
  const human = (r.ambiguity != null) ? Math.round(r.ambiguity) : null;
  const llm = (r.llm_ambiguity != null) ? Math.round(r.llm_ambiguity) : null;
  const val = (human != null) ? human : (llm != null ? llm : 50);
  const humanLab = (human != null)
    ? `<b class="amb-num" style="color:${ambColor(human)}">${human}</b><span class="amb-den">/100</span>`
    : `<span class="amb-unset">unset — drag to set</span>`;
  const llmRef = (llm != null)
    ? `<span class="amb-llm" title="mean of the 3 judges">LLM mean <b style="color:${ambColor(llm)}">${llm}</b></span>`
    : `<span class="amb-llm amb-dim">no LLM score yet</span>`;
  return `<div class="insp-label">Ambiguity for action <span class="amb-ends">0 specific · 100 vague</span></div>
    <div class="amb-row">
      <input type="range" class="amb-slider" min="0" max="100" step="1" value="${val}"
             oninput="ambLabel(this.value)" onchange="setAmbiguity(this.value)">
    </div>
    <div class="amb-foot"><span id="ambVal">${humanLab}</span>${llmRef}${human != null
        ? `<button class="tag-revert" onclick="clearAmbiguity()" title="Clear your score">↺ clear</button>` : ''}</div>`;
}
function ambLabel(v) {   // live label while dragging (no save until release)
  const el = document.getElementById('ambVal'); const n = Math.round(v);
  if (el) el.innerHTML = `<b class="amb-num" style="color:${ambColor(n)}">${n}</b><span class="amb-den">/100</span>`;
}
async function setAmbiguity(v) {
  const r = ruleById(S.focusedRuleId);
  if (!r || ruleKind(r) !== 'rule') return;
  const nv = Math.max(0, Math.min(100, Math.round(parseFloat(v))));
  const prev = r.ambiguity;
  r.ambiguity = nv;
  renderRuleList();
  await api(`/api/rules/${r.id}`, 'PATCH', { ambiguity: nv, batch_id: S.batchId, annotator: S.userName });
  pushUndo('ambiguity', async () => {
    r.ambiguity = (prev == null ? null : prev); renderRuleList();
    await api(`/api/rules/${r.id}`, 'PATCH', { ambiguity: (prev == null ? null : prev), batch_id: S.batchId, annotator: S.userName });
  });
}
async function clearAmbiguity() {
  const r = ruleById(S.focusedRuleId);
  if (!r || r.ambiguity == null) return;
  const prev = r.ambiguity;
  r.ambiguity = null;
  renderRuleList();
  await api(`/api/rules/${r.id}`, 'PATCH', { ambiguity: null, batch_id: S.batchId, annotator: S.userName });
  pushUndo('ambiguity', async () => {
    r.ambiguity = prev; renderRuleList();
    await api(`/api/rules/${r.id}`, 'PATCH', { ambiguity: prev, batch_id: S.batchId, annotator: S.userName });
  });
}
// Restore the focused rule's tag to its baseline (the LLM pick or the pre-edit value),
// clearing the "revised" state.
async function revertTag() {
  const r = ruleById(S.focusedRuleId);
  if (!r) return;
  const base = tagBaseline(r);               // undefined / null(untagged) / a tag
  if (base === undefined) return;
  const target = base || null;
  if ((r.tag || null) === target) return;
  const prevTag = r.tag;
  r.tag = target;
  refreshTagSection(r);     // updates buttons + contrast + header badge in place
  refreshCardColor(r);
  renderKbBar();
  await api(`/api/rules/${r.id}`, 'PATCH', { tag: target });
  // 'Revised' filter membership may have changed — keep the list count honest.
  if (curFilterSrc() === 'revised') renderRuleList();
  pushUndo('tag', () => restoreRuleFields(r.id, { tag: prevTag }));
}

async function setKind(k) {
  const r = S.rules.find(x => x.id === S.focusedRuleId);
  if (!r || ruleKind(r) === k) return;
  const prev = { kind: r.kind, tag: r.tag, context_type: r.context_type, reviewed: !!r.reviewed,
                 llm_kind: r.llm_kind, llm_char_start: r.llm_char_start, llm_char_end: r.llm_char_end };
  const patch = { kind: k };
  ensureLlmBaseline(r, patch);   // capture the pre-edit kind/span as the baseline if not recorded
  r.kind = k;
  if (k === 'context') { r.tag = null; patch.tag = null; }            // rules-only deontic tag
  else { r.context_type = null; patch.context_type = null; }          // context-only sub-type
  if (markReviewed(r)) patch.reviewed = true;                          // changing kind = human review
  // (red is computed: kind now differs from llm_kind → red; toggling back → green)
  await api(`/api/rules/${r.id}`, 'PATCH', patch);
  renderViewer();        // highlight colour changes (kind / red for edited)
  renderRightPanel();    // re-render: swap Tag↔Context-type picker, update filter membership
  pushUndo('kind', () => restoreRuleFields(r.id, prev));
}

// Switch the rule at the current clause between rule/context WITHOUT leaving the clause
// selection — lets r/c re-label an already-labelled clause (e.g. r then c to flip it).
async function switchRuleKind(rule, kind) {
  if (!rule || ruleKind(rule) === kind) return;
  S.focusedRuleId = rule.id;        // setKind operates on the focused rule
  await setKind(kind);              // PATCH + re-render with the new kind colour
  S.focusedRuleId = null;
  paintFocus();                     // drop the transient focus styling
  if (S._selClause) showClauseHighlight(S._selClause.start, S._selClause.end);   // keep the cursor visible
}

// Auto-grow a textarea to fit its content, up to its CSS max-height, then scroll.
function autoGrow(el) {
  if (!el) return;
  el.style.height = 'auto';
  const max = parseInt(getComputedStyle(el).maxHeight, 10) || 320;
  const h = Math.min(el.scrollHeight, max);
  el.style.height = h + 'px';
  el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
}

function setInspStatus(msg, cls = '') {
  const el = document.getElementById('inspStatus');
  if (el) { el.textContent = msg; el.className = 'insp-status' + (cls ? ' ' + cls : ''); }
}

// Solid colour for a vote value, per mode (Label = deontic tag; Relation = edge type).
function voteColor(mode, val) {
  if (mode === 'relation') return relColor(val);
  return TYPE_BADGE[val] || '#b8b8c4';   // label: tag colour; null/abstain → grey
}
// Conic-gradient agreement ring from a list of votes. `onclick` opens the inspector.
// Friendly model display name: anthropic/claude-opus-4-8 → "Opus 4.8", openai/gpt-5.5 → "GPT 5.5".
function prettyModel(m) {
  const slug = String(m || '').split('/').pop();
  const MAP = {
    'claude-opus-4-8': 'Opus 4.8', 'claude-opus-4-6': 'Opus 4.6',
    'claude-sonnet-4-6': 'Sonnet 4.6', 'claude-sonnet-4-5': 'Sonnet 4.5', 'claude-haiku-4-5': 'Haiku 4.5',
    'gpt-5.5': 'GPT 5.5', 'gpt-5': 'GPT 5', 'gpt-5-mini': 'GPT 5 Mini',
    'gemini-3.1-pro-preview': 'Gemini 3.1 Pro', 'gemini-3.5-flash': 'Gemini 3.5 Flash',
    'gemini-2.5-pro': 'Gemini 2.5 Pro', 'gemini-2.5-flash': 'Gemini 2.5 Flash',
    'grok-4.3': 'Grok 4.3', 'grok-4': 'Grok 4',
    'sonar': 'Sonar', 'sonar-pro': 'Sonar Pro',
    'sonar-reasoning': 'Sonar Reasoning', 'sonar-reasoning-pro': 'Sonar Reasoning Pro',
  };
  if (MAP[slug]) return MAP[slug];
  // generic fallback: version dashes → dots (4-8 → 4.8), then Title Case
  return slug.replace(/(\d)-(\d)/g, '$1.$2').split('-')
    .map(w => /^(gpt|ai|llm)$/i.test(w) ? w.toUpperCase() : (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ');
}
function voteRingHTML(votes, mode, onclick, title) {
  if (!votes || !votes.length) return '';
  const n = votes.length, seg = 100 / n;
  const stops = votes.map((v, i) =>
    `${voteColor(mode, v.value)} ${(i * seg).toFixed(2)}% ${((i + 1) * seg).toFixed(2)}%`).join(', ');
  return `<span class="vote-ring" title="${escAttr(title || '')}" onclick="${onclick}"`
    + ` style="background:conic-gradient(${stops})"></span>`;
}
// Centered modal: every judge's vote + short rationale for one rule (Label) or edge (Relation).
function openVoteInspector(mode, key) {
  const info = S.judge[mode];
  if (!info) return;
  let votes, quote;
  if (mode === 'relation') {
    votes = (info.byEdge || {})[key] || [];
    const [s, t] = key.split('::');
    quote = `${ruleShort(s, 56)}  →  ${ruleShort(t, 56)}`;
  } else {
    votes = (info.byRule || {})[key] || [];
    const r = ruleById(key); quote = r ? r.rule_text : '';
  }
  const tally = {};
  for (const v of votes) { const k = v.value || '—'; tally[k] = (tally[k] || 0) + 1; }
  const total = votes.length || 1;
  const chips = Object.entries(tally).sort((a, b) => b[1] - a[1]).map(([val, n]) =>
    `<span class="vi-chip" style="background:${voteColor(mode, val === '—' ? null : val)}">`
    + `${esc(val)} ${n}/${votes.length} · ${Math.round(100 * n / total)}%</span>`).join('');
  const rows = votes.map(v => `<tr>
    <td class="vi-model">${esc(prettyModel(v.model))}</td>
    <td class="vi-vote" style="color:${voteColor(mode, v.value)}">${esc(v.value || '—')}</td>
    <td class="vi-rat">${esc(v.rationale || '')}</td></tr>`).join('');
  document.getElementById('voteInspector')?.remove();
  const modal = document.createElement('div');
  modal.id = 'voteInspector'; modal.className = 'modal-backdrop';
  modal.addEventListener('mousedown', e => { if (e.target === modal) modal.remove(); });
  modal.innerHTML = `<div class="modal-card vi-card">
    <div class="modal-head"><span class="tool-title">Judge votes · ${esc(mode)}</span>
      <span style="font-size:11px;color:#9090b0;margin-left:6px">${info.judge_total} judges · accept ≥ ${info.threshold}</span>
      <div style="flex:1"></div>
      <button class="insp-exit" onclick="document.getElementById('voteInspector').remove()" title="Close (Esc)">✕</button></div>
    <div class="modal-body" style="overflow:auto;display:block">
      <div class="vi-quote">${esc(quote)}</div>
      <div class="vi-tally">${chips || '<span style="color:#aaa;font-size:12px">no votes recorded</span>'}</div>
      <table class="vi-table"><thead><tr><th>Judge</th><th>Vote</th><th>Rationale</th></tr></thead>
      <tbody>${rows}</tbody></table>
    </div></div>`;
  document.body.appendChild(modal);
}

// Header badge: Extract → the span's kind (RULE/CONTEXT). Label → deontic tag /
// context sub-type, plus the vote ring (click to inspect).
function kindBadge(r) {
  const k = ruleKind(r);
  return `<span class="rl-kind ${k}">${k.toUpperCase()}</span>`;
}
function tagBadgeOnly(r) {
  if (ruleKind(r) === 'context')
    return `<span class="rl-tag context">${r.context_type ? r.context_type.toUpperCase() : 'CONTEXT'}</span>`;
  const dt = deonticTag(r);   // 'NONE'/null both → no deontic tag → "NONE"
  return dt ? `<span class="rl-tag ${dt.toLowerCase()}">${dt}</span>`
            : `<span class="rl-tag" style="background:#eceef2;color:#8a8aa6">NONE</span>`;
}
function labelRingHTML(r) {
  const info = S.judge.label;
  const votes = info && info.byRule ? info.byRule[r.id] : null;
  if (!votes || !votes.length) return '';
  const ring = voteRingHTML(votes, 'label',
    `event.stopPropagation();openVoteInspector('label','${r.id}')`,
    votes.length + ' judge votes — click to inspect');
  return `<span class="rl-ring-wrap">${ring}</span>`;
}
function relRingHTML(rel) {
  const info = S.judge.relation;
  const key = rel.source_id + '::' + rel.target_id;
  const votes = info && info.byEdge ? info.byEdge[key] : null;
  if (!votes || !votes.length) return '';
  return voteRingHTML(votes, 'relation',
    `event.stopPropagation();openVoteInspector('relation','${key}')`,
    votes.length + ' judge votes — click to inspect');
}
function badgeHTML(r) {
  if (S.mode === 'extract') return kindBadge(r) + extractCardRingHTML(r);
  return tagBadgeOnly(r) + labelRingHTML(r);
}
// Agreement ring for a committed Extract span (vote_count/judge_total); click → per-model decisions.
function extractCardRingHTML(r) {
  if (r.vote_count == null || !r.judge_total) return '';
  const k = ruleKind(r);
  return `<span class="rl-ring-wrap" style="cursor:pointer" title="${r.vote_count}/${r.judge_total} judges — click for each model's decision"`
    + ` onclick="event.stopPropagation();openExtractVotes('${r.id}')">${extractRingHTML(r.vote_count, r.judge_total, k)}`
    + `<span class="rl-ring-cnt">${r.vote_count}/${r.judge_total}</span></span>`;
}
// Each judge's decision for a committed Extract rule — overlap its span against the batch's
// stored extract votes (client-side; extract votes carry no rule_id, so we match by span).
function openExtractVotes(ruleId) {
  const r = ruleById(ruleId), info = S.judge.extract;
  if (!r || !info) return;
  const rs = Number(r.char_start), re = Number(r.char_end);
  if (!(re > rs)) return;
  const seen = {};
  for (const v of (info.votes || [])) {
    if (v.char_start == null || v.char_end == null) continue;
    const inter = Math.max(0, Math.min(re, v.char_end) - Math.max(rs, v.char_start));
    if (inter <= 0) continue;
    const recip = Math.min(inter / (re - rs), inter / ((v.char_end - v.char_start) || 1));
    if (recip >= 0.5 && seen[v.judge_idx] == null) seen[v.judge_idx] = { model: v.model, kind: v.kind };
  }
  const models = info.models || [];
  const list = (models.length
    ? models.map((model, idx) => ({ model, kind: seen[idx] && seen[idx].kind, voted: !!seen[idx] }))
    : Object.values(seen).map(v => ({ model: v.model, kind: v.kind, voted: true })))
    .sort((a, b) => (b.voted - a.voted) || prettyModel(a.model).localeCompare(prettyModel(b.model)));
  const colOf = k => k === 'context' ? '#a16207' : (k === 'rule' ? '#15803d' : '#b0b0c0');
  const body = list.map(x => `<tr><td class="vi-model">${esc(prettyModel(x.model))}</td>`
    + `<td class="vi-vote" style="color:${colOf(x.kind)}">${x.voted ? (x.kind || '').toUpperCase() : '— no span'}</td></tr>`).join('');
  document.getElementById('voteInspector')?.remove();
  const modal = document.createElement('div');
  modal.id = 'voteInspector'; modal.className = 'modal-backdrop';
  modal.addEventListener('mousedown', e => { if (e.target === modal) modal.remove(); });
  modal.innerHTML = `<div class="modal-card vi-card">
    <div class="modal-head"><span class="tool-title">Model decisions · extract</span>
      <span style="font-size:11px;color:#9090b0;margin-left:6px">${r.vote_count}/${r.judge_total} agreed ${esc(ruleKind(r))}</span>
      <div style="flex:1"></div>
      <button class="insp-exit" onclick="document.getElementById('voteInspector').remove()" title="Close (Esc)">✕</button></div>
    <div class="modal-body" style="overflow:auto;display:block">
      <div class="vi-quote">${esc(r.rule_text)}</div>
      <table class="vi-table"><thead><tr><th>Judge</th><th>Decision</th></tr></thead><tbody>${body}</tbody></table>
    </div></div>`;
  document.body.appendChild(modal);
}
// Below-threshold ("unmatched") Extract spans — shown shaded once a kind/category is chosen.
function extractCandHTML() {
  if (S.mode !== 'extract') return '';
  const ft = curFilterType();
  if (ft !== 'rule' && ft !== 'context') return '';
  const info = S.judge.extract, cands = (info && info.candidates) || [], jt = (info && info.judge_total) || 0;
  const matching = cands.filter(c => (c.kind === 'context' ? 'context' : 'rule') === ft)
                        .sort((a, b) => a.char_start - b.char_start);
  if (!matching.length) return '';
  return `<div class="rl-cand-head">${matching.length} below threshold · ${ft}</div>`
    + matching.map(c => candCardHTML(c, jt)).join('');
}
function candCardHTML(c, jt) {
  const k = c.kind === 'context' ? 'context' : 'rule';
  const content = S.currentFile?.content || '';
  const txt = content.slice(c.char_start, c.char_end).replace(/\s+/g, ' ').trim();
  const line = content.slice(0, c.char_start).split('\n').length;
  return `<div class="rl-item ex-cand" style="${rcVars({ bdr: EXTRACT_COL[k].act, bg: EXTRACT_COL[k].light })}">
    <div class="rl-bar"></div>
    <div class="rl-body"><div class="rl-header">
      <div class="rl-top"><span class="rl-kind ${k}">${k.toUpperCase()}</span><span class="ex-below">below</span><span class="rl-pos">Line ${line}</span>
        <span class="rl-flags rl-ring-wrap">${extractRingHTML(c.vote_count || 0, jt, k)}<span class="rl-ring-cnt">${c.vote_count || 0}/${jt}</span></span></div>
      <div class="rl-text">${esc(txt.slice(0, 90))}${txt.length > 90 ? '…' : ''}</div>
    </div></div>
  </div>`;
}

function refreshTagSection(r) {
  const el = document.getElementById('tagSection');
  if (el) el.innerHTML = tagSectionHTML(r);
  // keep the collapsed-header tag badge in sync (in place — preserves textareas + ring)
  const top = document.getElementById('rl-' + r.id)?.querySelector('.rl-top');
  if (top) {
    const html = tagBadgeOnly(r);
    const old = top.querySelector('.rl-tag');
    if (old) old.outerHTML = html;
    else top.insertAdjacentHTML('afterbegin', html);
  }
}

// Mark an LLM item as human-reviewed (purple). Returns true if it just flipped.
function markReviewed(r) {
  if (r.source === 'hand' || r.reviewed) return false;
  r.reviewed = true;
  return true;
}

// toggle=true (button click): clicking the active tag clears it. toggle=false
// (a/s/d/f keyboard): always SET the tag, so re-pressing the current key is a no-op.
async function setTag(t, toggle = true) {
  const r = S.rules.find(x => x.id === S.focusedRuleId);
  if (!r) return;
  const newTag = (toggle && r.tag === t) ? null : t;
  if (newTag === r.tag) return;             // no change (e.g. keyboard 'set' on the current tag)
  const prev = { tag: r.tag, reviewed: !!r.reviewed, base_tag: r.base_tag };
  const patch = { tag: newTag };
  // Capture the tag baseline on the FIRST change so "Revised" can detect it and a revert
  // un-flags it. ('NONE' = it was untagged.) Skip if already baselined or already an LLM pick.
  if (r.base_tag == null && r.llm_tag == null) {
    r.base_tag = r.tag || 'NONE'; patch.base_tag = r.base_tag;
  }
  r.tag = newTag;
  const flipped = markReviewed(r);          // editing an LLM tag = human review
  if (flipped) patch.reviewed = true;
  refreshTagSection(r);                     // update buttons + LLM contrast in place
  if (flipped) refreshCardColor(r);         // blue → purple in place
  renderKbBar();                            // tag set/cleared → refresh the a/s/d/f hint
  // The "Revised" filter membership can change with the tag — re-render the list so a
  // rule appears/disappears from the filtered view (and the count stays honest).
  if (curFilterSrc() === 'revised') renderRuleList();
  await api(`/api/rules/${r.id}`, 'PATCH', patch);
  pushUndo('tag', () => restoreRuleFields(r.id, prev));
}

// Context sub-type (condition / reference / definition) — parallel to setTag.
async function setContextType(t) {
  const r = S.rules.find(x => x.id === S.focusedRuleId);
  if (!r) return;
  const prev = { context_type: r.context_type, reviewed: !!r.reviewed };
  r.context_type = r.context_type === t ? null : t;   // click the active one to clear
  const patch = { context_type: r.context_type };
  const flipped = markReviewed(r);
  if (flipped) patch.reviewed = true;
  refreshTagSection(r);                                // update buttons + header badge in place
  if (flipped) refreshCardColor(r);
  await api(`/api/rules/${r.id}`, 'PATCH', patch);
  pushUndo('context type', () => restoreRuleFields(r.id, prev));
}

async function saveComment() {
  const r = S.rules.find(x => x.id === S.focusedRuleId);
  const inp = document.getElementById('inspComment');
  if (!r || !inp) return;
  const notes = inp.value.trim() || null;
  if (notes === (r.notes || null)) return;
  const prevNotes = r.notes || null;
  const wasReviewed = isReviewed(r);
  r.notes = notes;
  if (isReviewed(r) !== wasReviewed) refreshCardColor(r);   // comment added/removed → toggle purple
  await api(`/api/rules/${r.id}`, 'PATCH', { notes });
  setInspStatus('Comment saved', 'ok');
  pushUndo('comment', () => restoreRuleFields(r.id, { notes: prevNotes }));
}

function commentKey(e) {
  // Enter saves the comment (via blur→saveComment) AND closes/un-selects the rule;
  // Shift+Enter inserts a newline.
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    e.target.blur();        // fires saveComment() synchronously (captures the value)
    exitInspector();        // collapse + un-select the rule
  }
  e.stopPropagation();
}

// Delete the rule covering the currently-selected clause (when none is focused) —
// e.g. press Delete on the clause you just labelled to remove it. The selection stays
// on the same unit afterward so you can re-label it or move on with ↑/↓.
async function deleteRuleAtClause() {
  const sel = S._selClause || S.selection; if (!sel) return;
  const r = ruleAtSel(sel);
  if (!r) return;
  const range = { start: sel.start, end: sel.end };
  S.focusedRuleId = r.id;
  await deleteFocusedRule();
  const list = clauseList();                                   // re-select the same unit
  const cov = list.filter(c => c.end > range.start && c.start < range.end);
  if (cov.length === 1) selectClause(cov[0]);
  else if (cov.length > 1) selectClauseRange(cov[0], cov[cov.length - 1], list);
}
async function deleteFocusedRule() {
  const r = S.rules.find(x => x.id === S.focusedRuleId);
  if (!r) return;
  const snap = { ...r };   // capture for undo (full fidelity)
  // relations touching this rule cascade-delete server-side — capture them too
  const relsTouching = S.relations.filter(e => e.source_id === r.id || e.target_id === r.id).map(e => ({ ...e }));
  await api(`/api/rules/${r.id}`, 'DELETE');
  S.rules = S.rules.filter(x => x.id !== r.id);
  S.relations = S.relations.filter(e => e.source_id !== r.id && e.target_id !== r.id);   // mirror cascade
  S.focusedRuleId = null;          // collapse to the list — don't auto-open the next rule
  renderViewer();
  renderRightPanel();
  refreshFileBadge(S.currentFile?.id);
  pushUndo('delete', () => restoreItems([snap], relsTouching, snap.id));
}


// ─── Tool view (editable prompts) ────────────────────────────
const MODEL_OPTIONS = `
  <optgroup label="Perplexity">
    <option value="sonar">sonar</option>
    <option value="sonar-pro">sonar-pro</option>
    <option value="sonar-reasoning-pro">sonar-reasoning-pro</option>
    <option value="sonar-deep-research">sonar-deep-research</option>
  </optgroup>
  <optgroup label="Anthropic (via Perplexity)">
    <option value="anthropic/claude-haiku-4-5">claude-haiku-4-5</option>
    <option value="anthropic/claude-sonnet-4-5">claude-sonnet-4-5</option>
    <option value="anthropic/claude-sonnet-4-6">claude-sonnet-4-6</option>
    <option value="anthropic/claude-opus-4-5">claude-opus-4-5</option>
    <option value="anthropic/claude-opus-4-6">claude-opus-4-6</option>
    <option value="anthropic/claude-opus-4-7">claude-opus-4-7</option>
    <option value="anthropic/claude-opus-4-8">claude-opus-4-8</option>
  </optgroup>
  <optgroup label="OpenAI (via Perplexity)">
    <option value="openai/gpt-5-mini">gpt-5-mini</option>
    <option value="openai/gpt-5">gpt-5</option>
    <option value="openai/gpt-5.1">gpt-5.1</option>
    <option value="openai/gpt-5.2">gpt-5.2</option>
    <option value="openai/gpt-5.4-nano">gpt-5.4-nano</option>
    <option value="openai/gpt-5.4-mini">gpt-5.4-mini</option>
    <option value="openai/gpt-5.4">gpt-5.4</option>
    <option value="openai/gpt-5.5">gpt-5.5</option>
  </optgroup>
  <optgroup label="Google (via Perplexity)">
    <option value="google/gemini-3.1-flash-lite">gemini-3.1-flash-lite</option>
    <option value="google/gemini-3.1-flash-lite-preview">gemini-3.1-flash-lite-preview</option>
    <option value="google/gemini-3-flash-preview">gemini-3-flash-preview</option>
    <option value="google/gemini-3.5-flash">gemini-3.5-flash</option>
    <option value="google/gemini-3.1-pro-preview">gemini-3.1-pro-preview</option>
  </optgroup>
  <optgroup label="xAI (via Perplexity)">
    <option value="xai/grok-4.20-non-reasoning">grok-4.20-non-reasoning</option>
    <option value="xai/grok-4.20-reasoning">grok-4.20-reasoning</option>
    <option value="xai/grok-4.20-multi-agent">grok-4.20-multi-agent</option>
    <option value="xai/grok-4.3">grok-4.3</option>
  </optgroup>`;

function toggleTool() {
  if (!S.currentFile || S.judgeRunning) return;   // locked while a run is in flight
  S.toolMode = !S.toolMode;
  document.getElementById('judgeBtn').classList.toggle('active', S.toolMode);
  renderJudgeModal();
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// The loading screen: one progress bar PER judge so you can watch them run in
// parallel and finish independently (indeterminate while running → solid on done).
function judgeProgressHTML() {
  const p = S.judgeProgress;
  if (!p) return `<div class="spinner"></div><div class="judge-loading-text">Starting judges…</div>`;
  const doneN = p.judges.filter(j => j.status !== 'running').length;
  // All judges returned → the server is now clustering votes + recording the accepted
  // results. Tell the user so the finished bars don't look stuck.
  const aggregating = doneN === p.judge_total;
  const noun = p.mode === 'relation' ? 'relations' : (p.mode === 'label' ? 'tags' : 'rules');
  const rows = p.judges.map((j, i) => `
    <div class="jp-item">
      <span class="jp-name">Judge ${i + 1} · ${esc(prettyModel(j.model))}</span>
      <div class="jp-bar jp-${j.status}"><div class="jp-fill"></div></div>
    </div>`).join('');
  const head = aggregating
    ? `Judges done — aggregating votes & recording accepted ${noun}…`
    : `Running ${p.judge_total} judge${p.judge_total === 1 ? '' : 's'} in parallel · ${esc(modeDef(p.mode).label)} — ${doneN}/${p.judge_total} done`;
  const aggRow = aggregating
    ? `<div class="jp-item jp-agg"><span class="jp-name">Aggregating accepted ${noun}…</span>
         <div class="jp-bar jp-running"><div class="jp-fill"></div></div></div>`
    : '';
  return `<div class="judge-loading-text">${head}</div>
    <div class="jp-list">${rows}${aggRow}</div>`;
}
// Update the loading bars in place (no full modal rebuild → no flicker).
function renderJudgeProgress() {
  const el = document.getElementById('judgeLoading');
  if (el) el.innerHTML = judgeProgressHTML();
}

// The LLM judge is a centered pop-up modal: a panel of judges (one model each), an
// acceptance threshold, and the prompt — for the CURRENT pipeline stage (S.mode).
function renderJudgeModal() {
  let modal = document.getElementById('judgeModal');
  if (!S.toolMode) { if (modal) modal.remove(); return; }
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'judgeModal';
    modal.className = 'modal-backdrop';
    modal.addEventListener('mousedown', e => { if (e.target === modal && !S.judgeRunning) toggleTool(); });
    document.body.appendChild(modal);
  }
  if (S.judgeRunning) {
    modal.innerHTML = `<div class="modal-card"><div class="judge-loading" id="judgeLoading">${judgeProgressHTML()}</div></div>`;
    return;
  }
  const md = modeDef(S.mode);
  const cfg = S.judgeCfg[S.mode];
  const N = cfg.judges.length;
  const judgeRows = cfg.judges.map((j, i) => `
    <div class="judge-item">
      <span class="jn">Judge ${i + 1}</span>
      <select onchange="setJudgeModel(${i}, this.value)">${MODEL_OPTIONS}</select>
      ${N > 1 ? `<button class="judge-del" title="Remove judge" onclick="removeJudge(${i})">✕</button>` : ''}
    </div>`).join('');
  // Stage gating.
  const rules = S.rules.filter(r => (r.kind || 'rule') === 'rule');
  const untaggedN = rules.filter(r => !deonticTag(r)).length;   // 'NONE'/null both count as untagged
  let gate = '', disabled = false;
  if (S.mode === 'label' && rules.length < 1) { gate = 'No rules to label yet — run Extract first.'; disabled = true; }
  if (S.mode === 'relation') {
    if (S.rules.length < 2) { gate = 'Need ≥ 2 rules/context to relate — run Extract first.'; disabled = true; }
    else if (untaggedN > 0) { gate = `Tag every rule in Label first — ${untaggedN} still untagged. Relations are built from context + tagged rules.`; disabled = true; }
  }
  const tabs = MODE_DEFS.map(m =>
    `<button class="jm-tab${m.id === S.mode ? ' active' : ''}" onclick="judgeSwitchMode('${m.id}')">${m.label}</button>`).join('');
  modal.innerHTML = `
    <div class="modal-card">
      <div class="modal-head">
        <span class="tool-title">LLM judge</span>
        <div class="judge-modes">${tabs}</div>
        <div style="flex:1"></div>
        <button class="insp-exit" onclick="toggleTool()" title="Back to document (Esc)">✕</button>
      </div>
      <div class="modal-body">
        <div class="judge-cfg">
          <div class="judge-cfg-row"><span class="lbl">Judges</span><span class="tool-status" style="flex:1">Each judge votes independently; ${md.label} is decided by their agreement.</span></div>
          <div class="judge-list">${judgeRows}</div>
          <button class="judge-add" onclick="addJudge()"${N >= 7 ? ' disabled' : ''}>+ Add judge</button>
          <div class="thr-row">
            <span class="lbl">Accept ≥</span>
            <input type="range" min="1" max="${N}" value="${cfg.threshold}" oninput="setThreshold(this.value)">
            <span class="thr-val" id="thrVal">${cfg.threshold} / ${N} judges <small>(${Math.round(100 * cfg.threshold / N)}%)</small></span>
          </div>
        </div>
        <textarea class="tool-prompt" id="judgePromptArea" oninput="S.judgeCfg['${S.mode}'].prompt=this.value">${esc(cfg.prompt || '')}</textarea>
      </div>
      <div class="modal-foot">
        <span class="tool-status${disabled ? ' error' : ''}" id="judgeToolStatus">${gate || md.blurb}</span>
        <button class="btn ghost" onclick="restoreDefaultPrompt()" title="Reset this prompt to the built-in default">↺ Restore default</button>
        <button class="btn primary" id="judgeRunBtn" onclick="runJudge()"${disabled ? ' disabled' : ''}>▶ Run ${md.label} · ${N} judge${N === 1 ? '' : 's'}</button>
      </div>
    </div>`;
  // restore each judge's selected model
  modal.querySelectorAll('.judge-item select').forEach((sel, i) => { if (cfg.judges[i]) sel.value = cfg.judges[i].model; });
}

// Switch pipeline stage from inside the modal (also flips the interface mode).
function judgeSwitchMode(m) {
  if (m === S.mode) return;
  const area = document.getElementById('judgePromptArea');
  if (area) S.judgeCfg[S.mode].prompt = area.value;   // stash in-progress edit
  setMode(m);
  renderJudgeModal();
}
function tempMax(model) { return (model || '').startsWith('anthropic/') ? 1 : 2; }  // Anthropic caps at 1.0
function setJudgeModel(i, v) {
  const c = S.judgeCfg[S.mode];
  if (!c.judges[i]) return;
  c.judges[i].model = v;
}
function addJudge() {
  const c = S.judgeCfg[S.mode];
  if (c.judges.length >= 7) return;
  c.judges.push({ model: DEFAULT_JUDGE_MODELS[c.judges.length % DEFAULT_JUDGE_MODELS.length] || 'sonar' });
  renderJudgeModal();
}
function removeJudge(i) {
  const c = S.judgeCfg[S.mode];
  if (c.judges.length <= 1) return;
  c.judges.splice(i, 1);
  if (c.threshold > c.judges.length) c.threshold = c.judges.length;
  renderJudgeModal();
}
function setThreshold(v) {
  const c = S.judgeCfg[S.mode];
  c.threshold = Math.max(1, Math.min(parseInt(v, 10) || 1, c.judges.length));
  const el = document.getElementById('thrVal');
  if (el) el.innerHTML = `${c.threshold} / ${c.judges.length} judges <small>(${Math.round(100 * c.threshold / c.judges.length)}%)</small>`;
}

function setToolStatus(id, msg, cls = '') {
  const el = document.getElementById(id);
  if (el) { el.textContent = msg; el.className = 'tool-status' + (cls ? ' ' + cls : ''); }
}


// ─── File comment (⌘?) ───────────────────────────────────────
// A per-(file, annotator) free-text comment, in a pop-up panel parallel to the
// LLM judge. Saved to the DB (file_comments) and reloaded with the file.
function toggleComment() {
  if (!S.currentFile || S.judgeRunning || S.toolMode) return;  // not on top of the judge
  S.commentMode = !S.commentMode;
  document.getElementById('commentBtn').classList.toggle('active', S.commentMode);
  renderCommentModal();
}

function renderCommentModal() {
  let modal = document.getElementById('commentModal');
  if (!S.commentMode) { if (modal) modal.remove(); return; }
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'commentModal';
    modal.className = 'modal-backdrop';
    // click on the dimmed backdrop (outside the card) closes it
    modal.addEventListener('mousedown', e => { if (e.target === modal) toggleComment(); });
    document.body.appendChild(modal);
  }
  modal.innerHTML = `
    <div class="modal-card" style="max-width:560px">
      <div class="modal-head">
        <span class="tool-title">File comment</span>
        <span style="font-size:11px;color:#9090b0;margin-left:8px">${esc(S.userName || 'no annotator selected')}</span>
        <div style="flex:1"></div>
        <button class="insp-exit" onclick="toggleComment()" title="Back to document (Esc)">✕</button>
      </div>
      <div class="modal-body">
        <textarea class="tool-prompt" id="fileCommentArea" style="min-height:140px"
          placeholder="Your comment on this file… (visible only under your annotator name)"
          onkeydown="if((event.metaKey||event.ctrlKey)&&event.key==='Enter'){event.preventDefault();saveFileComment();}"
        >${esc(S.fileComment || '')}</textarea>
      </div>
      <div class="modal-foot">
        <span class="tool-status" id="commentToolStatus">Sticks to this file for annotator “${esc(S.userName || '?')}”. ⌘↵ to save.</span>
        <button class="btn primary" id="commentSaveBtn" onclick="saveFileComment()">Save</button>
      </div>
    </div>`;
  const ta = document.getElementById('fileCommentArea');
  ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
}

async function loadFileComment() {
  if (!S.currentFile || !S.userName) { S.fileComment = ''; updateCommentBtn(); return; }
  const r = await api(`/api/file-comment/${S.currentFile.id}?annotator=${encodeURIComponent(S.userName)}`);
  S.fileComment = (r && typeof r.comment === 'string') ? r.comment : '';
  updateCommentBtn();
}

async function saveFileComment() {
  const ta = document.getElementById('fileCommentArea');
  if (!ta || !S.currentFile) return;
  if (!S.userName) { setToolStatus('commentToolStatus', 'Pick an annotator first (top right)', 'err'); return; }
  const txt = ta.value.trim();
  const r = await api(`/api/file-comment/${S.currentFile.id}`, 'POST', { annotator: S.userName, comment: txt });
  if (r && r.ok) {
    S.fileComment = txt;
    updateCommentBtn();
    setToolStatus('commentToolStatus', txt ? 'Saved ✓' : 'Comment cleared ✓', 'ok');
  } else {
    setToolStatus('commentToolStatus', (r && r.error) || 'Save failed', 'err');
  }
}

// green-filled button when the open file already carries a comment from this annotator
function updateCommentBtn() {
  const btn = document.getElementById('commentBtn');
  if (btn) btn.classList.toggle('has-comment', !!S.fileComment);
}

// Prompts are saved per-annotator; judge_model stays global. The annotator is
// attached here so every caller persists under the right person.
async function persistSettings(obj) { await api('/api/settings', 'POST', { ...obj, annotator: S.userName || '' }); }

// "Restore default": reset the current stage's prompt to the built-in default and
// drop this annotator's saved config override.
async function restoreDefaultPrompt() {
  const md = modeDef(S.mode);
  S.judgeCfg[S.mode].prompt = md.deflt;
  await api('/api/settings/' + md.key + '?annotator=' + encodeURIComponent(S.userName || ''), 'DELETE');
  renderJudgeModal();
  setToolStatus('judgeToolStatus', 'Restored the default prompt for this annotator.', 'ok');
}

// Run the multi-judge pass for the current stage. Kicks off a background job and
// polls its progress so the loading screen shows each judge finishing in parallel,
// then reloads rules / relations / votes.
async function runJudge(modeOverride) {
  if (!S.currentFile || S.judgeRunning) return;
  // 'revise' is triggered by the footer button on the Extract tab; it reuses the Extract panel's
  // judges/threshold/prompt and runs in revise mode (the backend folds in your hand items).
  const cfgMode = S.mode;
  const mode = modeOverride || S.mode;
  const cfg = S.judgeCfg[cfgMode];
  const area = document.getElementById('judgePromptArea');
  if (area) cfg.prompt = area.value;
  const prompt = (cfg.prompt || '').trim();
  if (!prompt) { setToolStatus('judgeToolStatus', 'Enter a prompt', 'error'); return; }

  S.judgeRunning = true;
  S.judgeProgress = { mode, judge_total: cfg.judges.length,
                      judges: cfg.judges.map(j => ({ model: j.model, status: 'running' })) };
  renderJudgeModal();   // → per-judge progress bars
  // Persist this stage's whole config (judges + threshold + prompt) per annotator. Revise reuses
  // the Extract config, so it persists under the Extract key (cfgMode), not the run mode.
  await persistSettings({ [modeDef(cfgMode).key]: JSON.stringify({ threshold: cfg.threshold, judges: cfg.judges, prompt: cfg.prompt }) });

  const started = await api('/api/judge', 'POST', {
    file_id: S.currentFile.id, mode, prompt, threshold: cfg.threshold,
    judges: cfg.judges, annotator: S.userName || 'unknown',
    batch_id: S.batchId, source_batch_id: S.batchId,   // label/relation use batch_id; revise uses source_batch_id
  });
  if (started.error || !started.run_id) {
    S.judgeRunning = false; S.judgeProgress = null;
    renderJudgeModal(); setToolStatus('judgeToolStatus', started.error || 'Failed to start', 'error');
    return;
  }

  // Poll per-judge progress until the job finishes.
  let prog = null;
  for (let i = 0; i < 900; i++) {            // ~10 min ceiling at 700ms
    await sleep(700);
    prog = await api('/api/judge-progress/' + started.run_id);
    if (prog && prog.missing) break;         // job expired/lost
    if (prog && Array.isArray(prog.judges)) {
      S.judgeProgress.judges = prog.judges;
      renderJudgeProgress();
    }
    if (prog && prog.done) break;
  }

  S.judgeRunning = false; S.judgeProgress = null;

  // Reload latest data REGARDLESS of how the poll ended — a timed-out or lost-contact
  // job may still have committed, and a transient blip on the final poll must not be
  // mistaken for failure (the server sets `error` only together with `done`).
  const res = (prog && prog.result) || {};
  // Extract/Revise created a NEW shared batch → refresh the history + auto-select it so the
  // reload shows the new round.
  if ((mode === 'extract' || mode === 'revise') && S.currentFile) {
    const bs = await api(`/api/batches/${S.currentFile.id}`);
    if (Array.isArray(bs)) S.batches = bs;
    if (res.batch_id) { S.batchId = res.batch_id; localStorage.setItem(batchKey(S.currentFile.id), res.batch_id); }
    else if (S.batches.length) S.batchId = S.batches[0].batch_id;
    renderRunsPanel();
  }
  // A fresh run added new judge results → reload the explorer list next open, leave consensus view.
  S.judgeList = []; S.judgeSel = null;
  S.explore = { active: false, accepted: [], candidates: [], judgeTotal: 0, threshold: 1 };
  const aq = scopeQS();
  const [rules, relations, jdata] = await Promise.all([
    api(`/api/rules/${S.currentFile.id}${aq}`),
    api(`/api/relations/${S.currentFile.id}${aq}`),
    api(`/api/judge-data/${S.currentFile.id}${aq}`),
  ]);
  if (Array.isArray(rules)) { S.rules = rules; sortRules(); }
  if (Array.isArray(relations)) S.relations = relations;
  normalizeJudgeData(jdata);
  S.focusedRuleId = null; S.focusedRelId = S.relSource = S.relTarget = null;
  renderViewer();
  renderRightPanel();
  renderRunsModal();
  refreshFileBadge(S.currentFile.id);

  const cleanDone = prog && prog.done && !prog.error;
  if (cleanDone) {
    S.toolMode = false;
    document.getElementById('judgeBtn').classList.remove('active');
    renderJudgeModal();
    if (res.mode === 'label' && (res.labeled != null || res.preserved)) {
      const kept = res.preserved ? ` · kept ${res.preserved} you tagged` : '';
      flashSel(`Labeled ${res.labeled || 0} LLM rule${(res.labeled === 1) ? '' : 's'}${kept}`);
    }
    if (res.mode === 'revise') {
      const total = (res.accepted || 0) + (res.rescued || 0);
      flashSel(`Revised — ${total} item${total === 1 ? '' : 's'} (resolved ✓)${res.rescued ? ` · kept ${res.rescued} of yours` : ''}`);
    }
    if (res.errors && res.errors.length) console.warn('judge errors:', res.errors);
  } else {
    renderJudgeModal();   // keep the modal open and explain what happened
    const msg = (prog && prog.done && prog.error) ? prog.error
              : (prog && prog.missing) ? 'Lost contact with the run — reloaded the latest results; verify before re-running.'
              : 'Run is taking longer than expected — reloaded the latest results; verify before re-running.';
    setToolStatus('judgeToolStatus', msg, 'error');
  }
}

// ─── Keyboard ────────────────────────────────────────────────
document.addEventListener('keydown', e => {
  if (S.judgeRunning) return;   // locked while a judge run is in flight
  const tag = document.activeElement?.tagName?.toLowerCase();
  const inText = tag === 'textarea' || tag === 'input';
  // ⌘? toggles the file-comment panel (works from inside the textarea too,
  // so the same chord opens and closes it). On most layouts ? arrives as
  // Shift+/ — accept both key spellings.
  if ((e.metaKey || e.ctrlKey) && (e.key === '?' || (e.key === '/' && e.shiftKey))) {
    e.preventDefault(); toggleComment(); return;
  }
  if (e.key === 'Escape' && document.getElementById('exportMenu')) { closeExportMenu(); return; }
  if (e.key === 'Escape' && document.getElementById('voteInspector')) { document.getElementById('voteInspector').remove(); return; }
  if (e.key === 'Escape' && document.getElementById('exploreVotes')) { document.getElementById('exploreVotes').remove(); return; }
  if (e.key === 'Escape' && S.runsOpen) { toggleRuns(); return; }
  // Ctrl/⌘+Z reverts the last add / labeling action. In a text field, let the browser
  // do its own text undo. (Shift+Z is left alone — no redo.)
  if ((e.metaKey || e.ctrlKey) && (e.key === 'z' || e.key === 'Z') && !e.shiftKey) {
    if (inText) return;
    e.preventDefault(); undoLast(); return;
  }
  // Ctrl/⌘+C copies the selected unit's text (native letter-selection is disabled in
  // preview, so we copy the clause/block source ourselves). Fields keep native copy.
  if ((e.metaKey || e.ctrlKey) && (e.key === 'c' || e.key === 'C') && !e.shiftKey && !e.altKey) {
    if (inText) return;
    const sel = S.selection || S._selClause;
    if (sel && S.currentFile) {
      const text = S.currentFile.content.slice(sel.start, sel.end);
      if (text.trim()) {
        e.preventDefault();
        try { navigator.clipboard.writeText(text); } catch (_) {}
        setSelInfo('copied ✓'); setTimeout(() => { if (document.getElementById('selInfo')?.textContent === 'copied ✓') setSelInfo(null); }, 900);
      }
    }
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    if (inText) return;
    if (S.mode === 'relation') {
      if (S.relSource && S.relTarget) { e.preventDefault(); addRelation(); }   // commit the edge
    } else if (S.selection) {
      e.preventDefault(); addHandRule();                                       // ⌘↵ still works
    }
    return;
  }
  // ⌘ + a choosing key = add the selected text as a CLASSIFIED rule, in one step:
  //   Extract: ⌘S → Rule, ⌘A → Context.
  //   Label:   ⌘A → Prohibition, ⌘S → Prescription, ⌘D → Permission, ⌘F → Preference.
  // Only when text is selected; preventDefault so it never triggers select-all. (Plain
  // a/s/d/f still classify the FOCUSED rule.) Textareas keep normal shortcuts.
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && ['a', 's', 'd', 'f'].includes(e.key.toLowerCase())) {
    if (inText) return;
    const k = e.key.toLowerCase();
    let cls = null;
    if (S.mode === 'extract')      cls = (k === 'a') ? { kind: 'context' } : (k === 's') ? { kind: 'rule' } : null;
    else if (S.mode === 'label')   { const T = { a: 'PROHIBITION', s: 'PRESCRIPTION', d: 'PERMISSION', f: 'PREFERENCE' };
                                     if (T[k]) cls = { kind: 'rule', tag: T[k] }; }
    if (!cls) return;              // unmapped (e.g. ⌘D in Extract) → let the browser handle it
    e.preventDefault();
    if (S.selection) addHandRule(cls);
    return;
  }
  if (inText) {
    // Esc inside the judge/comment modal closes it; elsewhere it just blurs the field.
    if (e.key === 'Escape') {
      if (S.toolMode) toggleTool();
      else if (S.commentMode) toggleComment();
      else document.activeElement.blur();
    }
    return;
  }
  if (S.toolMode) {
    if (e.key === 'Escape') toggleTool();
    return;
  }
  if (S.commentMode) {
    if (e.key === 'Escape') toggleComment();
    return;
  }
  if (S.mode === 'relation') {
    // Don't let keys inside the relation-type <select> dropdown (Delete/Esc/etc.)
    // cancel or unfocus the edge — those are dropdown interactions, not shortcuts.
    if (tag === 'select') return;
    // Delete / Backspace cancels the in-progress relation (same as Esc).
    if ((e.key === 'Delete' || e.key === 'Backspace') && (S.relSource || S.relTarget)) {
      e.preventDefault(); clearRelBuild(); return;
    }
    if (e.key === 'Escape') {
      if (S.relSource || S.relTarget) clearRelBuild();
      else if (S.focusedRelId) { S.focusedRelId = null; renderViewer(); renderRightPanel(); }
    }
    return;   // j/k/d rule-nav don't apply while labeling relations
  }
  // Editing a rule's text (press E): Enter saves the re-selection (or aborts if none),
  // Esc cancels. Other keys are swallowed so the drag-to-select isn't disturbed.
  if (S.editingRuleId) {
    if (e.key === 'Enter')  { e.preventDefault(); commitRuleEdit(); }
    if (e.key === 'Escape') { e.preventDefault(); cancelRuleEdit(); }
    return;
  }
  // Plain a/s/d/f = ADD the current line/block (or text) selection in one keystroke —
  // no ⌘ needed — when a selection is active and no rule is focused.
  //   Extract: r → Rule, c → Context — add the clause, or SWITCH an already-labelled
  //   clause between rule/context.   Label: a/s/d/f → add the clause as a tagged rule.
  if (!S.focusedRuleId && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (S._selClause || S.selection)) {
    const k = e.key.toLowerCase();
    const sel = S._selClause || S.selection;
    if (S.mode === 'extract' && (k === 'r' || k === 'c')) {
      e.preventDefault();
      const want = k === 'r' ? 'rule' : 'context';
      const existing = ruleAtSel(sel);
      if (existing) { if (ruleKind(existing) !== want) switchRuleKind(existing, want); }   // re-label
      else if (S.selection) addHandRule({ kind: want });                                    // add
      return;
    }
    if (S.mode === 'label') {
      const T = { a: 'PROHIBITION', s: 'PRESCRIPTION', d: 'PERMISSION', f: 'PREFERENCE' };
      if (T[k] && S.selection) { e.preventDefault(); addHandRule({ kind: 'rule', tag: T[k] }); return; }
    }
  }
  // E starts "edit text" mode (Extract only) — the focused span greys out and the
  // next drag-select redefines/extends its text.
  if (S.mode === 'extract' && S.focusedRuleId && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === 'e') {
    e.preventDefault(); startRuleEdit(); return;
  }
  // Extract: c = Context, r = Rule — set the focused span's kind (mirrors the toggle).
  if (S.mode === 'extract' && S.focusedRuleId && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'r' || e.key === 'c')) {
    e.preventDefault(); setKind(e.key === 'c' ? 'context' : 'rule'); return;
  }
  // a/s/d/f SET the deontic tag (PROHIBITION/PRESCRIPTION/PERMISSION/PREFERENCE)
  // whenever a RULE is focused in LABEL mode. (Set, not toggle.) Delete = ⌫.
  const TAG_KEYS = { a: 0, s: 1, d: 2, f: 3 };
  if (S.mode === 'label' && S.focusedRuleId && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key in TAG_KEYS)) {
    const fr = S.rules.find(x => x.id === S.focusedRuleId);
    if (fr && ruleKind(fr) === 'rule') {
      e.preventDefault();
      setTag(TAGS[TAG_KEYS[e.key]], false);   // false = set/switch (don't toggle off)
      return;
    }
  }
  switch (e.key) {
    case 'j': case 'ArrowDown': e.preventDefault(); clauseNavActive() ? moveClauseSelection(+1) : moveFocus(+1); break;
    case 'k': case 'ArrowUp':   e.preventDefault(); clauseNavActive() ? moveClauseSelection(-1) : moveFocus(-1); break;
    case 'Delete': case 'Backspace':           // delete the focused rule, or the rule at the selected clause
      if (S.focusedRuleId) { e.preventDefault(); deleteFocusedRule(); }
      else if (S.viewMode === 'preview' && (S._selClause || S.selection)) { e.preventDefault(); deleteRuleAtClause(); }
      break;
    case 'Escape':
      if (S.focusedRuleId) exitInspector();   // collapse the expanded rule
      else clearSelection();
      break;
  }
});

// ─── Export ──────────────────────────────────────────────────
// ⬇ CSV opens a small scope chooser: export just the current file, or all
// labeled files (both scoped to the active annotator).
function exportCSV(ev) {
  ev?.stopPropagation();
  if (document.getElementById('exportMenu')) { closeExportMenu(); return; }  // toggle
  const btn = document.querySelector('.csv-btn');
  const r = btn.getBoundingClientRect();
  const fileName = S.currentFile
    ? (S.currentFile.repo_name?.split('/').pop()
       || (S.currentFile.source_url || S.currentFile.id).split('/').pop())
    : null;
  const fileRules = S.currentFile ? S.rules.length : 0;
  const menu = document.createElement('div');
  menu.id = 'exportMenu';
  menu.className = 'export-menu';
  menu.style.top = (r.bottom + 6) + 'px';
  menu.style.right = Math.max(8, window.innerWidth - r.right) + 'px';
  menu.innerHTML = `
    <div class="export-menu-head">Export CSV${S.userName ? ' — ' + esc(S.userName) : ''}</div>
    <button class="export-opt" ${S.currentFile ? '' : 'disabled'} onclick="doExport('file')">
      📄 Current file${S.currentFile ? ` <small title="${esc(fileName)}">${esc(fileName)} · ${fileRules}</small>` : ' <small>none open</small>'}
    </button>
    <button class="export-opt" onclick="doExport('all')">🗂️ All labeled files</button>`;
  document.body.appendChild(menu);
  document.addEventListener('mousedown', closeExportMenuOnOutside);
}

function closeExportMenu() {
  document.getElementById('exportMenu')?.remove();
  document.removeEventListener('mousedown', closeExportMenuOnOutside);
}

function closeExportMenuOnOutside(e) {
  const m = document.getElementById('exportMenu');
  if (!m) { document.removeEventListener('mousedown', closeExportMenuOnOutside); return; }
  if (m.contains(e.target) || e.target.closest?.('.csv-btn')) return;
  closeExportMenu();
}

function doExport(scope) {
  const params = new URLSearchParams();
  if (S.userName) params.set('annotator', S.userName);
  if (scope === 'file' && S.currentFile) params.set('file_id', S.currentFile.id);
  closeExportMenu();
  window.open('/export' + (params.toString() ? '?' + params.toString() : ''), '_blank');
}

// ─── Helpers ─────────────────────────────────────────────────
async function api(url, method = 'GET', body = null) {
  // Rule/relation mutations are PER-USER + scoped to the selected batch — auto-attach
  // batch_id + annotator so every caller (setTag, +Add, relations, comments…) is batch-aware.
  if (body && (method === 'POST' || method === 'PATCH') && /\/api\/(rules|relations)\b/.test(url)) {
    if (body.batch_id === undefined && S.batchId) body.batch_id = S.batchId;
    if (body.annotator === undefined && S.userName) body.annotator = S.userName;
  }
  try {
    const opts = { method, headers: {} };
    if (body) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const r = await fetch(url, opts); return r.json();
  } catch (e) { return { error: e.message }; }
}
function refreshFileBadge(id) {
  if (!id) return;
  const f = S.allFiles.find(f => f.id === id);
  if (f) {
    f.hand_count = S.rules.filter(r => r.source === 'hand').length;
    f.llm_count  = S.rules.filter(r => r.source !== 'hand').length;  // llm + revise
    f.revised    = S.rules.some(r => r.source === 'revise');         // green badge once revised
  }
  filterFiles(document.getElementById('fileSearch').value);
}
function esc(s) {
  if (s == null) return '';
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
                  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function escHtml(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function escAttr(s) { return s.replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;'); }
function fmtSize(n) { return n > 1024 ? `${(n / 1024).toFixed(1)}k` : `${n || '?'}b`; }

init();
