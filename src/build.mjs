#!/usr/bin/env node
// 毎日の定義を作る。
//   node src/build.mjs --out public [--rank top-1m.csv] [--local dir] [--budget 28000]
// --local dir: 取得の代わりに dir/<id>.txt を読む（手元での確認用）
// 失敗したら終了コード 1。そのときは何も書かないので、前回の定義がそのまま配られる。
// 分類（sources.json の categories）は失敗しても build を止めず、その分類だけ前回の分を残す。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseList } from './parse.mjs';
import { buildNetwork, rankTable, compactKey } from './network.mjs';
import { buildCosmetic, withoutBase } from './cosmetic.mjs';
import { validate, validateCategory } from './validate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA = 1;
const UA = 'onyx-filters-build (+https://github.com/hawk-takaki-takemura/onyx-filters)';

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const [k, v] = a.slice(2).split('='); o[k] = v ?? argv[++i]; }
  }
  return o;
}

async function fetchText(url) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(90_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      last = e;
      await new Promise(r => setTimeout(r, 5000 * (i + 1)));
    }
  }
  throw last;
}

/** リストとして読めるか（HTML のエラーページや空のファイルを弾く） */
export function looksLikeList(text) {
  if (!text || text.length < 200) return false;
  if (/^\s*<(!doctype|html)/i.test(text)) return false;
  const lines = text.split('\n');
  const rules = lines.filter(l => l && !l.startsWith('!')).length;
  return rules >= 20;
}

function header(text, name) {
  const m = text.match(new RegExp(`^!\\s*${name}:\\s*(.+)$`, 'mi'));
  return m ? m[1].trim() : undefined;
}

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

/** 取り込み元を 1 つ読む。urls はつなげて 1 つのリストにする */
async function readSource(s, opt) {
  if (s.file) return fs.readFileSync(path.join(ROOT, s.file), 'utf8');
  if (opt.local) return fs.readFileSync(path.join(opt.local, `${s.id}.txt`), 'utf8');
  const texts = [];
  for (const u of s.urls || [s.url]) {
    const t = await fetchText(u);
    if (/^\s*<(!doctype|html)/i.test(t)) throw new Error(`${u} がリストではない`);
    texts.push(t);
  }
  return texts.join('\n');
}

/**
 * 取り込み元を読んで変換する。required が取れなければ例外（基本の定義は build の失敗、分類は前回の分を残す）。
 * 返り値: { sources: [{id, tier, parsed}], meta: [manifest の sources], parseStats }
 */
export async function loadSources(list, opt = {}) {
  const sources = [], meta = [], parseStats = {};
  for (const s of [...list].sort((a, b) => a.tier - b.tier)) {
    let text = null, err = null;
    try {
      text = await readSource(s, opt);
      if (!s.file && !looksLikeList(text)) throw new Error('リストとして読めない');
    } catch (e) { err = e; text = null; }
    if (!text) {
      if (s.required) throw new Error(`${s.id} を取得できない: ${err?.message}`);
      console.warn(`! ${s.id} を取得できないので今回は外す: ${err?.message}`);
      meta.push({ id: s.id, title: s.title, homepage: s.homepage, license: s.license, ok: false });
      continue;
    }
    const st = {};
    const parsed = parseList(text, st);
    parseStats[s.id] = { network: parsed.network.length, cosmetic: parsed.cosmetic.length, skipped: Object.values(st).reduce((a, b) => a + b, 0), reasons: st };
    sources.push({ id: s.id, tier: s.tier, parsed });
    meta.push({ id: s.id, title: s.title, homepage: s.homepage, license: s.license, ok: true,
      version: header(text, 'Version') || header(text, 'Last modified') || header(text, 'TimeUpdated') || header(text, 'Updated') });
  }
  return { sources, meta, parseStats };
}

/** 前回の分類のファイルが手元（gh-pages から戻したもの）にそのまま残っているか */
export function categoryFilesOk(entry, dir) {
  const files = ['network', 'cosmetic'].map(k => entry?.[k]).filter(Boolean);
  if (!files.length) return false;
  return files.every(f => {
    if (!/^[\w.-]+$/.test(f.path || '')) return false;
    const p = path.join(dir, f.path);
    return fs.existsSync(p) && sha256(fs.readFileSync(p, 'utf8')) === f.sha256;
  });
}

/**
 * 分類を 1 つ作る。base: { keys: 基本のネットワークの compactKey の集合, cosmetic: 基本の buildCosmetic の返り値 }
 * previous: 前回の manifest, dir: v1 のディレクトリ（前回のファイルがある）, version: 今回の版
 * 返り値: { status: 'built'|'kept'|'omitted', entry, files: [[ファイル名, 中身]], error? }
 * 取れない・検証に通らないときは前回の分を残す（ファイルがなければ載せない）。build 全体は止めない。
 */
