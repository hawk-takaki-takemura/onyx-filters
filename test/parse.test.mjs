import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLine, parseList, safeSelector, normDomain } from '../src/parse.mjs';

test('ホストだけのルール', () => {
  const r = parseLine('||ads.example.com^');
  assert.equal(r.kind, 'network');
  assert.equal(r.pattern, '||ads.example.com^');
  assert.equal(r.allow, false);
  assert.equal(r.types, null);
});

test('オプション: 種類・第三者・ドメイン・important', () => {
  const r = parseLine('||cdn.example.net/ad/*.js$script,image,third-party,domain=a.jp|~b.a.jp,important');
  assert.deepEqual(r.types, ['script', 'image']);
  assert.equal(r.party, 3);
  assert.deepEqual(r.include, ['a.jp']);
  assert.deepEqual(r.exclude, ['b.a.jp']);
  assert.equal(r.important, true);
  assert.equal(r.pattern, '||cdn.example.net/ad/*.js');
});

test('~種類 と 1p', () => {
  const r = parseLine('/banner/*$~image,1p');
  assert.deepEqual(r.notTypes, ['image']);
  assert.equal(r.party, 1);
});

test('例外', () => {
  const r = parseLine('@@||example.com/ads.js$script,domain=news.jp');
  assert.equal(r.allow, true);
  assert.deepEqual(r.include, ['news.jp']);
});

test('/…/ は正規表現として捨てる。/…/* はパス', () => {
  assert.equal(parseLine('/pagead/$script').reason, 'network:regex');
  assert.equal(parseLine('/banner\\d+/').reason, 'network:regex');
  assert.equal(parseLine('/pagead/*$script').pattern, '/pagead/');
});

test('Safari で表せないものは捨てる', () => {
  assert.equal(parseLine('||example.com^$redirect=noopjs').kind, 'skip');
  assert.equal(parseLine('||example.com^$popup').kind, 'skip');
  assert.equal(parseLine('||example.com^$csp=script-src').kind, 'skip');
  assert.equal(parseLine('||example.com^$~document').kind, 'skip');
  assert.equal(parseLine('$script,domain=example.com').reason, 'network:too-broad');
  assert.equal(parseLine('/ad').reason, 'network:too-short');
  assert.equal(parseLine('||例え.jp^$domain=*.com').kind, 'skip');
});

test('generichide / elemhide の例外はページ単位の例外になる', () => {
  assert.deepEqual(parseLine('@@||youtube.com^$generichide'), { kind: 'docexception', domain: 'youtube.com', what: 'generichide' });
  assert.equal(parseLine('@@||example.jp^$elemhide').what, 'elemhide');
});

test('badfilter', () => {
  const r = parseLine('||ads.example.com^$script,badfilter');
  assert.equal(r.kind, 'badfilter');
  assert.equal(r.text, '||ads.example.com^$script');
});

test('要素の非表示: 汎用・個別・例外', () => {
  assert.deepEqual(parseLine('##.ad-banner'), { kind: 'cosmetic', exception: false, include: [], exclude: [], selector: '.ad-banner' });
  const r = parseLine('example.jp,~m.example.jp##div[id^="ad_"]');
  assert.deepEqual(r.include, ['example.jp']);
  assert.deepEqual(r.exclude, ['m.example.jp']);
  assert.equal(parseLine('example.jp#@#.ad').exception, true);
  assert.equal(parseLine('example.*##.ad').include[0], 'example.*');
});

test('要素の非表示: 拡張 CSS・スクリプトレット・スタイルの書き換えは捨てる', () => {
  for (const l of ['example.jp#?#div:has-text(PR)', 'example.jp#$#body { overflow: auto }', 'example.jp#%#//scriptlet("x")',
    'example.jp##+js(nobab)', 'example.jp##^script:has-text(ad)', 'example.jp##.x {top:0}', 'example.jp##div:-abp-has(.ad)',
    'example.jp##.a:upward(2)', 'example.jp##.a:remove()', 'example.jp##div:matches-css(width: 300px)']) {
    assert.equal(parseLine(l).kind, 'skip', l);
  }
});

test('ネットワークのルールの # は要素の非表示と取り違えない', () => {
  assert.equal(parseLine('||example.com/#ad').kind, 'network');
  assert.equal(parseLine('/ads/#banner').kind, 'network');
});

test('safeSelector', () => {
  assert.ok(safeSelector('.ad'));
  assert.ok(safeSelector('div[class^="ad-"] > a[href*="click"]'));
  assert.ok(safeSelector('#x:not(.y)'));
  assert.ok(safeSelector('article:has(> .sponsored)'));
  assert.ok(!safeSelector('.a{display:block}'));
  assert.ok(!safeSelector('.a /* x */'));
  assert.ok(!safeSelector('div[class="x"'));
  assert.ok(!safeSelector('.a,'));
  assert.ok(!safeSelector('@import url(x)'));
});

test('IDN のドメインは punycode に', () => {
  assert.equal(normDomain('例え.jp'), 'xn--r8jz45g.jp');
  assert.equal(normDomain('Example.COM.'), 'example.com');
  assert.equal(normDomain('/regex/'), null);
});

test('parseList は捨てた理由を数える', () => {
  const st = {};
  const out = parseList('! comment\n||a.com^\n##.ad\nb.com#?#.x:has-text(y)\n||c.com^$badfilter\n', st);
  assert.equal(out.network.length, 1);
  assert.equal(out.cosmetic.length, 1);
  assert.equal(out.badfilters.length, 1);
  assert.equal(st['cosmetic:#?#'], 1);
});
