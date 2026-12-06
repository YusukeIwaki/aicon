# ADR-0005: Muse アダプターと上限・エラー契約

- 状態: 採用（Phase 1 追加）
- 日付: 2026-12-06
- 確認したバージョン: Muse Code 1.4.25（`muse exec --help`、`muse schema`、実機 `--json` 実行）

## アダプター

- `FROM muse:default` / `FROM muse:<model-id>` を追加した。
- 対話: `muse [--model X] [--workspace CWD] [PROMPT]`（stdio 継承）。
- 非対話: `muse exec --json --prompt-file <一時領域のファイル> --workspace CWD`。
  結合プロンプトを argv でなくファイルで渡す。最終回答は MSP レコードの
  `run.terminal.*` payload（`{terminal, text, reason}`）から取る。
- MCP はサーバ単位の `-c mcpServers.<name>.command/args/url` で実行時のみ
  注入する（全体マップ代入は muse が拒否する）。ユーザー設定は書き換えない。
- `--trust-workspace` や `--yolo` 等は自動指定しない。ワークスペースの
  ルール/Skills/`.mcp.json` の信頼は利用者自身の muse 設定に従う。
- 認証は `~/.config/muse` の保存済みログイン（HOME/XDG は許可リスト内）。

## モデル検証

未知のモデル ID は muse 側で黙って受理されるため、起動前に
`muse exec --list-models` で照合し、未知なら明示エラーにする
（無断フォールバック禁止、R04）。一覧取得自体に失敗した場合は
検証をスキップして muse 側の判断に委ねる。

## 上限・エラーの契約（`muse schema` が一次資料）

- `TurnTerminal` は completed / failed / cancelled。
- 失敗は `TurnError {kind, message, retryable, quota?}` で、課金・上限は
  `quota`（QuotaDetail `{limitKind, resetsAtMs}`）の有無が型付きの判定材料。
  ただし `muse exec --json` のレコードには TurnError は含まれず、
  `run.terminal.failed` の `reason` 文字列だけが届く（実機確認済み）。
- したがって exec 経由では terminal failed/cancelled の reason を
  そのままエラー理由として扱い、結果テキストにしない。終了コードは
  failed 時 1、設定キー不正などの実行前拒否は 2（stderr のみ）。
- 上限状態の実アカウントがないため、quota の実再現は未実施。
  スキーマに基づく形状を fake CLI で再現した回帰テストで検証する。
