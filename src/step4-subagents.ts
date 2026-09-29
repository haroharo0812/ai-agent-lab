/**
 * ステップ4: サブエージェントに分業させる
 * ---------------------------------------------------------------------------
 * 実行: npm run step4
 *
 * 学ぶこと:
 *   - サブエージェントは「独立したコンテキストウィンドウを持つ子エージェント」であること
 *   - 親には調査の途中経過ではなく「結論だけ」が返るので、親の文脈が汚れないこと
 *   - 子ごとにモデルとツールを変えられること(安いモデルに読ませ、親が判断する)
 *   - サブエージェントは親の permissionMode を引き継ぐので、権限設計が効くこと
 *
 * 題材: 2026年7月と8月を比較する。
 *   月ごとの集計は子エージェント(data-analyst)に並行してやらせ、
 *   親は返ってきた数字を突き合わせて比較レポートを書く。
 *
 * 分業の損得:
 *   - 得: 月が増えても親の文脈が膨らまない。子は安いモデルで足りる
 *   - 損: 子の起動・往復ぶんレイテンシとトークンが増える。2件程度なら直列の方が速いこともある
 *   実務ではこの損得を測ってから使うこと。「並列だから速い」とは限らない。
 */
import { query, type AgentDefinition } from "@anthropic-ai/claude-agent-sdk";
import { MODEL_MAIN, MODEL_CHEAP, WORKSPACE_ROOT, MAX_TURNS } from "./config.js";
import { officeServer, READ_ONLY_TOOLS, WRITE_TOOLS } from "./tools/office-tools.js";
import { buildGuardrailHooks } from "./guardrails/hooks.js";
import { createApprovalGate } from "./guardrails/approval.js";
import { renderStream, printSummary, suppressExpectedSdkWarnings } from "./lib/stream-view.js";
import { appendAudit } from "./lib/audit.js";
import { colors as C } from "./lib/stream-view.js";

/**
 * 子エージェントの定義。
 *
 * description は「親がいつこの子を呼ぶか」の判断材料になる。ここが曖昧だと呼ばれない。
 * prompt は子自身のシステムプロンプト。
 * tools を絞ることで、子は集計しかできなくなる(レポートを勝手に書けない)。
 */
const dataAnalyst: AgentDefinition = {
  description:
    "1つの月次請求ファイルを読み、指定された切り口で集計して数値だけを返す。" +
    "複数の月を扱うときは、月ごとにこのエージェントを呼ぶこと。" +
    "ファイルの書き出しはできない。",
  prompt: [
    "あなたは請求データの集計担当です。",
    "指示されたファイルを aggregate_table で集計し、結果の数値のみを簡潔に返してください。",
    "集計は必ずツールで行い、自分で計算しないでください。",
    "返答には、使ったファイル名・対象行数・集計結果の表を含めてください。",
    "考察や提案は不要です。数値だけを正確に返してください。",
  ].join("\n"),
  // 子には読み取りツールだけ渡す。書き込み系は物理的に持たせない
  tools: [...READ_ONLY_TOOLS],
  // 定型の集計なので安いモデルで足りる。親だけ賢いモデルを使う
  model: MODEL_CHEAP,
};

const PROMPT = `2026年7月と2026年8月の請求データを比較するレポートを作成してください。

進め方:
1. まず受信データフォルダを確認し、7月分と8月分のファイルを特定する
2. 各月の集計は data-analyst サブエージェントに任せる(月ごとに1回ずつ呼ぶ)
   - 依頼内容: 部門別の請求件数・請求合計金額(税込)、および未入金の件数・合計金額
3. 返ってきた数値を突き合わせ、増減を比較する
4. reports/2026-07_08_比較レポート として書き出す

レポートには次を含めてください。
- 2か月の全体比較(件数・請求合計・未入金額とその増減)
- 部門別の比較表
- 増減が大きかった部門と、その数値
- データ上の注意点(文字コードなど気づいたこと)

自分で数字を計算しないでください。サブエージェントが返した数値をそのまま使ってください。`;

async function main(): Promise<void> {
  suppressExpectedSdkWarnings();
  const autoAllow = process.argv.includes("--auto-allow");

  console.log("=== ステップ4: サブエージェントによる分業 ===");
  console.log(`親エージェント: ${MODEL_MAIN}`);
  console.log(`子エージェント: ${MODEL_CHEAP} (data-analyst)`);
  console.log(`作業フォルダ  : ${WORKSPACE_ROOT}\n`);

  const hooks = buildGuardrailHooks();
  // サブエージェントの起動・終了を見えるようにする
  hooks.SubagentStart = [
    {
      hooks: [
        async (input) => {
          console.log(`${C.magenta}  [サブエージェント開始] ${(input as any).agent_type ?? "?"}${C.reset}`);
          appendAudit({ sessionId: input.session_id, kind: "subagent.start", detail: input });
          return {};
        },
      ],
    },
  ];
  hooks.SubagentStop = [
    {
      hooks: [
        async (input) => {
          console.log(`${C.magenta}  [サブエージェント終了] ${(input as any).agent_type ?? "?"}${C.reset}`);
          appendAudit({ sessionId: input.session_id, kind: "subagent.stop", detail: input });
          return {};
        },
      ],
    },
  ];

  const stream = query({
    prompt: PROMPT,
    options: {
      model: MODEL_MAIN,
      cwd: WORKSPACE_ROOT,

      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: [
          "あなたは経理部門の業務アシスタントのとりまとめ役です。",
          "データの集計は data-analyst サブエージェントに委譲し、",
          "あなた自身は返ってきた数値の比較と、レポートの執筆に集中してください。",
          "自分で数値を計算しないでください。",
          "回答は日本語で書いてください。",
        ].join("\n"),
      },

      // 子エージェントの定義。キーが agent の名前になる
      agents: {
        "data-analyst": dataAnalyst,
      },

      mcpServers: { office: officeServer },

      // 組み込みツールのうち Agent(サブエージェント起動)だけを残す。
      // これを消すと agents を定義しても親が子を呼べない
      tools: ["Agent"],

      // 読み取りツールと Agent は自動承認。書き込みは承認ゲートへ
      allowedTools: ["Agent", ...READ_ONLY_TOOLS],
      permissionMode: "default",

      // === ここが実機ではまった点 ===
      // サブエージェントは既定でバックグラウンド実行される。
      // バックグラウンドの子がツールの承認を必要としたとき、Claude Code は
      // 承認プロンプトを「親セッションの UI」に出そうとするが、
      // SDK 経由の実行にはその UI が無いため、子のツール呼び出しが
      // "The user doesn't want to take this action right now." で落ちる。
      // このとき PreToolUse フックにも canUseTool にも届かないので、
      // 監査ログには何も残らず、原因が非常に分かりにくい。
      //
      // CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 で子をフォアグラウンド実行にすると、
      // 承認フローが親と同じ経路を通るようになり解消する。
      //
      // 注意: TypeScript SDK の env は子プロセスの環境変数を「置き換える」。
      // process.env を展開しないと PATH ごと消えて claude CLI が起動しなくなる。
      env: {
        ...process.env,
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      },

      hooks,
      canUseTool: createApprovalGate(autoAllow ? { auto: "allow" } : {}),

      maxTurns: MAX_TURNS,
      settingSources: [],
    },
  });

  const summary = await renderStream(stream, { verbose: true });
  printSummary(summary);

  console.log("");
  console.log(`書き込み対象ツール(承認が必要): ${WRITE_TOOLS.join(", ")}`);
}

main().catch((err) => {
  console.error("実行に失敗しました:", err);
  process.exit(1);
});
