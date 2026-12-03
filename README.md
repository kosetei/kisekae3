# kisekae3 — 実物写真ベースの着せ替えアプリ

キャラと服の画像を組み合わせ、初回はComfyUIで画像を生成し、生成済みなら表示するアプリです。

## 実行

```
npm start        # サーバーを起動。server.js と依存モジュールの変更時は自動再起動
#                # → http://localhost:3000
npm run start:no-watch # watchなしでサーバーを起動
#                # → http://localhost:3000
npm run thumbs   # 既存の画像のサムネイルと画面画像をまとめて作る（任意）
```

VS Codeでは「タスク: タスクの実行」から「サーバー起動 (watchあり)」または「サーバー起動 (watchなし)」を選べます。

画面ファイルの変更はサーバー再起動なしで反映されます。ブラウザーを再読み込みしてください（`index.html` は毎回再検証し、JS/CSS の URL にバージョンが付くので、通常の再読み込みで新しいファイルを取ります）。

LAN内の別端末からは、起動時に表示される `kisekae3 network` のURLへ接続してください。
Windowsファイアウォールで許可を求められた場合は、プライベートネットワークでのアクセスを許可してください。
このアプリには認証がないため、インターネットへ直接公開しないでください。

依存パッケージなし（Node 18+ の標準機能のみ）。

## 配信（gzip・キャッシュ・最初の画面）

低速回線でも最初の UI を早く出すため、次のように配信します（追加の npm パッケージは使いません。圧縮は Node の `zlib` です）。

- HTML / JS / CSS / JSON は、`Accept-Encoding` に `gzip` があれば圧縮して送ります（`Vary: Accept-Encoding`）。すでに圧縮されている画像や WebP、`/thumb/`、`/display/`、ごく小さい応答（256 バイト未満）は圧縮しません
- `index.html` は `Cache-Control: no-cache` です。中の JS/CSS には `?v=<mtime>-<size>` を付けます。この値が今のファイルと一致するときだけ長期キャッシュ（`max-age` 1 年、`immutable`）にします。`?v` が無い、または一致しない要求は `no-cache` と ETag で再検証します。こうすると、デプロイ後に古い JS が残りにくく、再訪では JS/CSS を再ダウンロードしなくて済みます
- JS/CSS には ETag と `Last-Modified` が付き、条件付きリクエストには 304 を返します
- `GET /api/catalog` も `no-cache` です。ETag はカタログの fingerprint（ディレクトリの mtime と、キャラ・服画像の mtime）から作り、変わっていなければ 304 を返します（本文の作り直しはしません）。未生成の服の空配列は JSON から省きます。カタログ内の画像 URL には `?v=<mtime>-<size>` が付きます。同じ名前のファイルを差し替えたときは、この値が変わるので再読み込みですぐ新しい画像が出ます
- `/store/` のフルサイズ画像と、成功した `/thumb/`・`/display/` の縮小画像は、カタログの `?v=<mtime>-<size>` が今の元画像と一致するときだけ長期キャッシュ（`private, max-age` 1 年、`immutable`）します。`?v=` が無い、または一致しないときは `max-age` を付けず、ETag と Last-Modified で 304 を返します。`/thumb/`・`/display/` の `?v=` 判定は WebP ではなく元画像のバージョンです。変換失敗で元画像を返すときだけ `no-store` です。画像は圧縮しません。`/store/` の `Range` 要求には 206 で部分を返します
- 画面では、スクリプト到着後すぐにナビとスケルトンを出します。`/api/catalog`・`/api/config`・`/api/prompt-settings` は並列に取り、一覧はカタログが届いた時点で描画します（プロンプト設定はキャラ画面で使います）。スクリプトタグには `defer` を付けてあり、実行順は HTML に書いた順です

## データ構成（すべてフォルダの中身から自動でカタログ化）

```
store/
  characters/<charId>.(png|jpg|jpeg|webp|gif|svg|heic|heif)        ← キャラ（後から追加すれば候補に出る）
  characters/<charId>/icon.(png|jpg|jpeg|webp|gif|svg|heic|heif)   ← 従来のフォルダ形式も利用可能
  clothes/<dressId>.<ext>                                 ← 服（後から追加すれば候補に出る）
  generated/<charId>/<dressId>.<ext>                     ← 既存の生成結果（手動生成済み分もここ）
  generated/<charId>/<dressId>__<日時>-<ID>.<ext>         ← 再生成したバージョン
  thumbs/<同じ相対パス>.<ext>.webp                        ← 一覧・小さな表示用の縮小 WebP（初回アクセス時に作成）
```

- キャラ名/服名はファイル名（拡張子を除く部分）がそのまま使われます。
- 既存の `images/` は参考用としてアプリからは読みません（data.js は削除済み）。

## 動作

