# ADR-0002: パッケージ digest・ロック・trust 承認

- 状態: 採用（Phase 1）
- 日付: 2026-12-05

## パッケージ digest

`sha256:` + SHA-256（次の正規化ツリー表現）。パッケージ内ファイル
（`.git` を除く）を POSIX 相対パスでソートし、各ファイルについて
`<path>\0<mode>\0<sha256hex(content)>\n` を連結してハッシュする。
`mode` は実行ビットがあれば `x`、なければ `-`。symlink は拒否する。

- Git ソースは ref を commit SHA に解決して checkout し、subdir のみを取る。
- キャッシュは `~/.aicon/packages/sha256/<hex>/` に atomic rename で入れる。
  利用前に digest を再計算して改ざんを検知する。
- `aicon.lock.json` / 別名には秘密・ローカル絶対パス・取得時刻を入れない。

## trust 承認

承認の対象は「構成 digest」= パッケージ digest + 解決済み Skill +
プロジェクト補足指示の内容 + MCP 定義 + ENV/SECRET 名 + RUN + engine/model
のハッシュ。いずれかが変われば再承認が必要になる。

- `pull` / `install` は取得と検証のみで、コードを実行しない。
- `setup` は承認後に専用ステージで RUN を実行し、業務秘密を渡さない。
- 子環境は許可リスト（PATH/HOME/端末/locale/既存CLI認証に必要な変数）+
  宣言された ENV/SECRET のみ。秘密の値はイベント・履歴・エラーでマスクする。

## 制限

承認・ロックはリスク低減策であり OS レベルの隔離ではない。ホスト上で動く
エージェント・RUN・MCP は利用者の権限でコードを実行し得る。
