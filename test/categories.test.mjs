import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { TYPES, parseLine, parseList } from '../src/parse.mjs';
import { buildNetwork, expand, typesMask, compactKey, MAIN_FRAME, ALL_TYPES_MASK } from '../src/network.mjs';
import { buildCosmetic, withoutBase } from '../src/cosmetic.mjs';
import { blocked } from '../src/match.mjs';
import { validateCategory } from '../src/validate.mjs';
import { buildCategory, sameFiles } from '../src/build.mjs';

const src = (id, tier, text) => ({ id, tier, parsed: parseList(text) });
const rulesOf = net => net.rules.map((c, i) => expand(c, i + 1));
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'onyx-filters-'));
const quiet = async fn => {
  const w = console.warn, e = console.error;
  console.warn = console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; }
};
const emptyBase = () => ({ keys: new Set(), cosmetic: buildCosmetic([]) });
const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\n');

test('TYPES: main_frame は末尾（ビット 11）に足しただけで、ほかのビットは動かない', () => {
  assert.deepEqual(TYPES.slice(0, 11), ['sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
    'xmlhttprequest', 'ping', 'media', 'websocket', 'other']);
  assert.equal(TYPES[11], 'main_frame');
  assert.equal(MAIN_FRAME, 1 << 11);
  assert.equal(ALL_TYPES_MASK, 4095);
});

test('main_frame のビットは $document のときだけ。~種類 や指定なしには立たない', () => {
  const doc = parseLine('||bad.example^$document');
  assert.equal(doc.kind, 'network');
  assert.equal(typesMask(doc), MAIN_FRAME);
  assert.equal(typesMask(parseLine('||x.example^$doc,subdocument')), MAIN_FRAME | 1);
  for (const l of ['||x.example^', '||x.example^$~image', '||x.example^$~script,~stylesheet', '||x.example^$all', '||x.example^$script']) {
    assert.equal(typesMask(parseLine(l)) & MAIN_FRAME, 0, l);
  }
  assert.equal(parseLine('||x.example^$~document').kind, 'skip');
  assert.equal(parseLine('@@||x.example^$document').kind, 'docexception');
});

test('基本の定義は $document のルールを捨てる（アプリ 3.1.0 と検証のため）。分類では残す', () => {
  const s = [src('el', 3, '||bad.example^$document\n||ads.example^$~image\n||ads2.example^')];
  const base = buildNetwork(s);
  assert.equal(base.stats.document, 1);
  assert.ok(base.rules.every(r => !(r[2] & MAIN_FRAME)));
  const cat = buildNetwork(s, { mainFrame: true });
  const doc = cat.rules.find(r => r[1] === '||bad.example^');
  assert.equal(doc[2], MAIN_FRAME);
  assert.deepEqual(expand(doc, 1).condition.resourceTypes, ['main_frame']);
  // ホストの決まっていない $document は分類でも捨てる（TLD を問わない "||name." も）
  assert.equal(buildNetwork([src('el', 3, '/landing/*$document\n||discordgift.$document\n||com$document')], { mainFrame: true }).stats.document, 3);
});

test('危険なサイト: ブロックはすべての種類（main_frame を含む）に広げる。例外はそのまま', () => {
  const net = buildNetwork([src('u', 3, '||malware.example^\n||evil.example^$script\n@@||ok.example^$image\n/generic/path$document')], { forceAll: true });
  const block = net.rules.filter(r => !(r[0] & 1));
  assert.deepEqual(block.map(r => r[2]), [ALL_TYPES_MASK, ALL_TYPES_MASK]);
  assert.equal(net.rules.find(r => r[0] & 1)[2], 1 << TYPES.indexOf('image'));
  assert.equal(net.stats.document, 1);                                  // ホストの決まっていないものは捨てる
  const rules = rulesOf(net);
  assert.ok(blocked(rules, { url: 'https://malware.example/', type: 'main_frame' }));
  assert.ok(blocked(rules, { url: 'https://cdn.malware.example/a.js', type: 'script', initiator: 'news.jp' }));
  assert.ok(!blocked(rules, { url: 'https://news.jp/', type: 'main_frame' }));
});

