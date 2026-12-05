# ADR-0001: TypeScript + Bun と2つの配布形式

- 状態: 採用（Phase 1）
- 日付: 2026-12-05

## 決定

- 実装言語は TypeScript、ランタイム/テスト/ビルドは Bun。最小 Bun は 1.2.0
  （`package.json` の `engines.bun`）。CI は Bun バージョンを固定する。
- CLI エントリーポイントは `src/cli.ts`（`#!/usr/bin/env bun`）。
- 配布は (1) npm パッケージ（`bunx aicon` / `bun install -g aicon`、要Bun）と
  (2) `bun build --compile` の単体バイナリの2形式。両形式で同一のコマンド・
  終了コード・イベント契約を使う。
- 単体バイナリは `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`
  でビルドし、作業ディレクトリの `.env` / `bunfig.toml` を自動読込しない。
- 型検査は `bun run typecheck`（`tsc --noEmit`）をビルドと別に行う。
  import は `.ts` 拡張子付きとし `allowImportingTsExtensions` を有効にする。
- 依存は devDependency（typescript, @types/bun）のみ。YAML は aicon.yml の
  固定スキーマ専用の最小パーサーを実装し、未知キーをエラーにする。
- Phase 1 の対象は macOS / Linux。
