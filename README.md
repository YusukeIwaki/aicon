# aicon

チームの仕事の進め方を、配布・再利用可能なエージェントとしてコード化する
ローカルファーストの CLI です。aicon 自体は状態を持たず、「どのランタイムの
上で、何を使って、どういう手続きで進めるか」を Dockerfile のように
宣言的にまとめる仕組みを提供します。推論やツール利用のループ自体は既存の
CLI エージェント（Codex / Claude Code / Muse）に委ねます。

- 対応 OS: macOS / Linux（Phase 1）
- 必要なもの: Bun >= 1.2.0（npm版利用時）、git、実行に使う CLI
  （`codex` / `claude` / `muse` のいずれか、既存ログインを再利用）

## インストール

```sh
# npm パッケージとして（Bun が必要）
bunx aicon --help
bun install -g aicon

# このリポジトリから単体バイナリを作る（Bun 同梱、ソースツリー不要）
bun run build
# macOS でローカルビルドの署名が無効な場合のみ
# codesign --force --sign - ./dist/aicon
./dist/aicon --help

# 開発時はそのまま
bun src/cli.ts --help
```

## Agent の書き方（Agentfile）

```dockerfile
VERSION 1
FROM codex:default          # codex:<model> | claude:<model> | muse:<model>。default は CLI の既定値
NAME attendance-checker
DESCRIPTION 工数管理システムの作業記録と勤怠記録の整合性チェック
REQUIRE git
REQUIRE gh
# 社内ツール等は -- の後に自由文で入手先を宣言できる（後述）
REQUIRE timetrack-cli -- refer https://github.com/myorg/timetrack-cli
ENV TIME_TRACKING_USERNAME   # 値ではなく変数名を宣言。秘密は SECRET
SECRET TIME_TRACKING_PASSWORD
SKILL skills/time-tracking-review
MCP playwright stdio ["npx", "-y", "@playwright/mcp@<pinned-version>"]
MCP atlassian http https://mcp.atlassian.com/v2/mcp
# MCP oyobidashi existing   # ランタイムCLI側で設定・ログイン済みのサーバを同名で参照
PROMPT ./instructions.md
```

他の Agent を実行中に呼び出す Team（Phase 2）では、子を
`AGENT <alias> <参照>` で宣言します（参照は `github:` / `git:` か、
パッケージ内に同梱した子パッケージへの相対パス）。子は解決時に
commit + digest で固定され、親の trust 承認がその正確な構成を覆います。
実行時は aicon 自身が MCP サーバとして子をツール公開し、呼び出しは
共有予算（深さ2・木全体16回・親の `--timeout` を共有）の範囲で逐次実行されます
（[ADR-0008](docs/adr/0008-phase2-team-design.md)、例: [examples/team-reviewer/](examples/team-reviewer/)）。

検証のみ（取得・実行なし）:

```sh
aicon validate ./attendance-checker
```

## 使い方

```sh
# 取得（検証とキャッシュのみ。コードは実行されない）
aicon pull github:example-org/agents//rails-reviewer@v1.2.0 --as rails-reviewer
aicon inspect rails-reviewer          # 定義・出所・REQUIRE・MCP を確認
aicon trust approve rails-reviewer    # この構成を承認
aicon doctor rails-reviewer           # 必要なツールが揃っているか確認（不足時はヒント表示）

# 任意のディレクトリで実行
cd ~/work/my-rails-app
aicon run rails-reviewer
git diff | aicon exec rails-reviewer --stdin --output text
aicon exec rails-reviewer --file ./proposal.md --output jsonl

# プロジェクト共有（aicon.yml + aicon.lock.json をコミット）
aicon install
aicon install --locked   # CI 等：ロックと不一致なら失敗し、更新しない
aicon run reviewer
```

プロジェクト定義（`aicon.yml`）:

```yaml
version: 1
agents:
  reviewer:
    from: github:example-org/agents//rails-reviewer@v1.2.0
    instruction: ./review-context.md   # 補足指示のみ。権限・ツールの上書きはできない
```

## `REQUIRE -- <コメント>` について

`REQUIRE gh` のように入手元が明らかなツールは名前だけで構いません。
社内ツールなど入手元が分からないものは、`--` の後に自由文のコメントを
書いて入手先や手順を宣言します（aicon はコメント内容を解釈しません）。

```dockerfile
REQUIRE mycli -- refer https://github.com/myorg/mycli
REQUIRE mycli -- internal tool for accessing my org: https://github.com/myorg/mycli
```

実行前チェックでコマンドが見つからないと終了コード 5 で失敗し、コメントが
**標準出力**へ出ます（`--output jsonl` のときは `request.failed`
イベントの `hints` に入ります）。

```
require: mycli not found
hint: internal tool for accessing my org: https://github.com/myorg/mycli
```

これにより、aicon を呼び出した AI エージェントが参照先を読んで、
自主的にセットアップする等のリカバリができます。aicon 自身は
リカバリを実行せず、出力のみを行います（ADR-0003）。