test('危険なサイト: 親ドメインが止まっていれば子ドメインは要らない（種類が同じとき）', () => {
  const net = buildNetwork([src('u', 3, '||evil.example^\n||a.evil.example^')], { forceAll: true });
  assert.equal(net.stats.redundantSubdomain, 1);
  assert.deepEqual(net.rules, [[0, '||evil.example^', ALL_TYPES_MASK]]);
});

test('分類: 基本の定義とまったく同じルールは入れない（ドメインの並びは問わない）', () => {
  const base = buildNetwork([src('el', 3, '||ads.example^\n||x.example/ad.js$script,domain=a.jp|b.jp\n||y.example^$third-party')]);
  const keys = new Set(base.rules.map(compactKey));
  const cat = buildNetwork([src('adult', 3, [
    '||ads.example^',                               // 同じ → 落とす
    '||x.example/ad.js$script,domain=b.jp|a.jp',    // 並びが違うだけ → 落とす
    '||y.example^',                                 // 第三者の指定が違う → 残す
    '||ads.example^$image',                         // 種類が違う → 残す
    '||only-in-category.example^',
  ].join('\n'))], { mainFrame: true, skip: keys });
  assert.equal(cat.stats.inBase, 2);
  assert.deepEqual(cat.rules.map(r => r[1]).sort(), ['||ads.example^', '||only-in-category.example^', '||y.example^']);
  // 予算は重複を除いたあとで数える
  const capped = buildNetwork([src('adult', 3, '||ads.example^\n||a1.example^\n||a2.example^')], { budget: 2, mainFrame: true, skip: keys });
  assert.deepEqual(capped.rules.map(r => r[1]), ['||a1.example^', '||a2.example^']);
  // 危険なサイトは種類が違う（main_frame を含む）ので、基本の定義と重ならない
  const sec = buildNetwork([src('u', 3, '||ads.example^')], { forceAll: true, skip: keys });
  assert.equal(sec.stats.inBase, 0);
});

test('分類の非表示: 基本の定義にある汎用と、同じドメインの同じセレクタは除く', () => {
  const base = buildCosmetic([src('el', 3, '##.ad\nnews.jp##.side\nnews.jp#@#.share')]);
  const cat = withoutBase(buildCosmetic([src('s', 3, '##.ad\n##.share\nnews.jp##.side\nnews.jp##.fb\nother.jp##.side\nnews.jp#@#.share')]), base);
  assert.deepEqual(cat.generic, ['.share']);
  const all = Object.assign({}, ...Object.values(cat.buckets));
  assert.deepEqual(all['news.jp'], { h: ['.fb'], x: ['.share'] });
  assert.deepEqual(all['other.jp'], { h: ['.side'] });
  assert.equal(cat.stats.domains, 2);
  // 汎用がない分類では g（汎用を使わない）は意味がないので除く
  const adult = withoutBase(buildCosmetic([src('a', 3, '@@||site.example^$generichide')]), base);
  assert.equal(adult.stats.domains, 0);
});

test('validateCategory: main_frame を許すが、止めてはいけないページは止めない・件数の下限・4 割の減少', () => {
  const ok = buildNetwork([src('u', 3, '||malware.example^')], { forceAll: true });
  assert.equal(validateCategory({ network: ok, cosmetic: null, previous: null, min: { network: 1 } }).ok, true);
  const bad = buildNetwork([src('u', 3, '||malware.example^\n||www.google.com^')], { forceAll: true });
  const v = validateCategory({ network: bad, cosmetic: null, previous: null });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some(e => e.includes('止めてはいけないページを止める: www.google.com')));
  assert.ok(validateCategory({ network: ok, cosmetic: null, previous: null, min: { network: 2 } }).errors.some(e => e.startsWith('network が少なすぎる')));
  const drop = validateCategory({ network: ok, cosmetic: null, previous: { counts: { network: 10 } } });
  assert.ok(drop.errors.some(e => e.startsWith('network が前回 10')));
});