export async function buildCategory(id, c, { opt = {}, ranks = new Map(), base, previous, dir, version }) {
  const prev = previous?.categories?.[id];
  try {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error('分類の id が不正');
    const loaded = await loadSources(c.sources, opt);
    const network = buildNetwork(loaded.sources, { budget: c.cap, ranks, mainFrame: true, forceAll: !!c.blockAll, skip: base.keys });
    // cosmetic: false の分類は非表示を作らない
    const cosmetic = withoutBase(buildCosmetic(c.cosmetic === false ? [] : loaded.sources), base.cosmetic);
    const meta = loaded.meta.map(m => m.ok ? { ...m, rules: loaded.parseStats[m.id].network + loaded.parseStats[m.id].cosmetic } : m);
    const check = validateCategory({ network, cosmetic, previous: prev, min: c.min, sources: meta });
    if (!check.ok) {
      for (const e of check.errors) console.error(`✗ ${id}: ${e}`);
      throw new Error(`検証に失敗（${check.errors.length} 件）`);
    }
    if (check.lost.length) console.warn(`! 分類 ${id} は ${check.lost.join(', ')} を除いて作る（合計の減少は見ない）`);
    const files = [], out = {};
    const add = (kind, json) => {
      const name = `${id}-${kind}.json`;
      files.push([name, json]);
      out[kind] = { path: name, sha256: sha256(json), bytes: Buffer.byteLength(json) };
    };
    if (network.rules.length) add('network', JSON.stringify({ schema: SCHEMA, rules: network.rules }));
    if (cosmetic.generic.length || cosmetic.stats.domains) add('cosmetic', JSON.stringify({ schema: SCHEMA, generic: cosmetic.generic, entity: cosmetic.entity, buckets: cosmetic.buckets }));
    const same = prev && prev.network?.sha256 === out.network?.sha256 && prev.cosmetic?.sha256 === out.cosmetic?.sha256;
    const entry = { title: c.title, version: same ? prev.version : version, ...out, counts: check.counts, sources: meta };
    return { status: 'built', entry, files, network: network.stats, cosmetic: cosmetic.stats, parse: loaded.parseStats };
  } catch (e) {
    console.warn(`! 分類 ${id} を作れない: ${e.message}`);
    if (prev && categoryFilesOk(prev, dir)) {
      console.warn(`! 分類 ${id} は前回（${prev.version}）の分を残す`);
      return { status: 'kept', entry: prev, files: [], error: e.message };
    }
    console.warn(`! 分類 ${id} は今回は載せない`);
    return { status: 'omitted', entry: null, files: [], error: e.message };
  }
}

/** 配るファイルの中身が前回と同じか（基本の 2 つと、分類のすべて） */
export function sameFiles(a, b) {
  const sig = m => JSON.stringify([m?.files?.network?.sha256, m?.files?.cosmetic?.sha256,
    Object.entries(m?.categories || {}).sort(([x], [y]) => x < y ? -1 : 1).map(([k, v]) => [k, v.network?.sha256, v.cosmetic?.sha256])]);
  return !!a && !!b && sig(a) === sig(b);
}

export async function build(opt) {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'sources.json'), 'utf8'));
  const { sources, meta, parseStats } = await loadSources(cfg.sources, opt);

  const ranks = opt.rank && fs.existsSync(opt.rank) ? rankTable(fs.readFileSync(opt.rank, 'utf8')) : new Map();
  if (!ranks.size) console.warn('! 人気順の表がないので、ホストのルールは元の順で削る');
  const network = buildNetwork(sources, { budget: +(opt.budget || 28000), ranks });
  const cosmetic = buildCosmetic(sources);

  const outDir = path.join(opt.out, 'v1');
  const prevPath = path.join(outDir, 'manifest.json');
  const previous = fs.existsSync(prevPath) ? JSON.parse(fs.readFileSync(prevPath, 'utf8')) : null;
  const check = validate({ network, cosmetic, previous });
  for (const w of check.warnings) console.warn('! ' + w);
  if (!check.ok) {
    for (const e of check.errors) console.error('✗ ' + e);
    throw new Error(`検証に失敗（${check.errors.length} 件）`);
  }

  const now = new Date();
  const version = now.toISOString().replace(/[-:T]/g, '').slice(0, 10);   // YYYYMMDDHH (UTC)

  // 分類（基本の定義が通ってから。失敗しても止めない）
  const base = { keys: new Set(network.rules.map(compactKey)), cosmetic };
  const categories = {}, catResults = {};
  for (const [id, c] of Object.entries(cfg.categories || {})) {
    const r = await buildCategory(id, c, { opt, ranks, base, previous, dir: outDir, version });
    catResults[id] = r;
    if (r.entry) categories[id] = r.entry;
  }

  const networkJson = JSON.stringify({ schema: SCHEMA, rules: network.rules });
  const cosmeticJson = JSON.stringify({ schema: SCHEMA, generic: cosmetic.generic, entity: cosmetic.entity, buckets: cosmetic.buckets });
  const files = {
    network: { path: 'network.json', sha256: sha256(networkJson), bytes: Buffer.byteLength(networkJson) },
    cosmetic: { path: 'cosmetic.json', sha256: sha256(cosmeticJson), bytes: Buffer.byteLength(cosmeticJson) },
  };
  const unchanged = sameFiles(previous, { files, categories });

  const manifest = {
    schema: SCHEMA,
    version: unchanged ? previous.version : version,
    generatedAt: unchanged ? previous.generatedAt : now.toISOString(),
    checkedAt: now.toISOString(),
    files,
    counts: { network: network.stats.kept, allow: network.stats.allow, generic: cosmetic.generic.length, domains: cosmetic.stats.domains, specific: cosmetic.stats.specific },
    sources: meta,
    categories,
    license: 'GPL-3.0-or-later. 取り込み元のリストの著作権とライセンスは sources と categories.*.sources を参照。変換の手順: https://github.com/hawk-takaki-takemura/onyx-filters',
  };

  fs.mkdirSync(outDir, { recursive: true });
  if (!unchanged) {
    fs.writeFileSync(path.join(outDir, 'network.json'), networkJson);
    fs.writeFileSync(path.join(outDir, 'cosmetic.json'), cosmeticJson);
    for (const r of Object.values(catResults)) for (const [name, json] of r.files) fs.writeFileSync(path.join(outDir, name), json);
  }
  fs.writeFileSync(prevPath, JSON.stringify(manifest, null, 1) + '\n');
  fs.writeFileSync(path.join(opt.out, '.nojekyll'), '');
  fs.writeFileSync(path.join(opt.out, 'index.html'), indexHtml(manifest));
  return { manifest, unchanged, network: network.stats, cosmetic: cosmetic.stats, parse: parseStats, warnings: check.warnings, categories: catResults };
}

