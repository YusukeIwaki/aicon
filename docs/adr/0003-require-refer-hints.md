# ADR-0003: `REQUIRE <cmd> -- <コメント>`（追加仕様）

- 状態: 採用（Phase 1）。仕様書 v0.1 の §04 への追加。
- 日付: 2026-12-05

## 背景

`REQUIRE gh` のように入手元が明らかなツールはコマンド名だけで足りるが、
社内ツール等は不足時に「どこを見ればよいか」が分からない。aicon を呼ぶ
AI エージェントが参照先を読んで自主的にセットアップ等のリカバリを
できるよう、参照先を宣言できるようにする。

## 決定

- 文法: `REQUIRE <cmd> -- <コメント...>`。単独の `--` 以降は自由文の
  コメントとして行末までそのまま保持する（`-- refer <url>`、
  `-- refer: <url>`、`-- internal tool for my org: <url>` 等。aicon は
  コメント内容を解釈しない）。空のコメントと重複したコマンド宣言は
  行番号付きエラー。
- チェック位置: `validate` はネットワーク・実行なしのため存在チェックを
  しない（構文のみ）。実チェックは `setup` 完了時・`run`/`exec` の事前確認・
  `doctor NAME` で行い、不足時は終了コード 5 で失敗する（ランタイムは
  起動しない）。setup の PATH 追加分を含めて判定するので、RUN で導入した
  ローカル `bin/` のツールも要件を満たせる。
- 出力先: 通常（text）では標準出力へ次の2行を出す。エラー文自体は
  stderr に出すため、stdout を読む呼び出し側エージェントが参照先を
  そのまま取得できる。

  ```
  require: mycli not found
  hint: internal tool for accessing my org: https://github.com/myorg/mycli
  ```

- `--output jsonl` では stdout を JSON のみとする契約（§12）を守り、
  `request.failed` イベントの `hints[].hint` に格納する。
- aicon はリカバリ（インストール等）を実行しない。出力のみ行い、
  セットアップ判断は呼び出し側エージェント/人間に委ねる。
