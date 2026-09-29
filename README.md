# ai-agent-lab — Claude Agent SDK で業務自動化エージェントを作る

CSV / Excel を読んで集計し、レポートを書き出す業務自動化エージェントを、
**4段階に分けて**組み立てながら学ぶためのプロジェクトです。

- 言語: TypeScript (Node.js 20+)
- SDK: `@anthropic-ai/claude-agent-sdk`
- 認証: Claude CLI のログイン認証(サブスクリプション枠)または `ANTHROPIC_API_KEY`

---

## 30秒で動かす

```bash
npm install
npm run setup:data     # ダミー業務データを workspace/ に生成
npm run doctor         # 環境診断(認証もここで確認)
npm test               # LLM 不要のテスト 76件
npm run step1          # 最小エージェント
```

`npm run doctor` で「認証 [ NG ]」が出たら、**別のターミナル**で次を実行してください。

```bash
claude
```

起動したら `/login` → ブラウザ認証 → `/exit`。これで SDK からサブスク枠が使えます。

---

## ドキュメント

| ファイル | 内容 |
| --- | --- |
| [docs/01_調査編と構築手順書.html](docs/01_調査編と構築手順書.html) | 2026年のエージェント構築の現在地、環境構築、4段階の構築手順、実機の実測値、はまりどころ10件、出典 |
| [docs/02_ソースコード解説書.html](docs/02_ソースコード解説書.html) | 全19ファイルを5層に分けて解説。なぜその書き方なのかまで |

---

## 4段階の構成

| 段階 | ファイル | コマンド | 何が増えるか |
| --- | --- | --- | --- |
| 1 | `src/step1-minimal.ts` | `npm run step1` | `query()` だけ。組み込みツール(Read/Glob/Grep)で調査する |
| 2 | `src/step2-tools.ts` | `npm run step2` | 自作ツール(`createSdkMcpServer`)。集計が正確になる |
| 3 | `src/step3-guardrails.ts` | `npm run step3` | フック(監査・強制検査) + 承認ゲート(`canUseTool`) |
| 4 | `src/step4-subagents.ts` | `npm run step4` | サブエージェントによる分業 |
| 完成 | `src/cli.ts` | `npm run agent -- "指示"` | 任意の指示を受け取る CLI |

各ファイルの差分が学習の本体です。step1 と step2 を diff すると、
「自作ツールを足す」のに必要な変更が2行だと分かります。

---

## ディレクトリ

```
ai-agent-lab/
├── src/
│   ├── config.ts                 ワークスペース・モデルの設定を1か所に集約
│   ├── lib/
│   │   ├── workspace.ts          パス検証(サンドボックス境界の強制)
│   │   ├── table.ts              CSV/Excel の読み込みと決定論的な集計
│   │   ├── render.ts             Markdown / HTML レポート生成
│   │   ├── audit.ts              監査ログ (JSON Lines)
│   │   └── stream-view.ts        実行過程のターミナル表示
│   ├── tools/office-tools.ts     自作ツール5本 (in-process MCP サーバ)
│   ├── guardrails/
│   │   ├── hooks.ts              PreToolUse / PostToolUse フック
│   │   └── approval.ts           canUseTool による承認ゲート
│   ├── step1〜step4.ts           段階別の実装
│   └── cli.ts                    完成版 CLI
├── scripts/
│   ├── make-sample-data.ts       ダミー業務データ生成(固定シード)
│   └── doctor.ts                 環境診断
├── tests/                        76件(LLM 不要で全て実行できる)
└── workspace/                    エージェントの作業領域
```

---

## 自作ツール5本

`src/tools/office-tools.ts` で定義。Claude からは `mcp__office__<名前>` として見えます。

| ツール | 副作用 | 用途 |
| --- | --- | --- |
| `list_files` | なし | 作業フォルダの一覧。最初に呼ばせる |
| `read_table` | なし | CSV/Excel の列名と先頭数行。文字コード自動判定 |
| `aggregate_table` | なし | グループ別の件数・合計・平均。**計算はここだけで行う** |
| `write_report` | 書き込み | Markdown と HTML を同時出力 |
| `move_file` | 破壊的 | 作業フォルダ内での移動・改名 |