## 終了コード

| コード | 意味 |
|---|---|
| 0 | 正常終了 |
| 2 | 引数・構文・入力不正 |
| 3 | 依存取得、ロックまたはキャッシュの不整合 |
| 4 | 未承認、ポリシー違反 |
| 5 | 必要なツール・環境変数の不足 |
| 6 | ランタイム非対応、起動・実行失敗 |
| 7 | タイムアウト |
| 130 / 143 | SIGINT / SIGTERM |

## 脅威モデル（要約）

- パッケージ信頼と OS 隔離は別物です。ホストで動くエージェントや
  MCP は利用者の権限でコードを実行し得ます。承認・ロックは低減策です。
- `pull` / `install` は取得と検証のみです。コードが走るのは承認後の
  実行時だけです（aicon に setup 手順はありません）。
- 指定した CLI の承認・サンドボックスは無効化しません
  （危険系フラグを自動指定しません）。例外として Claude の非対話実行では、
  trust 承認済みの宣言済み MCP サーバのツールだけを実行許可します
  （[ADR-0007](docs/adr/0007-claude-mcp-tool-permission.md)）。
- 子プロセスの環境変数は許可リスト + 宣言された `ENV`/`SECRET` のみ。
  秘密の値はマニフェスト・argv・ロック・イベント・履歴に出ません
  （既知の値は出力時にマスクします）。
- 差分や文書などの入力資料は「資料」として分離して渡します。

状態は `~/.aicon`（環境変数 `AICON_HOME` で変更可）に置きます:
`aliases.json`、`packages/sha256/`（不変キャッシュ）、
`trust.json`、`sessions/<id>/meta.json`（本文なし）。

## ランタイム対応表（Phase 1 実装範囲）

| 能力 | Codex (0.172.0) | Claude Code (2.1.337) | Muse (1.4.25) |
|---|---|---|---|
| 対話 | `codex [PROMPT]`、stdio継承 | `claude [prompt]`、stdio継承 | `muse [PROMPT]`、stdio継承 |
| 非対話 | `codex exec --json` を正規化 | `claude -p --output-format json` を正規化 | `muse exec --json` の `run.terminal.*` を正規化 |
| 指示 | 結合プロンプト | `--append-system-prompt` + 入力は位置引数 | `--prompt-file`（結合プロンプト） |
| モデル | `-m` | `--model` | `--model`（起動前に `--list-models` で検証） |
| MCP | `-c mcp_servers.*` 上書き | `--mcp-config`（セッション一時領域） | `-c mcpServers.<name>.*`（実行時のみ） |
| Skills | 一時領域配置 + プロンプト明示 | `.claude/skills` 配置 + `--add-dir` + プロンプト明示 | 一時領域配置 + プロンプト明示 |
| 上限エラー | `turn.failed`（終了1）。再試行可能な `error` 行は失敗にしない | `is_error:true`（終了1）をエラーとして分離 | `run.terminal.failed` の `reason`（終了1）。型付き quota は ADR-0005 |

実機検証の状況（2026-12-06、macOS、[#19](https://github.com/YusukeIwaki/aicon/issues/19)）:
非対話 `exec` の成功経路と対話 PTY（入力・リサイズ・Ctrl-C・端末復元）は
3エンジンとも確認済み。Skills は Claude で自動発見（`.claude/skills`
配置のみ）でも発動することを確認した
（[docs/adr/0004-runtime-adapters-and-process.md](docs/adr/0004-runtime-adapters-and-process.md)）。
実 MCP のツール呼び出しは stdio / HTTPS とも3エンジンで確認した
（HTTPS は公開サーバで検証。OAuth が必要なサーバでは認証が別途必要）。
Muse は作業ディレクトリが muse 側で信頼済みの場合のみ MCP を読み込む
（信頼は aicon ではなく muse の設定に従う。未信頼の場合は `doctor` と
実行前チェックが警告を出す）。Claude Code は非対話ではツール実行の
権限が別途必要なため、宣言され trust 承認済みのサーバに限って aicon が
実行許可を渡す（[ADR-0007](docs/adr/0007-claude-mcp-tool-permission.md)）。
品質 rubric 評価（合成 fixture、tests/fixtures/rubric/）も実施済み。
認証必須の HTTPS MCP は、ランタイム側でログイン済みのサーバを
`MCP <name> existing` で参照する形で認証済み呼び出しを確認した（#32）。

## 開発

```sh
bun install --frozen-lockfile
bun run typecheck   # tsc --noEmit
bun test            # tests/unit + tests/integration（偽CLI・ローカルGit fixture）
bun run build       # dist/aicon（単体バイナリ）
```

サンプルは [examples/](examples/)
（rails-reviewer / proposal-reviewer / attendance-checker / muse-reviewer / team-reviewer）、
設計判断は [docs/adr/](docs/adr/) を参照してください。
