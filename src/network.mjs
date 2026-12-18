// ネットワークのルールを集め、重複と例外を畳み、Safari の動的ルールの予算に収める。
import { TYPES, parseLine } from './parse.mjs';

export const ALL_TYPES_MASK = (1 << TYPES.length) - 1;          // main_frame も含むすべて
export const MAIN_FRAME = 1 << TYPES.indexOf('main_frame');
const SUB_TYPES_MASK = ALL_TYPES_MASK & ~MAIN_FRAME;              // main_frame 以外すべて（~種類 の基準）
// 出力の flags
export const F_ALLOW = 1, F_IMPORTANT = 2, F_MATCH_CASE = 4, F_THIRD = 8, F_FIRST = 16;

export function typesMask(r) {
  if (!r.types && !r.notTypes) return 0;                       // 0 = 指定なし（main_frame 以外すべて）
  let m = r.types ? r.types.reduce((a, t) => a | (1 << TYPES.indexOf(t)), 0) : SUB_TYPES_MASK;
  for (const t of r.notTypes || []) m &= ~(1 << TYPES.indexOf(t));
  return m;
}

export function ruleKey(r) {
  return [r.allow ? 1 : 0, r.pattern, typesMask(r), r.party, [...r.include].sort().join('|'),
    [...r.exclude].sort().join('|'), r.important ? 1 : 0, r.matchCase ? 1 : 0].join('\t');
}

/** "||host^" だけのルールなら host を返す */
export function hostOnly(r) {
  const m = r.pattern.match(/^\|\|([a-z0-9.-]+)\^?$/);
  return m ? m[1] : null;
}
/** "||host" で始まるルールなら host を返す（パスつきも含む） */
export function anchoredHost(r) {
  const m = r.pattern.match(/^\|\|([a-z0-9.-]+)(?=[\^/:?]|$)/);
  return m ? m[1] : null;
}
// 条件のないルール。種類は指定なしか、すべて（危険なサイトの分類で強制したもの）
const FULL_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const isPlain = r => !r.include.length && !r.exclude.length && !r.party && !r.matchCase && (!typesMask(r) || typesMask(r) === ALL_TYPES_MASK);

/** compact な 1 件の比較用の鍵（ドメインの並び順は問わない） */
export function compactKey(c) {
  const [f, urlFilter, mask, inc, exc] = c;
  const sorted = d => Array.isArray(d) ? [...d].sort() : 0;
  return JSON.stringify([f, urlFilter, mask, sorted(inc), sorted(exc)]);
}

/** Umbrella の top-1m.csv（"rank,host"）から、ドメインとその親ドメインの最良順位を引く表を作る */
export function rankTable(csv) {
  const best = new Map();
  if (!csv) return best;
  for (const line of csv.split('\n')) {
    const c = line.indexOf(',');
    if (c < 0) continue;
    const rank = +line.slice(0, c);
    let host = line.slice(c + 1).trim().toLowerCase();
    while (host) {
      const cur = best.get(host);
      if (cur === undefined || rank < cur) best.set(host, rank);
      const dot = host.indexOf('.');
      if (dot < 0) break;
      host = host.slice(dot + 1);
      if (!host.includes('.')) break;                            // TLD だけには付けない
    }
  }
  return best;
}

/**
 * sources: [{id, tier, parsed: {network, badfilters}}]（tier 昇順）
 * mainFrame: $document（main_frame）のルールを残すか。基本の定義では捨てる（アプリ 3.1.0 は main_frame を知らない）
 * forceAll: ブロックのルールをすべての種類（main_frame を含む）に広げる。危険なサイトの分類で使う（mainFrame も兼ねる）
 * skip: compactKey の集合。ここにあるルール（基本の定義にもう入っているもの）は入れない
 * 返り値: { rules: [[flags, urlFilter, types, inc?, exc?], ...]（優先度の高い順）, stats }
 */
