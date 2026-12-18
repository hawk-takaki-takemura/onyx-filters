// 配る前の安全確認。ひとつでも外れたら build は失敗し、前日の定義がそのまま残る。
import { expand } from './network.mjs';
import { decide } from './match.mjs';
import { selectorsFor } from './cosmetic.mjs';

// 止まっていなければならない広告配信（日本の主要な配信を中心に）
export const MUST_BLOCK = [
  'securepubads.g.doubleclick.net', 'pagead2.googlesyndication.com', 'tpc.googlesyndication.com',
  'ad.doubleclick.net', 'adservice.google.com', 'www.googletagservices.com',
  'yads.c.yimg.jp', 'js.ad-stir.com', 'img.ak.impact-ad.jp', 'sh.adingo.jp', 'imp.i-mobile.co.jp',
  'js.gsspcln.jp', 'cdn.logly.co.jp', 's.nend.net', 'output.nend.net', 'microad.jp', 'send.microad.jp',
  'static.criteo.net', 'cas.criteo.com', 'ads.pubmatic.com', 'ib.adnxs.com', 'fam.adingo.jp',
  'cdn.taboola.com', 'widgets.outbrain.com', 'popin.cc', 'ad.ad-stir.com', 'x.bidswitch.net',
];
// 誤って丸ごと止めてはいけないサイト・配信網（自分のページの読み込みも、ほかのサイトからの読み込みも）
export const MUST_NOT_BLOCK = [
  'www.google.com', 'www.google.co.jp', 'www.gstatic.com', 'fonts.googleapis.com', 'ajax.googleapis.com',
  'www.youtube.com', 'i.ytimg.com', 'www.apple.com', 'www.icloud.com', 'www.yahoo.co.jp', 's.yimg.jp',
  'news.yahoo.co.jp', 'www.amazon.co.jp', 'm.media-amazon.com', 'www.rakuten.co.jp', 'r.r10s.jp',
  'x.com', 'pbs.twimg.com', 'abs.twimg.com', 'line.me', 'www.nhk.or.jp', 'www3.nhk.or.jp',
  'cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'unpkg.com', 'github.com', 'github.githubassets.com',
  'ja.wikipedia.org', 'upload.wikimedia.org', 'www.instagram.com', 'www.facebook.com',
  'www.livedoor.com', 'blog.livedoor.jp', 'www.asahi.com', 'www.nikkei.com', 'www.jalan.net',
  'www.eki-net.com', 'www.mercari.com', 'note.com', 'qiita.com', 'zenn.dev', 'www.paypay.ne.jp',
  'www.smbc.co.jp', 'www.mizuhobank.co.jp', 'www.jreast.co.jp', 'www.yodobashi.com',
];
// 汎用の非表示に入っていてはいけない、ページの骨格になる書き方
const FORBIDDEN_GENERIC = new Set(['*', 'html', 'body', 'div', 'main', 'article', 'section', 'header', 'footer', 'nav',
  'aside', 'iframe', 'img', 'a', 'span', 'p', 'ul', 'li', '#main', '#content', '#container', '#wrapper', '#page',
  '#app', '#root', '#__next', '.main', '.content', '.container', '.wrapper', '.page', '.article', '.header',
  '.footer', '.post', '.entry', '.entry-content', '.post-content', '.article-body']);

export function validate({ network, cosmetic, previous, bounds = {} }) {
  const errors = [], warnings = [];
  const min = { network: 15000, generic: 8000, domains: 8000, ...bounds };
  const rules = network.rules.map((c, i) => expand(c, i + 1));

  if (rules.length < min.network) errors.push(`ネットワークのルールが少なすぎる: ${rules.length} < ${min.network}`);
  if (cosmetic.generic.length < min.generic) errors.push(`汎用の非表示が少なすぎる: ${cosmetic.generic.length} < ${min.generic}`);
  if (cosmetic.stats.domains < min.domains) errors.push(`個別の非表示のドメインが少なすぎる: ${cosmetic.stats.domains} < ${min.domains}`);

  // 規則そのものの形
  const ids = new Set();
  for (const r of rules) {
    const c = r.condition;
    if (!c.urlFilter || /[^\x20-\x7e]/.test(c.urlFilter)) errors.push(`urlFilter が不正: ${JSON.stringify(c.urlFilter)}`);
    if (c.resourceTypes && (c.resourceTypes.includes('main_frame') || !c.resourceTypes.length)) errors.push(`resourceTypes が不正: ${c.urlFilter}`);
    if (r.action.type === 'block' && !c.initiatorDomains && /^\|\|[a-z0-9.-]+\^?$/.test(c.urlFilter)) {
      const host = c.urlFilter.slice(2).replace(/\^$/, '');
      if (!host.includes('.')) errors.push(`TLD をまるごと止めている: ${c.urlFilter}`);
    }
    if (ids.has(r.id)) errors.push('id の重複');
    ids.add(r.id);
  }
  if (errors.length > 20) errors.splice(20);

  // 止まるべきもの
  for (const h of MUST_BLOCK) {
    const req = { url: `https://${h}/`, type: 'script', initiator: 'example.org' };
    const reqImg = { url: `https://${h}/`, type: 'sub_frame', initiator: 'example.org' };
    const d1 = decide(rules, req), d2 = decide(rules, reqImg);
    if (d1?.action.type !== 'block' && d2?.action.type !== 'block') warnings.push(`止まっていない: ${h}`);
  }
  const missed = warnings.filter(w => w.startsWith('止まっていない')).length;
  if (missed > MUST_BLOCK.length * 0.2) errors.push(`主要な広告配信の ${missed} 件が止まっていない`);

  // 止まってはいけないもの
  const paths = [['/', 'sub_frame'], ['/assets/app.js', 'script'], ['/images/logo.png', 'image'], ['/api/v1/items', 'xmlhttprequest'], ['/static/style.css', 'stylesheet']];
  for (const h of MUST_NOT_BLOCK) {
    for (const [p, type] of paths) {
      for (const initiator of [h, 'example.org']) {
        const d = decide(rules, { url: `https://${h}${p}`, type, initiator });
        if (d?.action.type === 'block') errors.push(`止めてはいけないものを止める: ${h}${p} (${type}, from ${initiator}) ← ${d.condition.urlFilter}`);
      }
    }
  }

  // 非表示
  for (const s of cosmetic.generic) if (FORBIDDEN_GENERIC.has(s.trim().toLowerCase())) errors.push(`汎用の非表示にページの骨格がある: ${s}`);
  for (const h of ['www.yahoo.co.jp', 'www.google.com', 'www.apple.com', 'github.com']) {
    for (const s of selectorsFor(h, cosmetic)) if (FORBIDDEN_GENERIC.has(s.trim().toLowerCase())) errors.push(`${h} で骨格を隠す: ${s}`);
  }

  // 前日から急に減っていないか（取り込み元の不調を配らない）
  if (previous?.counts) {
    const cmp = [['network', rules.length], ['generic', cosmetic.generic.length], ['domains', cosmetic.stats.domains]];
    for (const [k, v] of cmp) {
      const old = previous.counts[k];
      if (old && v < old * 0.6) errors.push(`${k} が前回 ${old} から ${v} に減った（4 割を超える減少）`);
    }
  }
  return { ok: !errors.length, errors, warnings };
}