function indexHtml(m) {
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const rowsOf = list => list.map(s => `<tr><td><a href="${esc(s.homepage)}">${esc(s.title)}</a></td><td>${esc(s.license)}</td><td>${esc(s.version)}</td><td>${s.ok ? '' : '取得できず'}</td></tr>`).join('\n');
  const rows = rowsOf(m.sources);
  const cats = Object.entries(m.categories || {}).map(([id, c]) => `<h3>${esc(c.title)}（${esc(id)}）</h3>
<p>版 ${esc(c.version)}。ネットワーク ${c.counts.network} 件${c.cosmetic ? `、汎用の非表示 ${c.counts.generic} 件、個別の非表示 ${c.counts.domains} ドメイン` : ''}。</p>
<table><tr><th>リスト</th><th>ライセンス</th><th>版</th><th></th></tr>
${rowsOf(c.sources || [])}
</table>`).join('\n');
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Onyx 広告ブロック定義</title>
<style>body{font:15px/1.6 -apple-system,system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem}table{border-collapse:collapse}td,th{border-bottom:1px solid #ddd;padding:.3rem .6rem;text-align:left}</style>
<h1>Onyx 広告ブロック定義</h1>
<p>Safari 機能拡張 Onyx が毎日読み込む広告ブロックの定義です。版 ${esc(m.version)}（${esc(m.generatedAt)} 生成）。</p>
<p>ネットワーク ${m.counts.network} 件、汎用の非表示 ${m.counts.generic} 件、個別の非表示 ${m.counts.domains} ドメイン。</p>
<h2>取り込み元</h2>
<table><tr><th>リスト</th><th>ライセンス</th><th>版</th><th></th></tr>
${rows}
</table>
${cats ? `<h2>分類（アプリで選んだときだけ読む）</h2>\n${cats}\n` : ''}<p>この定義は上のリストを Safari で使える形に変換したもので、GPL-3.0-or-later で配布します。変換の手順と Onyx 独自のルールは <a href="https://github.com/hawk-takaki-takemura/onyx-filters">GitHub</a> で公開しています。</p>
`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opt = args(process.argv.slice(2));
  if (!opt.out) { console.error('--out が必要'); process.exit(2); }
  build(opt).then(r => {
    const parse = p => Object.fromEntries(Object.entries(p || {}).map(([k, v]) => [k, { network: v.network, cosmetic: v.cosmetic, skipped: v.skipped }]));
    const categories = Object.fromEntries(Object.entries(r.categories).map(([k, v]) => [k, { status: v.status, error: v.error, counts: v.entry?.counts,
      bytes: { network: v.entry?.network?.bytes, cosmetic: v.entry?.cosmetic?.bytes }, network: v.network, cosmetic: v.cosmetic, parse: parse(v.parse) }]));
    console.log(JSON.stringify({ version: r.manifest.version, unchanged: r.unchanged, counts: r.manifest.counts, network: r.network, cosmetic: r.cosmetic, parse: parse(r.parse), categories }, null, 1));
    // 分類を作れなかったことを Actions の画面に出す（前回の分が古いまま残り続けないよう気づけるように）
    if (process.env.GITHUB_ACTIONS) for (const [k, v] of Object.entries(r.categories)) if (v.status !== 'built') console.log(`::warning::分類 ${k} を作れない（${v.status === 'kept' ? '前回の分を残した' : '載せていない'}）: ${v.error}`);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `unchanged=${r.unchanged ? 'true' : 'false'}\nversion=${r.manifest.version}\n`);
  }).catch(e => { console.error('✗ ' + e.message); process.exit(1); });
}