キャラ一覧・服一覧・着せ替え画面ではフォルダをアイコンと名前で先頭に並べ、クリックすると中身を表示します。整理画面でフォルダを開くと、フォルダ名を変更できます。初期表示では「未分類」を開きます。整理画面も同じフォルダ表示で、画像または画像左上のチェックボックスをクリックして複数選択できます。選択項目のつまみを目的のフォルダアイコンへドラッグするとまとめて振り分けられます。「フォルダを作成」で新しいグループを追加できます。フォルダ分けはアプリ内の表示分類で、画像ファイル自体は移動しません。情報は `store/catalog-metadata.json` に保存されます。ページ上部の「キャラ・服を追加」（`#/upload`）から画像を選んで追加でき、IDは既存と重複しない `charaN` / `dN` を自動で割り当てます。複数画像を選択すると一括追加し、個別の失敗があっても残りは続けて追加します。PNG / JPEG / WebP / GIF / HEIC / HEIF（1枚8 MB以下）を受け付けます。HEIF画像は変換せずに保存し、ComfyUIへそのまま送信します。

服の編集で複数画像を選択し「選択した服をバリエーションとしてまとめる」と、着せ替え画面では1着として表示されます。選択した服の画像バリエーションを解除することもできます。バリエーションをまとめた服を選ぶと、生成に使う画像をサムネイルから選択できます。選択画像は生成・再生成に使われ、生成履歴と服用プロンプトは同じ服として共有されます。生成画像は使用した服画像のIDで記録されるため、バリエーション化前の既存履歴は統合後も表示され、解除後は元の服画像ごとの履歴に戻ります。

キャラ選択画面では、フォルダ内のキャラを登録順・生成数が多い順・最近生成した順に並べ替えられます。初期表示は生成数が多い順です。キャラは最初に30件を表示し、一番下に近づくと（600px 手前から先読み）30件ずつ追加で読み込みます（キーボード操作用に「さらに表示」ボタンもあります）。フォルダ一覧の最後の「ランダム」を選ぶと、全キャラを一度シャッフルした順に同じく30件ずつ表示します。再度選ぶとシャッフルし直します。キャラ詳細から戻ると、最後に開いたキャラの位置まで読み込んでスクロールします。読み込み件数・ランダム順はタブを再読み込みしても残ります。キャラ詳細を開いたまま再読み込みしても、戻ったときにそのキャラの位置へスクロールします（一覧に戻ったあとの再読み込みでは位置は復元しません）。並び替え・画像表示・フォルダを変えると先頭の30件から表示し直します。サムネイルは「余白なし」または「全体を表示」から選べ、初期表示は全体表示です。設定はブラウザーに保存されます。一覧の右上にある「スライドショー」をオンにすると、画面に見えているキャラからおよそ 5 秒に 1 人を選んで、そのキャラの別画像（元画像と生成済み）へゆっくり（約 1.5 秒）フェードで切り替えます。最近切り替えたキャラは約 20 秒間選びません。次の画像は読み込みが終わってから表示します。キャッシュ済みで load イベントが来ないときも、画像の complete を見て切り替えます（キャラ画面の大きい画像も同じです）。今の画像と次の画像が同じファイルかどうかは、URL の `?v=` や絶対 URL の差を無視して判定します。選択はブラウザーに保存され、初期状態はオンです（OS で動きを減らす設定がオンならオフ）。省データや 2G 相当の回線では止め、3G では間隔を約 15 秒に伸ばします（回線情報は Android の Chrome などでは使えますが、iPhone の Safari では使えないため、その場合は通常の間隔です）。別のタブに移っているあいだは止まります。一覧・スライドショー・服一覧・整理画面の小さい画像、それにキャラ画面の服・バリエーション・生成履歴の小さい画像は、長辺およそ 400px の WebP サムネイル（`/thumb/...`）を使います。キャラ画面の大きいメイン画像と次の服の先読みは、長辺 1600px 上限の WebP（`/display/...`。quality 85。生成画像のような 1600px 以下のものは原生サイズのまま再圧縮し、約 7 分の 1 のサイズになります）を使います。元画像（フルサイズ `/store/...`）はブラウザーには配信せず、生成の入力として server 側で残します。一覧のサムネイルは `data-src` 化され、画面の 600px 手前から上から順に読み込みます（ダウンロードの並列数はブラウザー任せ。画像が小さいため回線速度で枠を絞るキューは必要ありません）。サムネイルと画面画像は初めて要求されたときに ffmpeg で作り、`store/thumbs/` に変種ごとにキャッシュします（`...webp` と `...@display.webp`）。元画像の方が新しければ作り直します。ffmpeg が無い、または変換に失敗したときは元画像を返します。新しく保存した画像は、保存のタイミングでも裏で作ります。全部を先に作りたいときは `npm run thumbs` を使えます（起動時には走りません）。

服の一覧ページとキャラ画面の服グリッドには「並び替え」があります: 登録順（既定。フォルダ内の ID 順）/ 生成回数が多い順 / 生成回数が少ない順 / ランダム順。生成回数は、その服を使って作られた生成画像の枚数を全キャラ分合計したものです（同じ回数なら登録順）。選んだ並びはブラウザーに保存されます。ランダム順は選んだときに 1 回シャッフルし、ページを開いているあいだはその順を保ちます。「シャッフル」で並べ直せます。件数は「全N回」と小さく表示します。

