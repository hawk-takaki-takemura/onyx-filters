// Adblock Plus / uBlock Origin / AdGuard の書式のうち、Safari の
// declarativeNetRequest と CSS の非表示で表せるものだけを読む。
// 表せない行（スクリプトレット・拡張 CSS・リダイレクトなど）は理由つきで捨てる。
import { domainToASCII } from 'node:url';

// DNR の resourceTypes。ビットの位置はアプリと同じ並びなので、足すときは末尾に。
// main_frame（ページそのもの）は $document のルールと、危険なサイトの分類で強制したときだけ立つ。
// ~種類 や指定なしには含めない（基本の定義ではページそのものを止めない）。
export const TYPES = ['sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'media', 'websocket', 'other', 'main_frame'];
const TYPE_ALIAS = {
  script: 'script', image: 'image', stylesheet: 'stylesheet', css: 'stylesheet', object: 'object',
  'object-subrequest': 'object', xmlhttprequest: 'xmlhttprequest', xhr: 'xmlhttprequest',
  subdocument: 'sub_frame', frame: 'sub_frame', ping: 'ping', beacon: 'ping', media: 'media',
  font: 'font', websocket: 'websocket', other: 'other', webrtc: null,
};
// 意味を持たない、または DNR では何もしないので無視してよいオプション
const IGNORE = new Set(['match-case-insensitive', 'xml', 'dtd', 'background', 'collapse', 'donottrack', 'genericblock']);
// これがあれば行ごと捨てる（Safari の DNR で表せない・表すと危ない）
const UNSUPPORTED = new Set(['redirect', 'redirect-rule', 'removeparam', 'queryprune', 'csp', 'replace', 'header',
  'permissions', 'popup', 'popunder', 'cookie', 'stealth', 'urltransform', 'jsonprune', 'hls', 'network', 'app',
  'extension', 'rewrite', 'empty', 'mp4', 'denyallow', 'method', 'to', 'removeheader', 'referrerpolicy', 'content',
  'urlblock', 'jsinject', 'inline-script', 'inline-font', 'ipaddress', 'xmlprune', 'urlskip', 'reason', 'specifichide',
  'shide', 'all-documents', 'strict-third-party', 'strict3p', 'strict-first-party', 'strict1p', 'header-regex']);
// 拡張 CSS（ブラウザの CSS では使えない疑似クラス）
const EXT_PSEUDO = /:(?:-abp-[\w-]+|has-text|contains|matches-css(?:-before|-after)?|xpath|upward|nth-ancestor|remove|style|min-text-length|watch-attr|matches-attr|matches-path|matches-prop|matches-property|matches-media|others|if|if-not|properties|spath|remove-attr|remove-class)\(/;

/** ドメインを ASCII（punycode）の小文字に。使えなければ null */
export function normDomain(d) {
  d = d.trim().toLowerCase().replace(/\.$/, '');
  if (!d) return null;
  const entity = d.endsWith('.*');
  const base = entity ? d.slice(0, -2) : d;
  if (base.includes('/') || base.includes('*')) return null;   // 正規表現のドメインやワイルドカードは扱わない
  const ascii = /^[a-z0-9.-]+$/.test(base) ? base : domainToASCII(base);
  if (!ascii || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(ascii)) return null;
  return entity ? ascii + '.*' : ascii;
}

/** "a.com|~b.com" や "a.com,~b.com" を {include, exclude} に。読めないドメインがあれば null */
export function parseDomains(s, sep) {
  const include = [], exclude = [];
  for (const raw of s.split(sep)) {
    if (!raw.trim()) continue;
    const neg = raw.trim().startsWith('~');
    const d = normDomain(neg ? raw.trim().slice(1) : raw);
    if (!d) return null;
    (neg ? exclude : include).push(d);
  }
  return { include, exclude };
}

/** CSS セレクタとして安全か（ページの CSS を書き換えられる文字・拡張 CSS を拒む） */
export function safeSelector(sel) {
  if (!sel || sel.length > 2000) return false;
  if (/[{}]|\/\*|\*\/|^\s*@|\\$/.test(sel)) return false;
  if (EXT_PSEUDO.test(sel)) return false;
  // 括弧・引用符の対応
  let depthP = 0, depthB = 0, q = null;
  for (let i = 0; i < sel.length; i++) {
    const c = sel[i];
    if (c === '\\') { i++; continue; }
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '(') depthP++;
    else if (c === ')') { if (--depthP < 0) return false; }
    else if (c === '[') depthB++;
    else if (c === ']') { if (--depthB < 0) return false; }
  }
  if (q || depthP || depthB) return false;
  return !/^\s*[>+~,]/.test(sel) && !/[>+~,]\s*$/.test(sel);
}

/** DNR の urlFilter として使えるか（ASCII、アンカーの位置、空でない） */
export function cleanPattern(p) {
  if (/[^\x20-\x7e]/.test(p) || /\s/.test(p)) return null;
  // 先頭・末尾の * は意味を持たない
  while (p.startsWith('*') && !p.startsWith('*|')) p = p.slice(1);
  while (p.endsWith('*') && !p.endsWith('|*')) p = p.slice(0, -1);
  if (p.startsWith('||*')) return null;
  const body = p.replace(/^\|\|/, '').replace(/^\|/, '').replace(/\|$/, '');
  if (body.includes('|')) return null;
  return p;
}

/**
 * 1 行を読む。返り値:
 *   { kind: 'network', allow, pattern, types|null, notTypes|null, party: 0|1|3, include, exclude, important, matchCase }
 *   { kind: 'cosmetic', exception, include, exclude, selector }
 *   { kind: 'docexception', domain, what: 'generichide'|'elemhide'|'document' }
 *   { kind: 'badfilter', text }
 *   { kind: 'skip', reason }
 */
export function parseLine(line) {
  const l = line.trim();
  if (!l || l.startsWith('!') || l.startsWith('[') && /^\[(adblock|ublock|adguard)/i.test(l)) return { kind: 'skip', reason: 'comment' };
  if (l.startsWith('[$')) return { kind: 'skip', reason: 'adguard-modifier' };

  // ── 要素の非表示 ──
  // 区切りの前はドメインの並びだけ（"/" "|" "^" を含むならネットワークのルール）
  const cm = l.match(/^([^#\s|/^$@]*?)(#@?[?$%]?\??#|\$@?\$)(.*)$/);
  if (cm) {
    const [, doms, sep, rest] = cm;
    if (sep !== '##' && sep !== '#@#') return { kind: 'skip', reason: 'cosmetic:' + sep };
    const selector = rest.trim();
    if (selector.startsWith('+js') || selector.startsWith('^')) return { kind: 'skip', reason: 'cosmetic:scriptlet' };
    if (!safeSelector(selector)) return { kind: 'skip', reason: 'cosmetic:selector' };
    const d = doms ? parseDomains(doms, ',') : { include: [], exclude: [] };
    if (!d) return { kind: 'skip', reason: 'cosmetic:domain' };
    return { kind: 'cosmetic', exception: sep === '#@#', include: d.include, exclude: d.exclude, selector };
  }

  // ── ネットワーク ──
  let s = l, allow = false;
  if (s.startsWith('@@')) { allow = true; s = s.slice(2); }
  if (/^\/.*\/(\$|$)/.test(s) && !s.startsWith('//')) return { kind: 'skip', reason: 'network:regex' };
  let pattern = s, optStr = '';
  const di = s.lastIndexOf('$');
  if (di >= 0 && /^[~\w-]+(=[^,]*)?(,[~\w-]+(=[^,]*)?)*$/.test(s.slice(di + 1))) {
    pattern = s.slice(0, di); optStr = s.slice(di + 1);
  }
  const r = { kind: 'network', allow, pattern: null, types: null, notTypes: null, party: 0, include: [], exclude: [], important: false, matchCase: false };
  for (const raw of optStr ? optStr.split(',') : []) {
    const neg = raw.startsWith('~');
    const [nameRaw, ...vals] = (neg ? raw.slice(1) : raw).split('=');
    const name = nameRaw.toLowerCase(), val = vals.join('=');
    if (name === 'badfilter') return { kind: 'badfilter', text: l.replace(/[$,]badfilter\b/, '').replace(/\$$/, '').replace(/,,/, ',') };
    if (['generichide', 'ghide', 'elemhide', 'ehide', 'document', 'doc'].includes(name) && allow && !neg) {
      const m = pattern.match(/^\|\|([a-z0-9.-]+)\^?$/i);
      const what = name.startsWith('g') ? 'generichide' : name.startsWith('e') ? 'elemhide' : 'document';
      if (m && normDomain(m[1])) return { kind: 'docexception', domain: normDomain(m[1]), what };
      return { kind: 'skip', reason: 'network:' + name };
    }
    // ブロックの $document はページそのもの（main_frame）を止める。基本の定義では build が捨てる
    if (name === 'document' || name === 'doc') {
      if (neg) return { kind: 'skip', reason: 'network:document' };
      (r.types ||= []).push('main_frame');
      continue;
    }
    if (UNSUPPORTED.has(name)) return { kind: 'skip', reason: 'network:' + name };
    if (IGNORE.has(name)) continue;
    if (name === 'third-party' || name === '3p') { r.party = neg ? 1 : 3; continue; }
    if (name === 'first-party' || name === '1p') { r.party = neg ? 3 : 1; continue; }
    if (name === 'important') { r.important = true; continue; }
    if (name === 'match-case') { r.matchCase = true; continue; }
    if (name === 'all') continue;
    if (name === 'domain' || name === 'from') {
      const d = parseDomains(val, '|');
      if (!d || d.include.some(x => x.endsWith('.*')) || d.exclude.some(x => x.endsWith('.*'))) return { kind: 'skip', reason: 'network:domain' };
      r.include = d.include; r.exclude = d.exclude; continue;
    }
    if (name in TYPE_ALIAS) {
      const t = TYPE_ALIAS[name];
      if (!t) return { kind: 'skip', reason: 'network:' + name };
      (neg ? (r.notTypes ||= []) : (r.types ||= [])).push(t);
      continue;
    }
    return { kind: 'skip', reason: 'network:option:' + name };
  }
  const p = cleanPattern(pattern);
  if (p === null) return { kind: 'skip', reason: 'network:pattern' };
  // パターンが空（サイトの全リクエスト）は Safari で表せるか確かめられないので捨てる（数件しかない）
  if (!p) return { kind: 'skip', reason: 'network:too-broad' };
  // 短すぎる部分一致（"/ad" など）は誤爆が多い
  if (p && !p.startsWith('|') && p.replace(/[*^|]/g, '').length < 4 && !r.include.length) return { kind: 'skip', reason: 'network:too-short' };
  r.pattern = p;
  return r;
}

/** リストの全行を読む。stats に捨てた理由を数える */
export function parseList(text, stats = {}) {
  const out = { network: [], cosmetic: [], docexceptions: [], badfilters: [] };
  for (const line of text.split(/\r?\n/)) {
    const r = parseLine(line);
    if (r.kind === 'skip') { if (r.reason !== 'comment') stats[r.reason] = (stats[r.reason] || 0) + 1; continue; }
    if (r.kind === 'network') out.network.push(r);
    else if (r.kind === 'cosmetic') out.cosmetic.push(r);
    else if (r.kind === 'docexception') out.docexceptions.push(r);
    else if (r.kind === 'badfilter') out.badfilters.push(r.text);
  }
  return out;
}