// buildCategory 用の取り込み元（--local の dir/<id>.txt から読む）
const listText = (prefix, n) => '[Adblock Plus 2.0]\n' + lines(n, i => `||${prefix}${i}.example^`);
const secCfg = { title: '危険なサイト', cap: 100, blockAll: true, min: { network: 10 },
  sources: [{ id: 'mal', title: 'Mal', tier: 3, required: true, license: 'CC0', homepage: 'https://example.org/' }] };
const socialCfg = { title: 'ソーシャル', cap: 100, min: { network: 1, generic: 1 },
  sources: [{ id: 'soc', title: 'Soc', tier: 3, required: true, license: 'GPL-3.0', homepage: 'https://example.org/' }] };

test('buildCategory: manifest の形と、ファイルの形（network.json / cosmetic.json と同じ）', async () => {
  const local = tmp();
  fs.writeFileSync(path.join(local, 'soc.txt'), '[Adblock Plus 2.0]\n! Version: 7\n' + lines(30, i => `||social${i}.example^$third-party`) + '\n##.share-buttons\nnews.jp##.fb-like\n');
  fs.writeFileSync(path.join(local, 'mal.txt'), listText('mal', 30));
  const social = await buildCategory('social', socialCfg, { opt: { local }, base: emptyBase(), previous: null, dir: tmp(), version: '2026121800' });
  assert.equal(social.status, 'built');
  const e = social.entry;
  assert.deepEqual(Object.keys(e), ['title', 'version', 'network', 'cosmetic', 'counts', 'sources']);
  assert.equal(e.title, 'ソーシャル');
  assert.equal(e.version, '2026121800');
  assert.deepEqual(e.counts, { network: 30, generic: 1, domains: 1 });
  assert.deepEqual(e.sources, [{ id: 'soc', title: 'Soc', homepage: 'https://example.org/', license: 'GPL-3.0', ok: true, version: '7', rules: 32 }]);
  const files = Object.fromEntries(social.files);
  assert.deepEqual(Object.keys(files), ['social-network.json', 'social-cosmetic.json']);
  for (const k of ['network', 'cosmetic']) {
    assert.equal(e[k].path, `social-${k}.json`);
    assert.equal(e[k].sha256, sha256(files[e[k].path]));
    assert.equal(e[k].bytes, Buffer.byteLength(files[e[k].path]));
  }
  const net = JSON.parse(files['social-network.json']);
  assert.deepEqual(Object.keys(net), ['schema', 'rules']);
  assert.equal(net.schema, 1);
  assert.deepEqual(net.rules[0], [8, '||social0.example^', 0]);
  const cos = JSON.parse(files['social-cosmetic.json']);
  assert.deepEqual(Object.keys(cos), ['schema', 'generic', 'entity', 'buckets']);
  assert.equal(Object.keys(cos.buckets).length, 256);
  assert.deepEqual(cos.generic, ['.share-buttons']);

  // 非表示のない分類はネットワークだけ
  const sec = await buildCategory('security', secCfg, { opt: { local }, base: emptyBase(), previous: null, dir: tmp(), version: '2026121800' });
  assert.deepEqual(Object.keys(sec.entry), ['title', 'version', 'network', 'counts', 'sources']);
  assert.deepEqual(sec.entry.counts, { network: 30, generic: 0, domains: 0 });
  assert.ok(JSON.parse(sec.files[0][1]).rules.every(r => r[2] === ALL_TYPES_MASK));

  // 中身が前回と同じなら版も前回のまま
  const again = await buildCategory('security', secCfg, { opt: { local }, base: emptyBase(), previous: { categories: { security: sec.entry } }, dir: tmp(), version: '2026121900' });
  assert.equal(again.entry.version, '2026121800');
});