キャラ画面の服一覧には「表示する服」の切り替えがあります: 自動 / すべて / 生成済みだけ / 未生成だけ。選択はブラウザーに保存され、初期表示は「自動」です。「自動」はヘッダーの状態確認（アクセス時と画面遷移時）の結果を使い、ComfyUI が応答すれば（`GENERATOR=mock` を含む）すべて、応答しなければ生成済みだけを表示し、「自動: ComfyUI 応答なし → 生成済みだけ（2件）」のように理由を表示します。確認が終わるまで（または状態の取得に失敗したとき）は前回の状態（ブラウザーに保存）で「（前回の状態）」と添えて表示し、前回の状態がなければすべてを表示します。ほかの値を選んだ場合は、「自動」を選び直すまでその選択を使います。ComfyUI が応答しないときは「この服を生成」「未生成を一括生成」「選択中を再生成」を理由つきで無効にします。生成済み画像の表示・履歴・バージョン切り替えはそのまま使えます。件数（表示件数・フォルダ内件数・生成済み件数）も同じ行に表示します。選択中の服は条件に当てはまらない場合でも一覧に残し、ステージの表示とズレないようにします。この表示条件欄は、縦画面では服グリッドの下（フォルダの下）に回し、画像と服の選択肢を近づけます。横向きのサイドバーレイアウトでは上部に残します。

キャラ一覧 → キャラ画面 → 服を選ぶと:

1. `store/generated/<char>/<dress>` にファイルがあればそれを表示
2. なければ生成設定が開きます。プロンプトを確認・選択・編集して「この服を生成」を押すか、選択中の服をもう一度クリック（タップ）すると生成します（「未生成を一括生成」は従来どおり未生成の服を続けて生成します）。UIは4秒ごとに再スキャンするので、手動で画像を置いても次回リフレッシュで「生成済み」になります。
3. プロンプトは「キャラ調整用」と「服の」プロンプトに分けて保存できます。キャラ向けの入力は初期状態では空欄で、保存済み・最後の生成・プリセットを選択するか入力した場合にだけ生成へ追加されます。服向けの入力は服ごとに保存して他のキャラに再利用しにくくなります。生成時には両方を結合して送信し、履歴には結合したプロンプトと各入力欄の内容を別々に保存します。服欄ではデフォルトプロンプト・用途別プリセット・最後の生成プロンプト・保存済みプロンプト・共通の入力を引き継ぐ設定を選べます。デフォルトプロンプトを選ぶと、ワークフローの既定プロンプトを服欄へ戻せます。初回など再利用できる服プロンプトがない場合は、現在の入力を引き継ぎます。プリセットはキャラ用と服用を別々に保存し、それぞれの入力欄から選択します。以前の形式のプリセットは服用として扱います。未保存の編集が移動や切り替えで失われる場合は、そのキャラ用または服用に保存するか確認します。シード欄の「ランダム」ボタンで新しいシードに変更できます。生成済みの服は「選択中を再生成」で新しいバージョンを追加します。複数ある場合は画像下の選択欄から表示を切り替えられます。「生成画像を整理」では履歴を一覧し、画像ごとの「設定を見る」から生成時のキャラ用・服用プロンプト、シード・LoRA設定を個別に確認し、モーダル内のボタンで入力欄へ適用できます。今後の生成設定は `store/generated-metadata.json` に保存されます。分割対応前の画像は個別プロンプトが記録されていないため、結合済みプロンプトを服用欄に表示します。画像の「サムネ」ボタンで第一選択を変更でき、次回以降もその服の初期表示に使われます。

API:

