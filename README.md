# onyx-filters

Safari 機能拡張 **Onyx** が毎日読み込む広告ブロックの定義を作るリポジトリです。

GitHub Actions が毎日 03:00 (JST) に取り込み元のリストを取得し、Safari の
`declarativeNetRequest` と要素の非表示で使える形に変換して、GitHub Pages に置きます。

- 定義: https://hawk-takaki-takemura.github.io/onyx-filters/v1/manifest.json
- 変換に失敗したとき・安全確認に通らなかったときは何も公開せず、前回の定義がそのまま配られます。

## 取り込み元

| リスト | ライセンス | 用途 |
|---|---|---|
| Onyx 独自ルール ([rules/onyx.txt](rules/onyx.txt)) | GPL-3.0-or-later | アプリ同梱分と日本向けの補正 |
| [AdGuard Japanese filter](https://github.com/AdguardTeam/AdguardFilters) | GPL-3.0 | 日本のサイト |
| [Japanese Filter Plus](https://github.com/Yuki2718/adblock2) (Yuki2718) | GPL-3.0 | 日本のサイト |
| [AdGuard Mobile Ads filter](https://github.com/AdguardTeam/AdguardFilters) | GPL-3.0 | スマートフォン向けの広告 |
| [EasyList](https://easylist.to/) | GPL-3.0 / CC BY-SA 3.0 | 広告（世界） |
| [EasyPrivacy](https://easylist.to/) | GPL-3.0 / CC BY-SA 3.0 | 追跡（世界） |

各リストの著作権はそれぞれの作者にあります。変換した定義は GPL-3.0-or-later で配布します。

## 変換のきまり

- Safari で表せない書き方（正規表現、`$redirect`、`$popup`、スクリプトレット、拡張 CSS など）は捨てます。
- ネットワークのルールは Safari の動的ルールの上限（30,000）に収めるため 28,000 件までにします。
  残す順番は、Onyx 独自・日本向け → 例外 → `$important` → どのサイトにも効くパス →
  ホストに結びついたルール（[Cisco Umbrella の人気順](https://s3-us-west-1.amazonaws.com/umbrella-static/index.html)、`.jp` を優遇）です。
- 要素の非表示は、どのサイトにも効く「汎用」と、ドメインごとの「個別」に分けます。
  個別はドメインの FNV-1a ハッシュで 256 個に分け、アプリはページのドメインに当たる分だけを読みます。
- 公開の前に [src/validate.mjs](src/validate.mjs) で確かめます: 主要な広告配信が止まること、
  Google・Apple・Yahoo! JAPAN・銀行などのページを止めないこと、ページの骨格を隠さないこと、
  前回から件数が 4 割を超えて減っていないこと。

## 出力 (v1)

- `v1/manifest.json` — 版 (`YYYYMMDDHH`, UTC)、各ファイルの SHA-256、件数、取り込み元
- `v1/network.json` — `[flags, urlFilter, types, initiatorDomains?, excludedInitiatorDomains?]` の並び（優先度の高い順）
  - flags: 1 例外, 2 important, 4 大文字小文字を区別, 8 第三者, 16 自サイト
  - types: [src/parse.mjs](src/parse.mjs) の `TYPES` のビット。0 は指定なし（main_frame 以外すべて）
- `v1/cosmetic.json` — `generic`（汎用のセレクタ）、`entity`（`example.*`）、`buckets`（`"00"`〜`"ff"` → ドメイン → `{h, x, g, c}`）
  - h: 隠すセレクタ, x: 隠さない例外, g: 汎用を使わない, c: 非表示を何もしない

## 手元で

```sh
npm test
curl -LO https://s3-us-west-1.amazonaws.com/umbrella-static/top-1m.csv.zip && unzip top-1m.csv.zip
node src/build.mjs --out public --rank top-1m.csv
```

`rules/onyx.txt` を直して main に push すると、その場で作り直して公開します。