test('buildCategory: 取れない・検証に通らないときは前回の分を残す。前回がなければ載せない', async () => {
  const local = tmp(), dir = tmp();
  fs.writeFileSync(path.join(local, 'mal.txt'), listText('mal', 30));
  const first = await buildCategory('security', secCfg, { opt: { local }, base: emptyBase(), previous: null, dir, version: '2026121800' });
  for (const [name, json] of first.files) fs.writeFileSync(path.join(dir, name), json);
  const previous = { categories: { security: first.entry } };

  // 取り込み元が取れない
  fs.rmSync(path.join(local, 'mal.txt'));
  const missing = await quiet(() => buildCategory('security', secCfg, { opt: { local }, base: emptyBase(), previous, dir, version: '2026121900' }));
  assert.equal(missing.status, 'kept');
  assert.deepEqual(missing.entry, first.entry);
  assert.deepEqual(missing.files, []);
  assert.match(missing.error, /mal を取得できない/);

  // 検証に通らない（4 割を超えて減った）
  fs.writeFileSync(path.join(local, 'mal.txt'), listText('mal', 12));
  const dropped = await quiet(() => buildCategory('security', secCfg, { opt: { local }, base: emptyBase(), previous, dir, version: '2026121900' }));
  assert.equal(dropped.status, 'kept');
  assert.deepEqual(dropped.entry, first.entry);

  // 検証に通らない（止めてはいけないページを止める）
  fs.writeFileSync(path.join(local, 'mal.txt'), listText('mal', 30) + '\n||www.yahoo.co.jp^');
  const unsafe = await quiet(() => buildCategory('security', secCfg, { opt: { local }, base: emptyBase(), previous, dir, version: '2026121900' }));
  assert.equal(unsafe.status, 'kept');

  // 前回のファイルが手元にない・中身が違う → 載せない
  const elsewhere = tmp();
  const noFiles = await quiet(() => buildCategory('security', secCfg, { opt: { local }, base: emptyBase(), previous, dir: elsewhere, version: '2026121900' }));
  assert.equal(noFiles.status, 'omitted');
  fs.writeFileSync(path.join(elsewhere, first.entry.network.path), '{"schema":1,"rules":[]}');
  const wrongHash = await quiet(() => buildCategory('security', secCfg, { opt: { local }, base: emptyBase(), previous, dir: elsewhere, version: '2026121900' }));
  assert.equal(wrongHash.status, 'omitted');

  // 前回がない
  const none = await quiet(() => buildCategory('security', secCfg, { opt: { local }, base: emptyBase(), previous: null, dir, version: '2026121900' }));
  assert.equal(none.status, 'omitted');
  assert.equal(none.entry, null);
});

test('sameFiles: 分類のファイルが 1 つでも変われば「変わった」', () => {
  const files = { network: { sha256: 'a' }, cosmetic: { sha256: 'b' } };
  const cats = { social: { network: { sha256: 'c' }, cosmetic: { sha256: 'd' } }, security: { network: { sha256: 'e' } } };
  const prev = { files, categories: cats };
  assert.equal(sameFiles(prev, { files, categories: { security: cats.security, social: cats.social } }), true);
  assert.equal(sameFiles(prev, { files, categories: { ...cats, security: { network: { sha256: 'f' } } } }), false);
  assert.equal(sameFiles(prev, { files, categories: { social: cats.social } }), false);
  assert.equal(sameFiles({ files }, { files, categories: cats }), false);       // 分類のない前回から
  assert.equal(sameFiles(null, prev), false);
});

// 危険なサイト: URLhaus（必須・先）と Badware risks（任意・あと）
const sec2Cfg = { title: '危険なサイト', cap: 100, blockAll: true, cosmetic: false, min: { network: 10 },
  sources: [
    { id: 'mal', title: 'Mal', tier: 2, required: true, license: 'CC0', homepage: 'https://example.org/' },
    { id: 'bad', title: 'Bad', tier: 3, required: false, license: 'GPL-3.0', homepage: 'https://example.org/' },
  ] };