- `GET /api/catalog` — キャラ・服・生成済みマップ。`Cache-Control: no-cache`。fingerprint 由来の ETag があり、未変更なら 304。未生成の服キーは省略
- `GET /thumb/<characters|clothes|generated>/...` — 一覧用の縮小 WebP（長辺 400px・quality 80）。カタログの `?v=` が元画像と一致すれば `private, max-age` 1 年・`immutable`。無い・不一致なら `max-age` なしで ETag と 304。変換失敗時は `no-store`
- `GET /display/<characters|clothes|generated>/...` — キャラ画面のメイン画像用の縮小 WebP（長辺 1600px・quality 85。小さい画像は原生サイズのまま再圧縮）。キャッシュは `store/thumbs/...@display.webp`。キャッシュ・`?v=`・304 の扱いは `/thumb/` と同じ
- `GET /store/...` — フルサイズ画像。カタログの `?v=` がファイルと一致すれば `private, max-age` 1 年・`immutable`。無い・不一致なら `max-age` なしで ETag と 304。カタログが返す URL には `?v=` が付く。ブラウザーには通常表示されず、生成の入力として server 側で使います
- `POST /api/catalog-group {type, group}` — キャラまたは服のフォルダを作成
- `PUT /api/catalog-group {type, group, newGroup}` — フォルダ名を変更
- `DELETE /api/catalog-group {type, group}` — フォルダを削除して中のアイテムを未分類へ移動
- `GET /api/config` — ワークフローJSONに設定された既定プロンプト
- `GET /api/prompt-settings` / `PUT /api/prompt-settings` — プロンプトプリセットとキャラごとの設定・服ごとの設定（`store/prompt-settings.json` に保存）
- `PUT /api/generated-selection {character, dress, file}` — その服の第一選択画像を保存（`store/generated-preferences.json`）
- `GET /api/generated-settings?character=...&dress=...&file=...` — 生成画像の結合プロンプトと個別入力、シードを取得
- `DELETE /api/generated-image {character, dress, file}` — 生成画像を削除
- `POST /api/upload {type, image, alias?}` — キャラまたは服画像を追加（IDは自動採番、`image` はBase64 data URL）
- `PUT /api/catalog-item {type, id, alias, group}` — カタログ項目の表示名とフォルダ名を保存
- `PUT /api/catalog-items {type, items: [{id, alias}], group}` — 複数項目を同じフォルダへ一括移動
- `PUT /api/clothing-variants {ids, outfitId}` — 複数の服画像を1着にまとめる（`outfitId` は選択した画像ID）、または `outfitId: null` でバリエーションを解除
- `POST /api/generate {character, dress, dressVariant, prompt, characterPrompt, dressPrompt, seed, force, disableLora}` — `dressVariant` は同じ服にまとめた画像のID（省略時は服の代表画像）。`characterPrompt` と `dressPrompt` を指定すると結合して生成し、履歴には各入力も個別に記録（`prompt` のみの従来リクエストも引き続き利用可能）。既存なら `{status:"existing"}`, なければ生成。`seed` は省略可能な0以上の安全な整数。`force: true` は既存結果を残したまま新しいバージョンを生成。`disableLora: true` はワークフロー内のLoRAローダーをバイパスして生成（省略時はワークフロー設定どおり）

## ComfyUI

ComfyUIを起動し、ワークフローが参照するモデルとカスタムノードをインストールしてください。
既定ではルートの `image_flux2_klein_image_edit_9b_distilled.json` を読み込みます。
ワークフロー内のサブグラフをComfyUI API形式に展開し、キャラ画像・服画像を入力して実行します。
生成画像は `store/generated/<char>/<dress>__<日時>-<ID>.png` に保存され、以前の画像も残ります。従来の `<dress>.<ext>` 形式の画像も引き続き表示されます。

- `COMFYUI_URL` — ComfyUI URL（既定値 `http://127.0.0.1:8188`）
- `SERVER_CHECK_PORT` — ComfyUI が動く PC の起動確認に使う TCP ポート（既定値 `3389` = RDP、数値でない場合は既定値に戻ります）。ヘッダーの状態表示で使用し、アクセス時と画面遷移時にのみ確認します
- `WOL_MAC` — ComfyUI が動く PC の MAC アドレス。設定すると、PC 停止中の表示の横に Wake on LAN の「起動」ボタンが出ます（ブロードキャストはルーターを越えないため、kisekae3 と同じサブネットセグメント上の PC のみに効果あり。`/api/wake` は認証なしで、同じ LAN 上のユーザーなら誰でも送信できます）。MAC は PC の有線 NIC（`powercfg /devicequery wake_armed` に出るもの。例: Realtek PCIe GbE）のものを指定してください。VPN・Wi-Fi などの仮想アダプタ（`00-FF-...` など）の MAC では起きません。BIOS / UEFI 側の Wake on LAN も有効にしておく必要があります
- `WOL_BROADCAST` — マジックパケットの送信先（既定値 `255.255.255.255`）
- `WOL_PORT` — マジックパケットの送信ポート（既定値 `9`）
- `PC_SLEEP_IDLE_MINUTES` — PC がアイドルでスリープするまでの分数（既定値 `60`。Windows の AC のスリープ設定に合わせる）。`0` にすると、ヘッダーのスリープまでの推定を出しません
- `KEEP_AWAKE_WINDOW_MINUTES` — スリープ防止スクリプト（`comfy-keep-awake.ps1`）が、最後の活動のあとスリープを止めておく分数（既定値 `5`）

