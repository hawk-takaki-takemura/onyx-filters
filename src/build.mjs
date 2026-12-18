#!/usr/bin/env node
// 毎日の定義を作る。
//   node src/build.mjs --out public [--rank top-1m.csv] [--local dir] [--budget 28000]
// --local dir: 取得の代わりに dir/<id>.txt を読む（手元での確認用）
// 失敗したら終了コード 1。そのときは何も書かないので、前回の定義がそのまま配られる。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseList } from './parse.mjs';
import { buildNetwork, rankTable } from './network.mjs';
import { buildCosmetic } from './cosmetic.mjs';
import { validate } from './validate.mjs';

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

export async function build(opt) {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'sources.json'), 'utf8'));
  const sources = [], meta = [], parseStats = {};
  for (const s of cfg.sources.sort((a, b) => a.tier - b.tier)) {
    let text = null, err = null;
    try {
      if (s.file) text = fs.readFileSync(path.join(ROOT, s.file), 'utf8');
      else if (opt.local) text = fs.readFileSync(path.join(opt.local, `${s.id}.txt`), 'utf8');
      else text = await fetchText(s.url);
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
      version: header(text, 'Version') || header(text, 'Last modified') || header(text, 'TimeUpdated') });
  }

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

  const networkJson = JSON.stringify({ schema: SCHEMA, rules: network.rules });
  const cosmeticJson = JSON.stringify({ schema: SCHEMA, generic: cosmetic.generic, entity: cosmetic.entity, buckets: cosmetic.buckets });
  const hashes = { network: sha256(networkJson), cosmetic: sha256(cosmeticJson) };
  const unchanged = previous && previous.files?.network?.sha256 === hashes.network && previous.files?.cosmetic?.sha256 === hashes.cosmetic;

  const now = new Date();
  const version = now.toISOString().replace(/[-:T]/g, '').slice(0, 10);   // YYYYMMDDHH (UTC)
  const manifest = {
    schema: SCHEMA,
    version: unchanged ? previous.version : version,
    generatedAt: unchanged ? previous.generatedAt : now.toISOString(),
    checkedAt: now.toISOString(),
    files: {
      network: { path: 'network.json', sha256: hashes.network, bytes: Buffer.byteLength(networkJson) },
      cosmetic: { path: 'cosmetic.json', sha256: hashes.cosmetic, bytes: Buffer.byteLength(cosmeticJson) },
    },
    counts: { network: network.stats.kept, allow: network.stats.allow, generic: cosmetic.generic.length, domains: cosmetic.stats.domains, specific: cosmetic.stats.specific },
    sources: meta,
    license: 'GPL-3.0-or-later. 取り込み元のリストの著作権とライセンスは sources を参照。変換の手順: https://github.com/hawk-takaki-takemura/onyx-filters',
  };

  fs.mkdirSync(outDir, { recursive: true });
  if (!unchanged) {
    fs.writeFileSync(path.join(outDir, 'network.json'), networkJson);
    fs.writeFileSync(path.join(outDir, 'cosmetic.json'), cosmeticJson);
  }
  fs.writeFileSync(prevPath, JSON.stringify(manifest, null, 1) + '\n');
  fs.writeFileSync(path.join(opt.out, '.nojekyll'), '');
  fs.writeFileSync(path.join(opt.out, 'index.html'), indexHtml(manifest));
  return { manifest, unchanged, network: network.stats, cosmetic: cosmetic.stats, parse: parseStats, warnings: check.warnings };
}

function indexHtml(m) {
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const rows = m.sources.map(s => `<tr><td><a href="${esc(s.homepage)}">${esc(s.title)}</a></td><td>${esc(s.license)}</td><td>${esc(s.version)}</td><td>${s.ok ? '' : '取得できず'}</td></tr>`).join('\n');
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
<p>この定義は上のリストを Safari で使える形に変換したもので、GPL-3.0-or-later で配布します。変換の手順と Onyx 独自のルールは <a href="https://github.com/hawk-takaki-takemura/onyx-filters">GitHub</a> で公開しています。</p>
`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opt = args(process.argv.slice(2));
  if (!opt.out) { console.error('--out が必要'); process.exit(2); }
  build(opt).then(r => {
    console.log(JSON.stringify({ version: r.manifest.version, unchanged: r.unchanged, counts: r.manifest.counts, network: r.network, cosmetic: r.cosmetic, parse: Object.fromEntries(Object.entries(r.parse).map(([k, v]) => [k, { network: v.network, cosmetic: v.cosmetic, skipped: v.skipped }])) }, null, 1));
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `unchanged=${r.unchanged ? 'true' : 'false'}\nversion=${r.manifest.version}\n`);
  }).catch(e => { console.error('✗ ' + e.message); process.exit(1); });
}
