/**
 * ステップ1: 最小のエージェント
 * ---------------------------------------------------------------------------
 * 実行: npm run step1
 *
 * 学ぶこと:
 *   - query() が「プロンプトを送る関数」ではなく「エージェントループそのもの」であること
 *   - 自分でツールを1つも書かなくても、組み込みツール(Read/Glob/Grep)だけで
 *     「調べて答える」エージェントが成立すること
 *   - 何を許可し、何を許可しないかは最初から明示的に決めること
 *
 * ここで作るのは「作業フォルダに何があるか調べて報告する」だけのエージェント。
 * まだ集計も書き込みもできない。次の step2 でそれを足す。
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { MODEL_MAIN, WORKSPACE_ROOT, MAX_TURNS } from "./config.js";
import { renderStream, printSummary } from "./lib/stream-view.js";

const PROMPT = `作業フォルダの中身を調べて、次を日本語で報告してください。

1. どんなフォルダとファイルがあるか(階層がわかるように)
2. 表データ(CSV/Excel)がどれか、それぞれ何のデータらしいか
3. 気づいた注意点(文字コード、命名のばらつきなど)

ファイルの中身は必要な範囲だけ読めば十分です。全部読む必要はありません。`;

async function main(): Promise<void> {
  console.log("=== ステップ1: 組み込みツールだけの最小エージェント ===");
  console.log(`作業フォルダ: ${WORKSPACE_ROOT}\n`);

  const stream = query({
    prompt: PROMPT,
    options: {
      model: MODEL_MAIN,

      // エージェントの作業ディレクトリ。組み込みツールの基準になる
      cwd: WORKSPACE_ROOT,

      // システムプロンプト。"append" は Claude Code の既定プロンプトに追記する形。
      // まっさらにしたいときは { type: "preset", preset: "claude_code" } を外して
      // 文字列を直接渡す。ここでは役割だけ足す。
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: [
          "あなたは社内の業務ファイルを調べるアシスタントです。",
          "回答は日本語で、事実と推測を分けて書いてください。",
          "確認していないことを断定しないでください。",
        ].join("\n"),
      },

      // 読み取り系だけを自動承認する。ここに無いツールは permissionMode に従う
      allowedTools: ["Read", "Glob", "Grep"],

      // 書き込み系と実行系は、そもそも Claude の手元に出さない。
      // 「権限で止める」より「存在させない」方が事故が起きにくい。
      disallowedTools: ["Write", "Edit", "NotebookEdit", "Bash", "WebSearch", "WebFetch"],

      // 承認が必要になったら、聞かずに拒否する。無人実行の既定はこれが安全
      permissionMode: "dontAsk",

      // 暴走の保険
      maxTurns: MAX_TURNS,

      // 既定では ~/.claude や プロジェクトの .claude/settings.json を読み込む。
      // 学習用に挙動を固定したいので、設定ファイルは一切読まない指定にする。
      settingSources: [],
    },
  });

  const summary = await renderStream(stream, { verbose: false });
  printSummary(summary);
}

main().catch((err) => {
  console.error("実行に失敗しました:", err);
  process.exit(1);
});