ComfyUI が応答しているときは、ヘッダーに「💤 スリープまで最大約N分」と推定を表示します（スマホ幅では「💤最大約N分」）。Windows のアイドルタイマーは最後のユーザー入力（キーボード・マウス）から数え、スリープ防止スクリプトは保持している間スリープを止めるだけです。また、アプリの生成はユーザー入力として数えられません。そのため、表示は「最後の活動 + `PC_SLEEP_IDLE_MINUTES`」（保持時間のほうが長ければ保持時間）の**最大値**です。PC を操作していなければもっと早く、早ければ保持が切れたとき（最後の活動 + `KEEP_AWAKE_WINDOW_MINUTES`）に眠ることがあります（表示にカーソルを合わせると時刻が出ます）。PC を直接操作していればもっと遅くなります。RDP は接続しているだけではスリープを止めません。最後の活動には、ComfyUI の `/history` の最新の実行、このアプリで最後に生成した時刻、アプリから ComfyUI を起動・復帰させた時刻のうち、一番新しいものを使います。ComfyUI が生成中なら「生成中はスリープしません」と出します。ComfyUI への問い合わせ（`/queue` と `/history?max_items=1`）は状態確認（アクセス時と画面遷移時）のときだけで、表示はタブ内のタイマーで数え直すだけです。kisekae3 を再起動した直後で ComfyUI の履歴もないときは表示しません。
- `COMFYUI_WORKFLOW` — 別のワークフローJSONを使う場合のファイルパス
- `GENERATOR=mock` — ComfyUIを使わずプレースホルダー画像を生成する開発用モード

これらの環境変数は、プロジェクトルートの `.env` に記入すると `npm start` 時に自動で読み込まれます。
`.env.example` を参考に設定してください。`.env` はローカル設定としてGit管理されません。

ComfyUIへの接続確立は3秒でタイムアウトします。接続後の画像アップロードや生成完了待ちには、この制限は適用されません。
生成はComfyUIが完了するまで待機します。

ComfyUIが起動していない、モデルが不足している、またはワークフローに問題がある場合は、
画面に生成エラーが表示されます。

### ComfyUI のオンデマンド起動（任意）

`COMFYUI_START_TASK` を設定すると、ComfyUI が止まっているときにアプリから起動できます。ヘッダーに「ComfyUI を起動」ボタンが出るほか、停止中に生成ボタンを押すと「ComfyUI を起動しますか？」と確認します。起動が終わっても生成は自動では始まらないので、もう一度生成ボタンを押してください。

起動は `POST /api/comfyui/ensure` で、次の順に進みます。

1. ComfyUI の `/system_stats` が応答すれば何もしない
2. PC が応答しない（`SERVER_CHECK_PORT`）ときは Wake on LAN を送り、PC の起動を待つ（`WOL_MAC` が必要）。RDP を有効にしていない PC では、`SERVER_CHECK_PORT` を `22`（sshd）など PC の起動中に必ず開いているポートにしてください。開いていないと、PC が動いていても停止中と判断して起動タスクを実行しません
3. PC が起動していて ComfyUI が応答しないときは、`ssh <COMFYUI_SSH_USER>@<COMFYUI_URL のホスト> schtasks /Run /TN <COMFYUI_START_TASK>` でタスク スケジューラのタスクを実行する。`COMFYUI_KEEP_AWAKE_TASK` があれば、その直前にスリープ防止タスクも同じ方法で実行する（`/Run` を最低間隔のために送らないときも、スリープ防止タスクは専用の最低間隔で実行する）
4. `/system_stats` が応答するまで待つ

起動処理はサーバー側のジョブとして動き、API はすぐに返ります。進み具合は `GET /api/comfyui/ensure` で確認できます。起動処理中は `/api/server-status` が `starting: true` を返し、画面では「ComfyUI 起動中」と表示されます。服フィルタの「自動」は「生成済みだけ」になり、生成ボタンは無効になります。状態の確認は通常、アクセス時と画面遷移時だけです。ただし、そのタブで起動を始めたときだけは、起動が終わるまで5秒ごとに進み具合を確認します（3回続けて取得できなければ確認をやめます）。起動中はヘッダーに「⏱ 起動まであと約N秒」（スマホ幅では「⏱あと約N秒」）と予想を表示します。予想はサーバー側で、フェーズが変わるたびに決め打ちの値から計算し直します。WOL を送ったときは PC の起動分（`COMFYUI_ESTIMATE_WAKE_SEC`）だけです。PC が起きたあとは、ComfyUI がそのまま動いているかの確認（`COMFYUI_RESUME_GRACE_MS`）分を見ます。スリープ（S3）からならプロセスが残っているので、ここで終わります。休止（S4）からなどで実際に `/Run` を送ったときに、そこから ComfyUI の起動分（`COMFYUI_ESTIMATE_START_SEC`）を見積もります。計算した残り秒数は、進み具合と一緒に返す残り秒数を、次の確認まではタブ内で1秒ごとに数えます。予想を過ぎても終わっていなければ「まもなく起動します」と表示します。