---

## 設計上の3つの約束

**1. 計算を LLM にさせない。**
金額の合計は `aggregate_table` が TypeScript で計算します。LLM が決めるのは
「どのファイルを、どの列でグループ化するか」だけ。だから答えが毎回同じになり、
`npm test` で正しさを担保できます。

**2. 権限は「存在させない」が第一手。**
`disallowedTools` や `tools: []` でツールを Claude の視界から消すのが最も確実です。
`allowedTools` は「自動承認するもの」の指定であって、制限ではありません。

**3. 例外なく効かせたい検査はフックに置く。**
権限の評価順は `フック → deny → ask → permissionMode → allow → canUseTool` です。
`allowedTools` で自動承認したツールは `canUseTool` に届きませんが、
フックは必ず通ります。監査ログとパス検証をフックに置いているのはそのためです。

---

## 実機で踏んだ落とし穴（詳細は docs/01 の6章）

| # | 症状 | 対処 |
| --- | --- | --- |
| 1 | Zod の `.default()` を付けた引数が必須扱いになり、Claude が1往復無駄にする | `.optional()` にして既定値はハンドラで埋める（ツール呼び出しが10回→5回に改善） |
| 2 | サブエージェントのツール呼び出しが全部 `The user doesn't want to take this action right now.` で失敗。フックにも canUseTool にも届かない | `env: { ...process.env, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" }` で子をフォアグラウンド実行にする |
| 3 | `env` を指定したら `claude` CLI が起動しなくなる | TypeScript SDK の `env` は環境変数を**置換**する。`...process.env` の展開が必須 |
| 4 | デスクトップアプリにログイン済みなのに CLI が `Not logged in` | 資格情報が別管理。ターミナルで `claude` → `/login` が必要 |
| 5 | 非TTY環境で `canUseTool` が例外を投げ、拒否理由がどこにも残らない | `stdin.isTTY` を見て fail closed にし、理由を監査ログへ |

---

## サンプルデータにわざと混ぜてある「面倒さ」

`npm run setup:data` が生成するデータには、実務で必ず遭遇する罠を入れてあります。

- `請求明細_2026-07.csv` … UTF-8 (BOM 付き)
- `請求明細_2026-08.csv` … **Shift_JIS**、金額が `1,234,000` のカンマ区切り
- 備考欄にカンマと改行が入っている(`split(",")` では壊れる)
- `入金実績_2026-08.xlsx` … 数式セル入り(値ではなく式が格納されている)

正解値は `npm run setup:data` の実行時に表示されるので、
エージェントの答えと突き合わせて検証できます。

---

## 監査ログ

すべてのツール呼び出しと権限判断が `workspace/.audit/agent-audit.jsonl` に
1行1イベントで記録されます。

```bash
type workspace\.audit\agent-audit.jsonl
```

---

## 認証と利用条件についての注意

Claude CLI のログイン認証(サブスクリプション枠)は、**自分のマシンでの開発・学習**には使えます。
ただし Anthropic の Agent SDK ドキュメントには、
事前承認がない限り、サードパーティ開発者が自社製品で claude.ai のログインやレート上限を
利用者に提供することは認められない、と明記されています。
**社内ツールとして配布・運用する段階では `ANTHROPIC_API_KEY`(従量課金)に切り替えてください。**

出典: [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)

---

## 環境変数

| 変数 | 既定値 | 用途 |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | (未設定) | 設定すると API キー認証になる |
| `AGENT_WORKSPACE` | `./workspace` | 作業フォルダの差し替え |
| `AGENT_MODEL` | `claude-sonnet-5` | 親エージェントのモデル |
| `AGENT_MODEL_CHEAP` | `claude-haiku-4-5` | サブエージェントのモデル |
| `AGENT_MAX_TURNS` | `40` | 1回の実行で許すターン数 |
