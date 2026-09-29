/**
 * ステップ2: 自作ツールを与える
 * ---------------------------------------------------------------------------
 * 実行: npm run step2
 *
 * 学ぶこと:
 *   - createSdkMcpServer で、自分の関数をそのまま Claude のツールにできること
 *   - ツール名が mcp__<サーバ名>__<ツール名> になること
 *   - 「計算はツール、判断は LLM」という役割分担が精度を決めること
 *
 * step1 との違いは mcpServers と allowedTools の2行だけ。
 * それだけで、エージェントは Shift_JIS の CSV を読んで正確に集計できるようになる。
 *
 * 答え合わせ: npm run setup:data が出力した正解値と突き合わせること。
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { MODEL_MAIN, WORKSPACE_ROOT, MAX_TURNS } from "./config.js";
import { officeServer, ALL_OFFICE_TOOLS } from "./tools/office-tools.js";
import { renderStream, printSummary } from "./lib/stream-view.js";

const PROMPT = `2026年8月の請求データについて、次を調べて日本語で報告してください。

1. 請求件数と請求合計金額(税込)
2. 部門別の請求合計金額
3. 未入金(入金状況が「入金済」以外)の件数と合計金額

金額は必ず aggregate_table で計算してください。自分で足し算をしないこと。
レポートファイルの作成はまだ不要です。結果をこの場で報告してください。`;

async function main(): Promise<void> {
  console.log("=== ステップ2: 自作ツールを与えたエージェント ===");
  console.log(`作業フォルダ: ${WORKSPACE_ROOT}`);
  console.log(`渡すツール: ${ALL_OFFICE_TOOLS.join(", ")}\n`);

  const stream = query({
    prompt: PROMPT,
    options: {
      model: MODEL_MAIN,
      cwd: WORKSPACE_ROOT,

      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: [
          "あなたは経理部門の業務アシスタントです。",
          "数値の集計は必ず aggregate_table ツールで行い、自分で暗算しないでください。",
          "ツールが返した数値をそのまま引用してください。",
          "回答は日本語で、表が使えるところは Markdown の表にしてください。",
        ].join("\n"),
      },

      // 自作ツールの登録。キー "office" が mcp__office__... の "office" になる
      mcpServers: {
        office: officeServer,
      },

      // 組み込みツールはこのエージェントでは使わせない。
      // tools: [] にすると組み込みツールが Claude の視界から全部消え、
      // 自作ツールだけを使うエージェントになる(トークンの節約にもなる)。
      tools: [],

      // 自作ツールは全部自動承認する。
      // step3 で「書き込み系だけ人間に確認する」形に変える。
      allowedTools: [...ALL_OFFICE_TOOLS],

      permissionMode: "dontAsk",
      maxTurns: MAX_TURNS,
      settingSources: [],
    },
  });

  // verbose: true でツールの戻り値まで表示する。
  // 「Claude が何を見て判断したか」が見えるのが学習上いちばん大事
  const summary = await renderStream(stream, { verbose: true });
  printSummary(summary);

  console.log("");
  console.log("答え合わせ: npm run setup:data を実行すると正解値が表示されます。");
}

main().catch((err) => {
  console.error("実行に失敗しました:", err);
  process.exit(1);
});