export function buildNetwork(sources, { budget = 28000, ranks = new Map(), mainFrame = false, forceAll = false, skip = null } = {}) {
  const stats = { input: 0, duplicates: 0, badfiltered: 0, document: 0, foldedByException: 0, redundantSubdomain: 0, inBase: 0, cut: 0, kept: 0, bySource: {} };
  const prep = r => forceAll && !r.allow ? { ...r, types: [...TYPES], notTypes: null } : r;
  // 1) badfilter
  const bad = new Set();
  for (const s of sources) for (const t of s.parsed.badfilters) {
    const r = parseLine(t);
    if (r.kind === 'network') bad.add(ruleKey(prep(r)));
  }
  // 2) 重複を落とす（tier の小さい方を残す）
  const byKey = new Map();
  for (const s of sources) for (const raw of s.parsed.network) {
    stats.input++;
    const r = prep(raw);
    // ページそのもの（main_frame）を止めるのは、分類で、ホストに結びついたルールだけ（"||name." のような TLD を問わない書き方は除く）
    if (typesMask(r) & MAIN_FRAME && (!(mainFrame || forceAll) || !FULL_HOST.test(anchoredHost(r) || ''))) { stats.document++; continue; }
    const k = ruleKey(r);
    if (bad.has(k)) { stats.badfiltered++; continue; }
    if (byKey.has(k)) { stats.duplicates++; continue; }
    byKey.set(k, { ...r, source: s.id, tier: s.tier });
  }
  let rules = [...byKey.values()];

  // 3) 例外を畳む: 条件なしの @@ と同じパターンのブロックは、そもそも入れない。
  //    ドメインだけで限定された @@ は、同じパターンのブロックの除外ドメインに移す。
  const blocksByPattern = new Map();
  for (const r of rules) if (!r.allow) {
    if (!blocksByPattern.has(r.pattern)) blocksByPattern.set(r.pattern, []);
    blocksByPattern.get(r.pattern).push(r);
  }
  const drop = new Set();
  for (const a of rules) {
    if (!a.allow || a.important) continue;
    const blocks = blocksByPattern.get(a.pattern);
    if (!blocks) continue;
    const onlyDomains = !a.exclude.length && !a.party && !typesMask(a) && !a.matchCase;
    if (!onlyDomains) continue;
    for (const b of blocks) {
      if (b.important || drop.has(b)) continue;
      if (!a.include.length) { drop.add(b); stats.foldedByException++; continue; }
      if (!b.include.length) {                                   // ブロックは全サイト、例外は一部のサイト
        b.exclude = [...new Set([...b.exclude, ...a.include])];
        stats.foldedByException++;
      }
    }
    // 例外ルール自体は残す（別のパスのブロックにも効くことがあるため）
  }
  rules = rules.filter(r => !drop.has(r));

  // 4) 親ドメインを丸ごと止めるルールがあれば、子ドメインの同じ形のルールは要らない（種類も同じときだけ）
  const plainHosts = new Set(rules.filter(r => !r.allow && !r.important && isPlain(r) && hostOnly(r)).map(r => hostOnly(r) + '\t' + typesMask(r)));
  rules = rules.filter(r => {
    if (r.allow || r.important || !isPlain(r)) return true;
    const h = hostOnly(r);
    if (!h) return true;
    for (let p = h.indexOf('.'); p >= 0; p = h.indexOf('.', p + 1)) {
      if (plainHosts.has(h.slice(p + 1) + '\t' + typesMask(r))) { stats.redundantSubdomain++; return false; }
    }
    return true;
  });

  // 4') 分類: 基本の定義にまったく同じルールがあれば入れない（Safari の 30,000 件の枠を無駄にしない）
  if (skip) rules = rules.filter(r => {
    if (!skip.has(compactKey(compact(r)))) return true;
    stats.inBase++;
    return false;
  });

  // 5) 並べる: 日本向け・独自（tier 0-2）→ 例外 → important → どのサイトにも効くパス → ホストに結びついたもの（人気順）
  //    人気の表は米国寄りなので .jp は順位を半分に、広告を追跡より少し先に置く（EasyPrivacy は 1.5 倍）。
  const score = r => {
    if (r.tier <= 2) return [0, r.tier, 0];
    if (r.allow) return [1, r.tier, 0];
    if (r.important) return [2, r.tier, 0];
    const h = anchoredHost(r);
    if (!h || r.include.length) return [3, r.tier, 0];         // どのサイトにも効くパス・サイト限定（数が少なく、効きが大きい）
    let rank = ranks.get(h) ?? ranks.get(h.split('.').slice(-2).join('.'));
    if (rank === undefined) return [5, h.endsWith('.jp') ? 0 : 1, r.tier];
    if (h.endsWith('.jp')) rank /= 2;
    if (r.tier >= 4) rank *= 1.5;
    if (!hostOnly(r)) rank *= 1.2;                              // ホストの中の一部のパスだけ
    return [4, 0, rank];
  };
  const decorated = rules.map((r, i) => ({ r, s: score(r), i }));
  decorated.sort((x, y) => x.s[0] - y.s[0] || x.s[1] - y.s[1] || x.s[2] - y.s[2] || x.i - y.i);
  rules = decorated.map(d => d.r);
  if (rules.length > budget) { stats.cut = rules.length - budget; rules = rules.slice(0, budget); }
  stats.kept = rules.length;
  for (const r of rules) stats.bySource[r.source] = (stats.bySource[r.source] || 0) + 1;
  stats.allow = rules.filter(r => r.allow).length;
  stats.hostOnly = rules.filter(r => !r.allow && hostOnly(r)).length;
  return { rules: rules.map(compact), stats };
}

export function compact(r) {
  let f = 0;
  if (r.allow) f |= F_ALLOW;
  if (r.important) f |= F_IMPORTANT;
  if (r.matchCase) f |= F_MATCH_CASE;
  if (r.party === 3) f |= F_THIRD;
  if (r.party === 1) f |= F_FIRST;
  const out = [f, r.pattern, typesMask(r)];
  if (r.include.length || r.exclude.length) out.push(r.include.length ? r.include : 0);
  if (r.exclude.length) out.push(r.exclude);
  return out;
}

/** compact な 1 件を DNR のルールに戻す（アプリと同じ展開。テストと検証に使う） */
export function expand(c, id) {
  const [f, urlFilter, mask, inc, exc] = c;
  const allow = !!(f & F_ALLOW), imp = !!(f & F_IMPORTANT);
  const condition = { urlFilter };
  if (mask) condition.resourceTypes = TYPES.filter((_, i) => mask & (1 << i));
  if (f & F_THIRD) condition.domainType = 'thirdParty';
  if (f & F_FIRST) condition.domainType = 'firstParty';
  if (inc) condition.initiatorDomains = inc;
  if (exc) condition.excludedInitiatorDomains = exc;
  if (f & F_MATCH_CASE) condition.isUrlFilterCaseSensitive = true;
  return { id, priority: allow ? (imp ? 4 : 2) : (imp ? 3 : 1), action: { type: allow ? 'allow' : 'block' }, condition };
}
