import test from 'node:test';
import assert from 'node:assert/strict';
import { parseList } from '../src/parse.mjs';
import { buildNetwork, expand, rankTable } from '../src/network.mjs';
import { buildCosmetic, fnv1a, bucketOf, selectorsFor } from '../src/cosmetic.mjs';
import { blocked, filterRegex } from '../src/match.mjs';
import { validate } from '../src/validate.mjs';
import { looksLikeList } from '../src/build.mjs';

const src = (id, tier, text) => ({ id, tier, parsed: parseList(text) });
const rulesOf = net => net.rules.map((c, i) => expand(c, i + 1));

test('重複は tier の小さい方を残す', () => {
  const net = buildNetwork([src('jp', 1, '||ads.example.jp^'), src('el', 3, '||ads.example.jp^\n||other.com^')]);
  assert.equal(net.stats.duplicates, 1);
  assert.equal(net.stats.bySource.jp, 1);
  assert.equal(net.stats.bySource.el, 1);
});

test('条件なしの例外は同じパターンのブロックを消す。ドメインつきの例外は除外ドメインに移す', () => {
  const net = buildNetwork([src('el', 3, '||a.com/ad.js\n@@||a.com/ad.js\n||b.com/ad.js\n@@||b.com/ad.js$domain=ok.jp')]);
  const rules = rulesOf(net);
  const aBlock = rules.find(r => r.condition.urlFilter === '||a.com/ad.js' && r.action.type === 'block');
  assert.equal(aBlock, undefined);
  const bBlock = rules.find(r => r.condition.urlFilter === '||b.com/ad.js' && r.action.type === 'block');
  assert.deepEqual(bBlock.condition.excludedInitiatorDomains, ['ok.jp']);
  assert.ok(!blocked(rules, { url: 'https://b.com/ad.js', type: 'script', initiator: 'www.ok.jp' }));
  assert.ok(blocked(rules, { url: 'https://b.com/ad.js', type: 'script', initiator: 'news.jp' }));
});

test('親ドメインが止まっていれば子ドメインのルールは要らない', () => {
  const net = buildNetwork([src('el', 3, '||example.com^\n||ads.example.com^\n||ads.example.com^$third-party')]);
  assert.equal(net.stats.redundantSubdomain, 1);
  assert.equal(net.rules.length, 2);
});

test('予算: 日本向けと例外を先に、ホストは人気順に残す', () => {
  const ranks = rankTable('1,popular.com\n2,cdn.second.com\n500,rare.com\n');
  const net = buildNetwork([
    src('jp', 1, '||jp-ad.jp^'),
    src('el', 3, '||rare.com^\n||nobody.com^\n||popular.com^\n@@||ok.com^\n/generic-ad.js\n||second.com^'),
  ], { budget: 5, ranks });
  const f = rulesOf(net).map(r => r.condition.urlFilter);
  assert.deepEqual(f, ['||jp-ad.jp^', '||ok.com^', '/generic-ad.js', '||popular.com^', '||second.com^']);
  assert.equal(net.stats.cut, 2);
});

test('expand は DNR の形に戻す', () => {
  const net = buildNetwork([src('el', 3, '||x.com^$script,third-party,domain=a.jp|~b.a.jp,important\n@@||y.com^$image,match-case')]);
  const rules = rulesOf(net);
  const a = rules.find(r => r.action.type === 'block'), b = rules.find(r => r.action.type === 'allow');
  assert.deepEqual(a, { id: a.id, priority: 3, action: { type: 'block' }, condition: { urlFilter: '||x.com^', resourceTypes: ['script'], domainType: 'thirdParty', initiatorDomains: ['a.jp'], excludedInitiatorDomains: ['b.a.jp'] } });
  assert.deepEqual(b, { id: b.id, priority: 2, action: { type: 'allow' }, condition: { urlFilter: '||y.com^', resourceTypes: ['image'], isUrlFilterCaseSensitive: true } });
});

test('urlFilter の当て方', () => {
  const re = filterRegex('||ads.example.com^');
  assert.ok(re.test('https://ads.example.com/x'));
  assert.ok(re.test('https://a.ads.example.com/'));
  assert.ok(!re.test('https://ads.example.com.evil.net/'));
  assert.ok(!re.test('https://badads.example.com/'));
  assert.ok(filterRegex('/ad/*.js').test('https://x.jp/ad/a/b.js'));
  assert.ok(filterRegex('|https://x.jp/a|').test('https://x.jp/a'));
  assert.ok(!filterRegex('|https://x.jp/a|').test('https://x.jp/ab'));
});

test('FNV-1a は既知の値と一致（content.js と同じ計算）', () => {
  assert.equal(fnv1a(''), 0x811c9dc5);
  assert.equal(fnv1a('a'), 0xe40c292c);
  assert.equal(fnv1a('foobar'), 0xbf9cf968);
  assert.equal(bucketOf('a'), '2c');
});

test('非表示: 汎用・個別・例外・generichide・elemhide', () => {
  const cos = buildCosmetic([src('x', 1, [
    '##.ad', '##.banner', '~safe.jp##.promo',
    'news.jp##.side-ad', 'news.jp#@#.banner', 'example.*##.ent-ad',
    '@@||video.jp^$generichide', 'video.jp##.only-here', '@@||clean.jp^$elemhide',
  ].join('\n'))]);
  assert.deepEqual(cos.generic, ['.ad', '.banner', '.promo']);
  assert.deepEqual(selectorsFor('www.news.jp', cos).sort(), ['.ad', '.promo', '.side-ad']);
  assert.deepEqual(selectorsFor('safe.jp', cos).sort(), ['.ad', '.banner']);
  assert.deepEqual(selectorsFor('video.jp', cos), ['.only-here']);
  assert.deepEqual(selectorsFor('clean.jp', cos), []);
  assert.ok(selectorsFor('www.example.co.jp', cos).includes('.ent-ad'));
  assert.ok(selectorsFor('example.com', cos).includes('.ent-ad'));
  assert.ok(!selectorsFor('notexample.com', cos).includes('.ent-ad'));
});

test('validate は骨格を隠す汎用と、止めてはいけないものを止めるルールを弾く', () => {
  const cos = buildCosmetic([src('x', 1, '##body\n##.ad')]);
  const net = buildNetwork([src('x', 1, '||gstatic.com^\n||doubleclick.net^')]);
  const v = validate({ network: net, cosmetic: cos, previous: null, bounds: { network: 0, generic: 0, domains: 0 } });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some(e => e.includes('骨格')));
  assert.ok(v.errors.some(e => e.includes('www.gstatic.com')));
});

test('validate は前回から 4 割を超えて減ったら弾く', () => {
  const cos = buildCosmetic([src('x', 1, '##.ad')]);
  const net = buildNetwork([src('x', 1, '||doubleclick.net^')]);
  const v = validate({ network: net, cosmetic: cos, previous: { counts: { network: 100, generic: 1, domains: 0 } }, bounds: { network: 0, generic: 0, domains: 0 } });
  assert.ok(v.errors.some(e => e.startsWith('network が前回')));
});

test('looksLikeList は HTML のエラーページを弾く', () => {
  assert.equal(looksLikeList('<!DOCTYPE html><html><body>503</body></html>'.repeat(10)), false);
  assert.equal(looksLikeList(''), false);
  assert.equal(looksLikeList('[Adblock Plus 2.0]\n' + Array.from({ length: 30 }, (_, i) => `||ad${i}.example.com^`).join('\n')), true);
});
