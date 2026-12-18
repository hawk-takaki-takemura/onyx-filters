// 要素の非表示ルールを、どのサイトでも使う「汎用」と、ドメインごとの「個別」に分ける。
// 個別はドメインのハッシュで 256 個の束に分け、アプリはページのドメインに当たる束だけを読む。

/** FNV-1a 32bit。アプリの content.js と同じ計算 */
export function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
export const bucketOf = d => (fnv1a(d) & 255).toString(16).padStart(2, '0');

// 汎用に置くと全ページで重くなる書き方は、個別のときだけ使う
const HEAVY_GENERIC = /:has\(/;

/**
 * sources: [{id, tier, parsed: {cosmetic, docexceptions}}]
 * 返り値: { generic: [sel], buckets: {"00": {domain: {h?, x?, g?, c?}}}, entity: {...}, stats }
 */
export function buildCosmetic(sources) {
  const stats = { input: 0, generic: 0, genericHeavySkipped: 0, specific: 0, exceptions: 0, globalExceptions: 0, domains: 0 };
  const generic = new Set();
  const globalExcept = new Set();
  const per = new Map();                                       // domain -> {h:Set, x:Set, g, c}
  const at = d => { if (!per.has(d)) per.set(d, { h: new Set(), x: new Set(), g: 0, c: 0 }); return per.get(d); };

  for (const s of sources) {
    for (const r of s.parsed.cosmetic) {
      stats.input++;
      if (r.exception) {
        if (!r.include.length) { globalExcept.add(r.selector); stats.globalExceptions++; }
        for (const d of r.include) at(d).x.add(r.selector);
        stats.exceptions++;
        continue;
      }
      if (!r.include.length) {
        if (HEAVY_GENERIC.test(r.selector)) { stats.genericHeavySkipped++; continue; }
        generic.add(r.selector);
        for (const d of r.exclude) at(d).x.add(r.selector);
        continue;
      }
      for (const d of r.include) at(d).h.add(r.selector);
      for (const d of r.exclude) at(d).x.add(r.selector);
    }
    for (const e of s.parsed.docexceptions) {
      if (e.what === 'generichide') at(e.domain).g = 1;
      else at(e.domain).c = 1;                                 // elemhide / document: 非表示を何もしない
    }
  }
  for (const sel of globalExcept) generic.delete(sel);

  const buckets = {};
  for (let i = 0; i < 256; i++) buckets[i.toString(16).padStart(2, '0')] = {};
  const entity = {};
  for (const [d, v] of [...per.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1)) {
    for (const sel of globalExcept) v.h.delete(sel);
    for (const sel of v.x) v.h.delete(sel);                    // 同じドメインで隠すと例外が両方あれば例外が勝つ
    const o = {};
    if (v.h.size) o.h = [...v.h].sort();
    if (v.x.size) o.x = [...v.x].sort();
    if (v.g) o.g = 1;
    if (v.c) o.c = 1;
    if (!Object.keys(o).length) continue;
    stats.specific += o.h ? o.h.length : 0;
    stats.domains++;
    if (d.endsWith('.*')) entity[d] = o;
    else buckets[bucketOf(d)][d] = o;
  }
  const genericList = [...generic].sort();
  stats.generic = genericList.length;
  stats.entityDomains = Object.keys(entity).length;
  return { generic: genericList, buckets, entity, stats };
}

/**
 * 分類の非表示から、基本の定義がもう配っているものを除く（分類は基本の定義と一緒に読まれる）。
 * 除くのは、同じ汎用セレクタと、同じドメインの同じ隠すセレクタ (h) だけ。例外 (x) と印 (c) はそのまま残す。
 * 汎用を使わない印 (g) は、分類に汎用がなければ意味がないので除く。
 */
export function withoutBase(cos, base) {
  const baseGeneric = new Set(base.generic);
  const generic = cos.generic.filter(s => !baseGeneric.has(s));
  const stats = { ...cos.stats, inBase: cos.generic.length - generic.length, specific: 0, domains: 0 };
  const strip = (o, b) => {
    const r = { ...o };
    if (o.h && b?.h) {
      const bh = new Set(b.h);
      const h = o.h.filter(s => !bh.has(s));
      stats.inBase += o.h.length - h.length;
      if (h.length) r.h = h; else delete r.h;
    }
    if (!generic.length) delete r.g;
    if (!Object.keys(r).length) return null;
    stats.specific += r.h ? r.h.length : 0;
    stats.domains++;
    return r;
  };
  const buckets = {}, entity = {};
  for (const [k, m] of Object.entries(cos.buckets)) {
    buckets[k] = {};
    for (const [d, o] of Object.entries(m)) { const r = strip(o, base.buckets[k]?.[d]); if (r) buckets[k][d] = r; }
  }
  for (const [d, o] of Object.entries(cos.entity)) { const r = strip(o, base.entity[d]); if (r) entity[d] = r; }
  stats.generic = generic.length;
  stats.entityDomains = Object.keys(entity).length;
  return { generic, buckets, entity, stats };
}

/** アプリと同じ手順で、あるホストに効くセレクタを求める（テストと検証用） */
export function selectorsFor(host, cos) {
  const cands = [];
  const labels = host.split('.');
  for (let i = 0; i < labels.length - 1; i++) cands.push(labels.slice(i).join('.'));
  const ent = [];
  for (const c of cands) {
    const l = c.split('.');
    for (let k = 1; k <= 2 && l.length - k >= 1; k++) ent.push(l.slice(0, l.length - k).join('.') + '.*');
  }
  const hide = new Set(), except = new Set();
  let noGeneric = false, none = false;
  for (const c of cands) {
    const o = cos.buckets[bucketOf(c)][c];
    if (o) apply(o);
  }
  for (const e of ent) if (cos.entity[e]) apply(cos.entity[e]);
  function apply(o) {
    for (const s of o.h || []) hide.add(s);
    for (const s of o.x || []) except.add(s);
    if (o.g) noGeneric = true;
    if (o.c) none = true;
  }
  if (none) return [];
  const out = new Set();
  if (!noGeneric) for (const s of cos.generic) if (!except.has(s)) out.add(s);
  for (const s of hide) if (!except.has(s)) out.add(s);
  return [...out];
}