- `COMFYUI_START_TASK` — 実行するタスク名（例: `start_comfy`）。未設定なら起動機能は無効です。英数字と `_ . -` のみ使えます
- `COMFYUI_SSH_USER` — PC へ SSH で接続するユーザー（例: `tatei`）。英数字と `_ . -` のみ使えます。接続先は常に `COMFYUI_URL` のホストです
- `AUTO_START` — `1` にすると、`/api/generate` は ComfyUI が止まっていれば起動を待ってから生成します（既定値 `0`。既定では画面の確認ダイアログを経由します）
- `COMFYUI_WAKE_TIMEOUT_MS` — WOL 後に PC の起動を待つ時間（既定値 `180000` = 180秒。休止状態からの復帰は時間がかかるため長めにしています）
- `COMFYUI_START_TIMEOUT_MS` — タスク実行後に ComfyUI の応答を待つ時間（既定値 `180000` = 180秒。モデルの読み込み時間を見込んでいます）
- `COMFYUI_POLL_INTERVAL_MS` — 待機中に確認する間隔（既定値 `5000`）
- `COMFYUI_RESUME_GRACE_MS` — WOL で PC が起動したあと、すでに動いている ComfyUI が応答するのを待つ時間（既定値 `15000`）。スリープからの復帰では ComfyUI がそのまま動いていることがあるため、二重起動を避けるために少し待ちます
- `COMFYUI_ESTIMATE_WAKE_SEC` / `COMFYUI_ESTIMATE_START_SEC` — 起動までの予想時間の表示に使う決め打ちの値（既定値 `60` / `75` 秒）。`COMFYUI_ESTIMATE_WAKE_SEC` は WOL から PC が起きるまで（未計測の仮の値）、`COMFYUI_ESTIMATE_START_SEC` は起動タスクから ComfyUI が応答するまで（実測 71 秒）です。待ち時間の上限（`*_TIMEOUT_MS`）とは別で、表示にだけ使います
- `COMFYUI_START_MIN_INTERVAL_MS` — `schtasks /Run` を送る最低間隔（既定値 `120000` = 2分）。送ろうとした時刻から数えるので、ssh が失敗した場合も間隔をあけます。間隔内にもう一度呼ばれたときは、起動コマンド（と VRAM の確認）を送らずに応答を待ちます
- `COMFYUI_VRAM_GUARD_MB` — 設定すると、起動前に `nvidia-smi` で GPU のメモリ使用量を確認し、この値（MB）を超えていれば起動を保留します。画面で確認すると、そのまま起動できます（`{"force": true}`）。確認結果は `COMFYUI_START_MIN_INTERVAL_MS` の間は使い回します。未設定なら確認しません
- `COMFYUI_KEEP_AWAKE_TASK` — スリープ防止タスクの名前（例: `keep_awake`）。英数字と `_ . -` のみ使えます。設定すると、ComfyUI の起動タスクを実行するときにこのタスクも実行します。画面から起動を要求したときは、ComfyUI がすでに動いていても実行します。2分（`COMFYUI_START_MIN_INTERVAL_MS`）に1回までで、失敗しても起動処理は失敗にせず、注意として表示します。未設定なら実行しません
- `COMFYUI_SSH_BIN` — 使う ssh コマンド（既定値 `ssh`。主にテスト用）

前提と注意:

- **タスクは対話セッションで動かす必要があります。** タスクは「ユーザーがログオンしているときのみ実行する（Interactive only）」で、ComfyUI を使うユーザーとして登録してください。サービス（システム）として実行すると、環境変数（home / cache）の違いでモデルや画像の読み込みに失敗します。そのユーザーがログオンしていないと、`/Run` は成功（SUCCESS）を返しても実際には何も起動せず、ComfyUI の応答待ちのタイムアウトとして現れます。スリープ・休止状態からの復帰ではログオンセッションが残るので動きます（休止状態からの復帰は時間がかかります）。再起動やシャットダウンのあとは、一度ログオンが必要です。
- **SSH は鍵認証で、パスワードなしで通る必要があります。** `BatchMode=yes`（パスワードを聞かない）と `ConnectTimeout=5` で実行します。raspi2 では、kisekae3 を動かすユーザー（`kisekae3.service` の `User=`）から `<COMFYUI_SSH_USER>@<host>` へ鍵認証で通る必要があります。サービスのユーザーが鍵を持っていなければ、そのユーザーの公開鍵を PC 側の `authorized_keys` に追加してください。そのユーザーで `ssh -o BatchMode=yes -o ConnectTimeout=5 <user>@<host> "schtasks /Query /TN <task>"` が通ることを確認してください。
- **起動タスク（`start_comfy.bat`）は、自分で二重起動を防ぐ必要があります。** ComfyUI が起動しているかは `/system_stats` だけで判断し、タスクの Status（Running）は使いません。`/Run` は待機中にも送る可能性があるので、bat の先頭で `netstat -ano | findstr ":8188" | findstr "LISTENING" >nul && exit /b 0` のように、すでに待ち受けていれば何もせずに終わるようにしてください。アプリ側でも、同時の起動要求は1つにまとめ、`/Run` は最低2分あけて送ります。
- タスク スケジューラの「タスクが既に実行中の場合に適用される規則」（MultipleInstancesPolicy）は、`start_comfy` も `keep_awake` も「新しいインスタンスを開始しない」をおすすめします。
- `start_comfy` の「タスクを停止するまでの時間」（既定 72 時間）が有効だと、72 時間たつと ComfyUI ごと止まります（アプリからは「ComfyUI 応答なし」に見え、次の起動要求で再度 `/Run` します）。長時間動かしたままにするなら、この設定を無効にしてください。
- スリープ防止タスクの登録例（管理者権限が必要）。スクリプト側にも単一インスタンスのガードを入れてください。

  ```
  schtasks /Create /TN keep_awake /TR "powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\tatei\comfy-keep-awake.ps1" /SC ONCE /ST 00:00 /RU tatei /RL LIMITED /F
  ```

  `schtasks` ではトリガーなし（On demand）で作れないため、`/SC ONCE` で登録して `/Run` で呼び出します。`/SC ONCE` には `/ST` が必要です。今日の 00:00 のようにすでに過ぎた時刻を指定するので「開始時刻が現在時刻より前のため実行されない可能性があります」という警告が出ますが、それで正しく、トリガーでは実行されず `/Run` でだけ動きます。