const badwareText = n => '! Title: Badware\n' + lines(n, i => `||bad${i}.example^$doc`) +
  '\n||bad-all.example^$all\n||github.com/evil-user/^$doc\n/landing/*$doc\n||discordgift.$doc\n/^https:\\/\\/[a-z]+\\.example\\//$doc\nbad0.example##.download\n||x.example^$doc,to=y.example\n';

test('危険なサイト: URLhaus を先に、Badware を上限まで。$doc もホストだけのルールもすべての種類に。非表示は作らない', async () => {
  const local = tmp();
  fs.writeFileSync(path.join(local, 'mal.txt'), listText('mal', 30));
  fs.writeFileSync(path.join(local, 'bad.txt'), badwareText(30));
  const r = await buildCategory('security', { ...sec2Cfg, cap: 40 }, { opt: { local }, base: emptyBase(), previous: null, dir: tmp(), version: '2026121800' });
  assert.equal(r.status, 'built');
  assert.deepEqual(r.files.map(f => f[0]), ['security-network.json']);
  const rules = JSON.parse(r.files[0][1]).rules;
  assert.equal(rules.length, 40);
  assert.deepEqual(rules.slice(0, 30).map(x => x[1]), lines(30, i => `||mal${i}.example^`).split('\n'));
  assert.ok(rules.slice(30).every(x => x[1].startsWith('||bad') || x[1].startsWith('||github.com/')));
  assert.ok(rules.every(x => x[2] === ALL_TYPES_MASK));
  assert.deepEqual(r.network.bySource, { mal: 30, bad: 10 });
  assert.equal(r.network.document, 2);                         // ホストの決まっていない $doc と ||name.
  assert.equal(r.network.cut, 22);                             // 32 件のうち 10 件だけ入る
});

test('危険なサイト: Badware が取れなくても URLhaus だけで作る。取り込み元ごとの減少は見る', async () => {
  const local = tmp(), dir = tmp();
  fs.writeFileSync(path.join(local, 'mal.txt'), listText('mal', 40));
  fs.writeFileSync(path.join(local, 'bad.txt'), badwareText(30));
  const first = await buildCategory('security', sec2Cfg, { opt: { local }, base: emptyBase(), previous: null, dir, version: '2026121800' });
  for (const [name, json] of first.files) fs.writeFileSync(path.join(dir, name), json);
  const previous = { categories: { security: first.entry } };
  assert.equal(first.entry.counts.network, 72);

  // Badware が取れない: 72 → 40 件（合計の 4 割を超える減少は見ない）でも作る
  fs.rmSync(path.join(local, 'bad.txt'));
  const noBad = await quiet(() => buildCategory('security', sec2Cfg, { opt: { local }, base: emptyBase(), previous, dir, version: '2026121900' }));
  assert.equal(noBad.status, 'built');
  assert.equal(noBad.entry.counts.network, 40);
  assert.deepEqual(noBad.entry.sources.map(s => [s.id, s.ok]), [['mal', true], ['bad', false]]);

  // URLhaus が大きく減ったら、Badware が上限まで埋めて合計が変わらなくても弾く
  fs.writeFileSync(path.join(local, 'mal.txt'), listText('mal', 20));
  fs.writeFileSync(path.join(local, 'bad.txt'), badwareText(60));
  const malDrop = await quiet(() => buildCategory('security', sec2Cfg, { opt: { local }, base: emptyBase(), previous, dir, version: '2026121900' }));
  assert.equal(malDrop.status, 'kept');
  assert.match(malDrop.error, /検証に失敗（1 件）/);

  // 必須の URLhaus が取れなければ前回の分
  fs.rmSync(path.join(local, 'mal.txt'));
  const noMal = await quiet(() => buildCategory('security', sec2Cfg, { opt: { local }, base: emptyBase(), previous, dir, version: '2026121900' }));
  assert.equal(noMal.status, 'kept');
});
