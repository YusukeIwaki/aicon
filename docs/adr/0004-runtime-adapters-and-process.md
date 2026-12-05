# ADR-0004: ランタイムアダプターとプロセス管理

- 状態: 採用（Phase 1）
- 日付: 2026-12-05
- 確認したバージョン: codex-cli 0.172.0、Claude Code 2.1.334（`--help` 実機確認）

## アダプター

- Codex: 対話 `codex [PROMPT]`、非対話 `codex exec --json [PROMPT]`。
  モデルは `-m`（`default` のとき省略）。MCP は `-c mcp_servers.<name>.*`
  上書きで渡す。パッケージ指示とユーザー入力を結合プロンプトとして渡す。
- Claude Code: 対話 `claude [--append-system-prompt ...] [prompt]`、
  非対話 `claude -p --output-format json`。指示は `--append-system-prompt`、
  ユーザー入力は位置引数。MCP はセッション一時領域の `--mcp-config`。
- どちらのアダプターも承認バイパス系フラグ
  （`--dangerously-skip-permissions` 等）を自動指定しない。
- `HOME` は置換しない（既存ログインを壊さないため）。設定の分離は
  セッション一時領域と引数で可能な範囲に限る。

## Skills の渡し方（既知の制限）

Skill はセッション一時領域へ配置し（Claude は `.claude/skills` 形 +
`--add-dir`）、プロンプトに `SKILL.md` のパスを明示して読ませる。
ランタイムの自動発見だけに頼らず「黙って落とさない」ことを優先する。
自動発見の実機確認（E02）は今後の検証項目。

## プロセス管理

- 対話: stdio 継承で端末を子へ渡す。親は SIGINT を飲み込み後始末をする。
- 非対話: 独自プロセスグループ（detached）で起動し、SIGINT/SIGTERM/
  タイムアウト時はグループへ SIGTERM、猶予後に SIGKILL する。
- stdout/stderr は分離して読み、終端イベントは1つだけにする。