- タスク名・ユーザー・ホストは環境変数の固定値だけを使います。リクエストからは受け取らず、ssh はシェルを通さずに実行します。ただし、このアプリには認証がないため、同じ LAN 上のユーザーなら誰でも起動を要求できます。

### GPU 使用権（任意）

同じ GPU を strata（推論）と ComfyUI（画像生成）で同時に使わないため、生成の直前に Pi の受付から使用権を借ります。エンジン起動（`start_comfy`）だけでは借りません。優先はなく先着順で、相手の作業は途中で止めません。

- 読み込みと生成の直前に `POST <GPU_LEASE_URL>/acquire`（`holder` は `GPU_LEASE_HOLDER`、`kind` は `comfy`、`ttl_sec` は 180）
- 200 で返った token を使い、生成中は約 60 秒ごとに `POST /renew` します。一括生成のように連続する生成では、あいだで返さず 1 つの使用権を持ち続けます
- キューが空になってから数秒後に `POST /release` します。生成が失敗したときも返します
- 受付が 409 を返したときは、画面に「待ち」（いま誰が使っているか）を出して生成は始めません。自動ではやり直しません
- 受付に数秒で届かないとき（接続できない、接続タイムアウト）は、使用権なしで生成を進めます。その生成が終わり、ComfyUI のキューが空なら、使用権を返すときと同じ待ち（約 8 秒）のあとで `/free` を呼び、モデルを VRAM から外します。受付が戻ったあとの借りが、残ったモデルの VRAM で 409 になったときも、先に外してからもう一度借ります

- `GPU_LEASE_URL` — 受付の URL（既定値 `http://192.168.10.119:8091`）
- `GPU_LEASE_HOLDER` — 借りるときの名前（既定値 `kisekae3`）
- `GPU_LEASE_TIMEOUT_MS` — 受付への接続待ち（既定値 `4000`）

サムネイル（一覧・小さい服画像）と画面画像（キャラ画面のメイン画像）:

- `FFMPEG_PATH` — 縮小に使う ffmpeg のパス（既定値 `ffmpeg`）
- `THUMB_MAX_EDGE` — 一覧用サムネイルの長辺上限ピクセル。これより小さい画像は拡大しない（既定値 `400`）
- `THUMB_QUALITY` — 一覧用サムネイルの WebP quality（既定値 `80`）
- `DISPLAY_MAX_EDGE` — 画面画像の長辺上限ピクセル（既定値 `1600`）
- `DISPLAY_QUALITY` — 画面画像の WebP quality（既定値 `85`）
- `THUMB_TIMEOUT_MS` — 1 枚あたりの変換の上限（既定値 `30000`）
- `THUMB_CONCURRENCY` — 同時に動かす ffmpeg の数（既定値 `2`）

### PC のスリープ状態の取得・延長（任意）


`COMFYUI_SSH_USER` と `PC_SLEEP_SCRIPT` を設定すると、PC の実際のスリープまでの残り時間を取得し、画面から延長できます。表示は「💤 スリープまで約N分」で、カーソルを合わせると最終入力・設定値・スリープ防止の期限が出ます。`pcSleep` が取れないときは、これまでの ComfyUI 履歴からの推定（「最大約N分」）に戻ります。

延長は `powercfg /change` で設定を書き換えるのではなく、既存のスリープ防止タスク（`COMFYUI_KEEP_AWAKE_TASK`、既定 `keep_awake`）に `ES_SYSTEM_REQUIRED` を保持させます。設定は変えないので、延長した時間が過ぎれば元のスリープ設定に戻ります。

