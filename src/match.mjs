// DNR のルールを URL に当てる、検証用の小さな実装（Safari の挙動の近似）。
// urlFilter / resourceTypes / domainType / initiatorDomains / excludedInitiatorDomains / priority を扱う。

const TWO_LEVEL = new Set(['co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp', 'ad.jp', 'ed.jp', 'gr.jp', 'lg.jp',
  'co.uk', 'org.uk', 'ac.uk', 'com.au', 'net.au', 'org.au', 'co.kr', 'or.kr', 'com.br', 'com.cn', 'com.tw',
  'com.hk', 'co.in', 'co.id', 'co.th', 'in.th', 'com.vn', 'com.tr', 'com.mx', 'com.ar', 'co.nz', 'com.sg', 'com.my']);
export function site(host) {
  const l = host.split('.');
  const n = TWO_LEVEL.has(l.slice(-2).join('.')) ? 3 : 2;
  return l.slice(-n).join('.');
}
const under = (host, d) => host === d || host.endsWith('.' + d);

const reCache = new Map();
export function filterRegex(f, caseSensitive) {
  const key = (caseSensitive ? '1' : '0') + f;
  let re = reCache.get(key);
  if (re) return re;
  let s = f, head = '', tail = '';
  if (s.startsWith('||')) { head = '^[a-z][a-z0-9+.-]*:\\/\\/(?:[^\\/?#]*\\.)?'; s = s.slice(2); }
  else if (s.startsWith('|')) { head = '^'; s = s.slice(1); }
  if (s.endsWith('|')) { tail = '$'; s = s.slice(0, -1); }
  const body = s.replace(/[.+?${}()[\]\\/]/g, '\\$&').replace(/\*/g, '.*').replace(/\^/g, '(?:[^a-zA-Z0-9_.%-]|$)');
  re = new RegExp(head + body + tail, caseSensitive ? '' : 'i');
  reCache.set(key, re);
  return re;
}

export function ruleMatches(rule, { url, type, initiator }) {
  const c = rule.condition;
  if (type === 'main_frame') { if (!c.resourceTypes || !c.resourceTypes.includes('main_frame')) return false; }
  else if (c.resourceTypes && !c.resourceTypes.includes(type)) return false;
  const host = new URL(url).hostname;
  if (c.domainType && initiator) {
    const third = site(host) !== site(initiator);
    if ((c.domainType === 'thirdParty') !== third) return false;
  }
  if (c.initiatorDomains && !(initiator && c.initiatorDomains.some(d => under(initiator, d)))) return false;
  if (c.excludedInitiatorDomains && initiator && c.excludedInitiatorDomains.some(d => under(initiator, d))) return false;
  return filterRegex(c.urlFilter, c.isUrlFilterCaseSensitive).test(url);
}

/** 当たったルールのうち最も優先度の高いもの（同じなら allow を優先）。なければ null */
export function decide(rules, req) {
  let best = null;
  for (const r of rules) {
    if (!ruleMatches(r, req)) continue;
    if (!best || r.priority > best.priority || r.priority === best.priority && r.action.type === 'allow' && best.action.type !== 'allow') best = r;
  }
  return best;
}
export const blocked = (rules, req) => decide(rules, req)?.action.type === 'block';
