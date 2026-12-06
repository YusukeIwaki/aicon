# ADR-0009: Phase 3 Workflow の設計（明示 DAG・構造化出力・承認・再開）

- 状態: 採用。仕様書 v0.1 の §10 はリポジトリに無いため、本 ADR を
  設計の正とする（#18）。未決定だった6点は 2026-12-06 に決定済み
  （「決定事項」参照）。
- 日付: 2026-12-06

## 狙いと Phase 2 との違い

Phase 2 Team は「親モデルが実行中に子を呼ぶ」動的な委譲で、呼び出しの
有無や順序はモデルが決める。Workflow は逆に、手順を人が宣言的に固定し、
再現性と監査可能性を優先する。同じ入力では同じグラフが走り、途中で
止めても続きから再開できることを目標にする。実行そのものは Phase 1/2 の
資産（ロック済み Agent の headless 実行、trust 承認、JSONL イベント、
共有予算の考え方）を再利用する。

## 提案する設計

### 定義場所と形式

- ワークフローはプロジェクトの `aicon.yml` に `workflows:` 節として書く。
  参照先は同じファイルの `agents:` で宣言された別名（ロック済み）に限る。

  ```yaml
  version: 1
  agents:
    reviewer:
      from: github:example-org/agents//rails-reviewer@v1.2.0
    security:
      from: github:example-org/agents//security-reviewer@v1.0.0
  workflows:
    review-flow:
      steps:
        - id: first-pass
          agent: reviewer
          prompt: "差分を一次レビューしてください"
        - id: security-check
          agent: security
          needs: [first-pass]
          input: "{{steps.first-pass.output}}"
          approve: true
  ```

- ステップは `id` / `agent`（必須）と `prompt` / `needs` / `input` /
  `approve`（任意）を持つ。未知キー・重複 id・未宣言の agent 参照・
  `needs` の循環は行番号つきエラーにする（既存の最小パーサーの流儀）。

### 実行モデル

- `needs` の無いステップから位相順に逐次実行する。各ステップは対象 Agent の
  headless 実行1回で、`prompt` / `input` のテンプレート
  `{{steps.<id>.output}}` は先行ステップの最終テキストに置換される。
  参照は（推移的な）依存先に限るようパース時に検証する。
- 構造化出力: 最終テキストをそのまま後段へ渡す（検証の仕組みは将来追加）。
- 承認: `approve: true` のステップは実行前に人の確認で止まる。対話時は
  その場で確認し、非対話時は再開待ち（paused）として正常に止まる。
  `--yes` で全ゲートを承認済みとして進められる。
- 再開: 実行状態（完了ステップと秘密マスク済みの出力）を
  `~/.aicon/workflows/<run-id>/state.json` に保存し、再開時は完了済みを
  跳ばす。失敗したステップは再開時に再試行する。ワークフロー定義や
  対象 Agent のロックが変わっていたら再開を拒否する（定義ハッシュで照合）。
  セッション meta が本文を残さない方針とは意図的に差をつけ、保存するのは
  再開に必要なマスク済み最終テキストだけに限る。
- 予算と締切: 締切は `workflow run` の `--timeout` を実行全体で共有する。
  ステップ数の上限は DAG 自体のサイズがそのまま上限になるため設けない。
  ステップ失敗時は後続を実行せず、ワークフロー全体を失敗として終了する。
- イベント: 親 JSONL に `workflow.started` /
  `workflow.step.started|completed|failed` / `workflow.paused` /
  `workflow.completed|failed` を出す。trust はステップ先 Agent の承認
  （プロジェクトのロックと承認）をそのまま使い、定義ハッシュを
  実行状態に残す。

## 決定事項（2026-12-06）

1. 定義場所は `aicon.yml` の `workflows:` 節で確定する。
2. CLI は `aicon workflow run <name>` と `aicon workflow resume <run-id>`。
3. 並列実行はしない（逐次実行。並行化は内部実装だけで変えられる）。
4. 構造化出力は最終テキストのまま渡す（JSON 検証は将来の任意機能）。
5. 承認ゲートは非対話時に再開待ちとして正常に止まる（失敗にしない）。
6. 再開状態には秘密マスク済みの出力テキストを保存してよい。

## 実装の切り分け

1. `aicon.yml` の `workflows:` 節のパーサー・IR・DAG 検証。— 実施済み（#33）
2. 実行エンジン（位相順実行、テンプレート置換、イベント）。— 実施済み（#34）
3. 状態保存と再開、承認ゲート。— 実施済み（#35）
4. 予算・締切と失敗時の扱い。— 実施済み（#36、締切は `--timeout` 共有）
5. 偽 CLI での統合テスト + 実 CLI スモーク（#19 と同じやり方）。
   実機スモークは Codex→Claude の2ステップで、承認での一時停止、
   状態保存、`resume` での完了と出力の受け渡しを確認した。— 実施済み（#37）