PC 側は `C:\Users\<COMFYUI_SSH_USER>\comfy-control\` にまとめます（ユーザーフォルダ直下を汚さないため）。

- `comfy-keep-awake.ps1` — スリープ防止の本体。`comfy-keep-awake.extend`（Unix 秒）が未来なら、その時刻まで保持する。状態を `comfy-keep-awake.status.json` に書く
- `comfy-sleep.ps1` — 状態取得と延長のヘルパー。`-Status` / `-ExtendMinutes N` / `-TaskName keep_awake`。出力は 1 行の JSON
- `comfy-keep-awake.log` / `comfy-keep-awake.lock` / `comfy-keep-awake.extend` / `comfy-keep-awake.status.json` — 実行時にこのフォルダへ作られる
- `start_comfy.bat` — ComfyUI の起動ランチャー。既存タスクの `/TR` はユーザーフォルダ直下の薄いランチャーを指したままでもよい（そのランチャーが `comfy-control\start_comfy.bat` を `call` する）

スリープ防止タスクの `/TR` は新しいパスに変更してください（`keep_awake` は `/RL LIMITED` なので、管理者でなくても変更できます）。

```
schtasks /Change /TN keep_awake /TR "powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\tatei\comfy-control\comfy-keep-awake.ps1"
```

`start_comfy` を `/RL HIGHEST` で登録している場合、`/TR` の変更には管理者権限が必要です。その場合はユーザーフォルダ直下の `start_comfy.bat` を薄いランチャーとして残し、実体を `comfy-control` に置いてください。

延長の流れ:

1. `POST /api/pc-sleep/extend` の `{"minutes": 60}` を受ける（0 は解除、1〜`PC_SLEEP_MAX_EXTEND_MINUTES` は延長）
2. ssh で `comfy-sleep.ps1 -ExtendMinutes 60` を実行する
3. ヘルパーが `comfy-keep-awake.extend` に「今 + 60 分」の Unix 秒を書く。すでに延長要求が出ていて、その時刻のほうが遅ければ、その時刻 + 60 分にする（延長しても短くはならない）
4. `schtasks /Run /TN keep_awake` でスリープ防止タスクを実行する（すでに動いていれば `IgnoreNew` で何もしない）
5. 動いている `comfy-keep-awake.ps1` が延長ファイルを読み、その時刻まで `ES_SYSTEM_REQUIRED` を保持する

`{"minutes": 0}` は解除です。延長ファイルを削除して `keep_awake` を再起動し、保持をやめて Windows のスリープ設定に任せます（ComfyUI が生成中なら、その間は保持を続けます）。作業が終わったときに使います。

`SetThreadExecutionState` はスレッド（セッション）に紐づくため、SSH（session 0）から直接は呼びません。必ず対話セッションで動く `keep_awake` タスク経由にしてください。PC にログオンしているユーザーがいないと、`/Run` は成功しても実際には保持されません。そのときは `loggedOn: false` としてエラーを返します。

API:

- `GET /api/pc-sleep` — 状態を取得する。`available`、`loggedOn`、`idleMinutes`、`timeoutMinutes`、`sleepDisabled`、`holdActive`、`holdUntil`、`sleepAt`、`remainingSec`、`basis`（`keep_awake` / `idle`）を返す
- `POST /api/pc-sleep/extend` — `{"minutes": 30}` で延長する。`target`、`taskRun` を返す。`{"minutes": 0}` は解除（OS のスリープ設定に任せる）
- `GET /api/server-status` — `pcSleep` を含む（PC が応答していて、`GENERATOR=mock` でないときだけ取得する）

設定:

- `PC_SLEEP_SCRIPT` — PC 側ヘルパーのパス（既定値 `C:/Users/<COMFYUI_SSH_USER>/comfy-control/comfy-sleep.ps1`）。ドライブ文字 + 英数字と `_ . / -` だけを使えます
- `PC_SLEEP_SSH_TIMEOUT_MS` — ssh のタイムアウト（既定値 `6000`）
- `PC_SLEEP_CACHE_MS` — 取得結果を使い回す時間（既定値 `5000`）
- `PC_SLEEP_MAX_EXTEND_MINUTES` — 1 回に延長できる上限（既定値 `1440`）

注意:

- アイドル時間は `quser` の IDLE TIME（分単位）を使います。`GetLastInputInfo` は切断した RDP セッションで何日も前の値を返すことがあるため使いません。分単位なので、残り時間は最大 1 分ほどずれます
- スリープから復帰した直後は、`quser` の IDLE TIME が復帰前のまま（何十分も操作していない扱い）になります。実際のアイドルタイマーは復帰から数え直されるため、Kernel-Power のイベント 107（復帰）と起動時刻のうち新しいほうをアイドルの起点にしています。このとき `idleStartBasis` は `resume` または `boot` になります
- `timeoutMinutes` は電源設定の AC のスリープ タイムアウト（`powercfg /query` の `STANDBYIDLE`）です。休止（`HIBERNATEIDLE`）は別です
- スリープまでの表示は、最後の入力（スリープから復帰した直後は復帰時刻）+ `timeoutMinutes` と、スリープ防止の期限のうち遅いほうです。他のアプリがスリープを止めていれば、さらに遅くなります
- このアプリには認証がないため、同じ LAN 上のユーザーなら誰でも延長できます（最大 1 日）。必要なら LAN の外に出さないでください
