# onyx-filters

Safari 機能拡張 **Onyx** が毎日読み込む広告ブロックの定義を作るリポジトリです。

GitHub Actions が毎日 03:00 (JST) に取り込み元のリストを取得し、Safari の
`declarativeNetRequest` と要素の非表示で使える形に変換して、GitHub Pages に置きます。

- 定義: https://hawk-takaki-takemura.github.io/onyx-filters/v1/manifest.json
- 変換に失敗したとき・安全確認に通らなかったときは何も公開せず、前回の定義がそのまま配られます。
- 基本の定義のほかに、利用者がアプリで選んだときだけ読む「分類」（ソーシャルボタン・危険なサイト・成人向け広告）があります。

## 取り込み元

| リスト | ライセンス | 用途 |
|---|---|---|
| Onyx 独自ルール ([rules/onyx.txt](rules/onyx.txt)) | GPL-3.0-or-later | アプリ同梱分と日本向けの補正 |
| [AdGuard Japanese filter](https://github.com/AdguardTeam/AdguardFilters) | GPL-3.0 | 日本のサイト |
| [Japanese Filter Plus](https://github.com/Yuki2718/adblock2) (Yuki2718) | GPL-3.0 | 日本のサイト |
| [AdGuard Mobile Ads filter](https://github.com/AdguardTeam/AdguardFilters) | GPL-3.0 | スマートフォン向けの広告 |
| [NoCoin Filter List](https://github.com/hoshsadiq/adblock-nocoin-list) | MIT | ブラウザでの仮想通貨の採掘 |
| [EasyList](https://easylist.to/) | GPL-3.0 / CC BY-SA 3.0 | 広告（世界） |
| [EasyPrivacy](https://easylist.to/) | GPL-3.0 / CC BY-SA 3.0 | 追跡（世界） |

各リストの著作権はそれぞれの作者にあります。変換した定義は GPL-3.0-or-later で配布します。
再配布を禁じているリストや、非商用に限るライセンスのリストは取り込みません。

## 分類

基本の定義に足して、利用者がアプリで入れたときだけ読む別のファイルです。取り込み元は
[sources.json](sources.json) の `categories` にあります。

| 分類 | 内容 | ネットワークの上限 | 取り込み元 | ライセンス |
|---|---|---|---|---|
| `social` ソーシャルボタン | 共有・いいねのボタンや SNS の埋め込みを隠す（ほとんどが非表示） | 3,000 | [Fanboy's Social Blocking List](https://easylist.to/)<br>[AdGuard Social Media filter](https://github.com/AdguardTeam/AdguardFilters) | GPL-3.0 / CC BY-SA 3.0<br>GPL-3.0 |
| `security` 危険なサイト | マルウェアの配布や、アドウェア・パスワードを盗むなどの危険があるサイトを、ページごと止める | 4,000 | [Malicious URL Blocklist](https://gitlab.com/malware-filter/urlhaus-filter)（[URLhaus](https://urlhaus.abuse.ch/) のいま動いているドメイン）<br>[uBlock filters – Badware risks](https://github.com/uBlockOrigin/uAssets)（任意） | CC0（URLhaus）/ MIT<br>GPL-3.0 |
| `adult` 成人向け広告 | EasyList の成人向けの部分。基本の定義では予算で削られる分を確実に入れる | 3,000 | [EasyList](https://github.com/easylist/easylist/tree/master/easylist_adult) の `easylist_adult/`（ポップアップ用のファイルは Safari で表せないので除く） | GPL-3.0 / CC BY-SA 3.0 |

- 並べ方と上限での削り方は基本の定義と同じです（人気順の表も使います）。
- 基本の定義とまったく同じルール（flags・urlFilter・種類・ドメインが同じ）は入れません。Safari の 30,000 件の枠を無駄にしないためです。
  非表示も、基本の定義にある汎用セレクタと、同じドメインの同じセレクタは入れません。分類は基本の定義と一緒に読まれる前提です。
- `security` のルールはすべて、ページそのもの（`main_frame`）も含むすべての種類を止めます。ページを止めるルールはホストに結びついたものだけです
  （`||name.` のような TLD を問わない書き方や、正規表現・`$to=` などは捨てます）。非表示は作りません。
  URLhaus を先に入れ、残りの枠に Badware risks を人気順で入れます。Badware risks が取れないときは URLhaus だけで作ります。
- フィッシングを専門に集めたリストは、商用での再配布をはっきり認めているものが見つからないので、いまは入れていません。
- 分類の取り込み元が取れないとき・確かめに通らないときは、build を止めずに、その分類だけ前回の分をそのまま配ります
  （前回のファイルは gh-pages から戻したものが残っています）。前回の分がなければ、その分類は今回は載せません。

## 変換のきまり

- Safari で表せない書き方（正規表現、`$redirect`、`$popup`、スクリプトレット、拡張 CSS など）は捨てます。
- ネットワークのルールは Safari の動的ルールの上限（30,000）に収めるため 28,000 件までにします。
  残す順番は、Onyx 独自・日本向け → 例外 → `$important` → どのサイトにも効くパス →
  ホストに結びついたルール（[Cisco Umbrella の人気順](https://s3-us-west-1.amazonaws.com/umbrella-static/index.html)、`.jp` を優遇）です。
- 要素の非表示は、どのサイトにも効く「汎用」と、ドメインごとの「個別」に分けます。
  個別はドメインの FNV-1a ハッシュで 256 個に分け、アプリはページのドメインに当たる分だけを読みます。
- `$document`（ページそのものを止める）のルールは、基本の定義には入れません。分類では、ホストに結びついたものだけ残します。
- 公開の前に [src/validate.mjs](src/validate.mjs) で確かめます: 主要な広告配信が止まること、
  Google・Apple・Yahoo! JAPAN・銀行などのページを止めないこと、ページの骨格を隠さないこと、
  前回から件数が 4 割を超えて減っていないこと。
- 分類は、主要な広告配信が止まるかは見ずに、残りを同じように確かめます（止めてはいけないページそのものを止めないことも）。
  件数の下限は分類ごとに `min` で決めます（いまの件数のおよそ 3 分の 1）。
  4 割の減少は、合計と取り込み元ごと（上限で削る前の件数）の両方で見ます。前回あった任意の取り込み元が取れないときは、合計では見ません。

## 出力 (v1)

- `v1/manifest.json` — 版 (`YYYYMMDDHH`, UTC)、各ファイルの SHA-256、件数、取り込み元、分類
- `v1/network.json` — `[flags, urlFilter, types, initiatorDomains?, excludedInitiatorDomains?]` の並び（優先度の高い順）
  - flags: 1 例外, 2 important, 4 大文字小文字を区別, 8 第三者, 16 自サイト
  - types: [src/parse.mjs](src/parse.mjs) の `TYPES` のビット。0 は指定なし（main_frame 以外すべて）
    - 0 sub_frame, 1 stylesheet, 2 script, 3 image, 4 font, 5 object, 6 xmlhttprequest, 7 ping, 8 media, 9 websocket, 10 other, **11 main_frame**
    - ビット 11（main_frame）は分類のファイルにだけ出ます（`security` はすべて 4095 = main_frame を含むすべて）。`network.json` には出ません。
- `v1/cosmetic.json` — `generic`（汎用のセレクタ）、`entity`（`example.*`）、`buckets`（`"00"`〜`"ff"` → ドメイン → `{h, x, g, c}`）
  - h: 隠すセレクタ, x: 隠さない例外, g: 汎用を使わない, c: 非表示を何もしない
- `v1/<分類>-network.json`, `v1/<分類>-cosmetic.json` — 分類のファイル。形は `network.json`・`cosmetic.json` と同じです。
  中身のない方は作りません（`security` と `adult` はネットワークだけ）。
- manifest の `categories` — 分類ごとに次の形です。`files` と同じく SHA-256 を確かめてから使います。

  ```json
  "categories": {
    "social": {
      "title": "ソーシャルボタン",
      "version": "2026121818",
      "network":  { "path": "social-network.json",  "sha256": "…", "bytes": 58490 },
      "cosmetic": { "path": "social-cosmetic.json", "sha256": "…", "bytes": 1463551 },
      "counts": { "network": 1244, "generic": 10534, "domains": 19222 },
      "sources": [{ "id": "fanboy-social", "title": "…", "homepage": "…", "license": "…", "ok": true, "version": "…", "rules": 13889 }]
    }
  }
  ```

  `version` はその分類のファイルを最後に作った版です（前回の分を残したときは古いまま）。
  `sources[].rules` はその取り込み元から読めたルールの数（上限で削る前。取り込み元ごとの減少の確認に使う）です。
  分類のファイルが 1 つでも変われば、manifest 全体の `version` も変わります。

## 手元で

```sh
npm test
curl -LO https://s3-us-west-1.amazonaws.com/umbrella-static/top-1m.csv.zip && unzip top-1m.csv.zip
node src/build.mjs --out public --rank top-1m.csv
```

`rules/onyx.txt` を直して main に push すると、その場で作り直して公開します。
