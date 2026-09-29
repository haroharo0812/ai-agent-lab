/**
 * 業務自動化エージェントに渡す自作ツール群。
 *
 * Claude Agent SDK は "in-process MCP サーバ" という仕組みを持っていて、
 * 別プロセスを立てずに、同じ Node プロセス内の関数をそのまま
 * MCP ツールとして Claude に見せられる。
 *
 * ツール設計の原則(ここが一番の学びどころ):
 *   1. 1ツール = 1つのはっきりした動詞。「何でもやる万能ツール」を作らない
 *   2. description は Claude への仕様書。いつ使うか・使わないかまで書く
 *   3. 計算・整形はツール側で完結させ、LLM に数字を触らせない
 *   4. 失敗は例外を投げっぱなしにせず isError で「次に何をすべきか」を返す
 *   5. 副作用の有無を annotations で申告する(readOnlyHint は並列実行の可否に効く)
 */
import fs from "node:fs";
import path from "node:path";
import { tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  resolveInWorkspace,
  resolveExistingInWorkspace,
  toWorkspaceRelative,
  WorkspaceViolationError,
} from "../lib/workspace.js";
import {
  readTable,
  aggregate,
  type AggregateSpec,
  type Filter,
} from "../lib/table.js";
import { aggregateToMarkdown, wrapHtmlDocument } from "../lib/render.js";

/** 失敗を Claude が読んで次の手を打てる形に整える */
function errorResult(message: string, hint?: string) {
  return {
    content: [
      {
        type: "text" as const,
        text: hint ? `${message}\n対処: ${hint}` : message,
      },
    ],
    isError: true,
  };
}

function textResult(text: string, structured?: Record<string, unknown>) {
  const result: {
    content: { type: "text"; text: string }[];
    structuredContent?: Record<string, unknown>;
  } = { content: [{ type: "text", text }] };
  if (structured) result.structuredContent = structured;
  return result;
}

/** 例外を、Claude が読める失敗メッセージへ変換する共通処理 */
function toToolError(err: unknown) {
  if (err instanceof WorkspaceViolationError) {
    return errorResult(
      err.message,
      "パスはワークスペース(作業フォルダ)からの相対パスで指定してください。'..' や絶対パスは使えません。",
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  return errorResult(`ツールの実行に失敗しました: ${message}`);
}

// ---------------------------------------------------------------------------
// 1. list_files : 作業フォルダを見渡す
// ---------------------------------------------------------------------------

const listFiles = tool(
  "list_files",
  [
    "作業フォルダ内のファイルとフォルダを一覧する。",
    "まず何があるか把握したいとき、最初に呼ぶツール。",
    "拡張子で絞り込めるので、集計対象の表データを探すのにも使う。",
    "ファイルの中身は返さない。中身が要るときは read_table を使うこと。",
  ].join(" "),
  {
    // 省略可能な引数は .default() ではなく .optional() にする。
    // .default() を付けた項目は JSON Schema 変換の過程で必須扱いになり、
    // Claude が「省略 -> バリデーションエラー -> 入れ直し」で1ターン無駄にする。
    // 既定値はスキーマではなくハンドラ側で埋める。
    dir: z
      .string()
      .optional()
      .describe("一覧するフォルダ。作業フォルダからの相対パス。省略時は作業フォルダ直下"),
    extensions: z
      .array(z.string())
      .optional()
      .describe('拡張子での絞り込み。例: [".csv", ".xlsx"]。省略時は絞り込まない'),
    recursive: z
      .boolean()
      .optional()
      .describe("サブフォルダも再帰的に辿るか。省略時は true"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe("返す最大件数。省略時は 200"),
  },
  async (args) => {
    try {
      const dir = args.dir ?? "";
      const recursive = args.recursive ?? true;
      const limit = args.limit ?? 200;

      const root = resolveExistingInWorkspace(dir);
      if (!fs.existsSync(root)) {
        return errorResult(
          `フォルダが存在しません: ${dir || "(作業フォルダ直下)"}`,
          "list_files を引数なしで呼び直して、実在するフォルダ名を確認してください。",
        );
      }

      const wanted = (args.extensions ?? []).map((e) =>
        e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`,
      );

      const entries: {
        path: string;
        type: "file" | "dir";
        sizeBytes?: number;
        modified?: string;
      }[] = [];

      // 引数名を current にしているのは、外側の dir を隠さないため
      const walk = (current: string, depth: number) => {
        if (entries.length >= limit) return;
        let dirents: fs.Dirent[];
        try {
          dirents = fs.readdirSync(current, { withFileTypes: true });
        } catch {
          return; // 権限エラーなどは黙って飛ばす
        }
        // 監査ログや隠しフォルダは対象外
        for (const d of dirents.sort((a, b) => a.name.localeCompare(b.name, "ja"))) {
          if (entries.length >= limit) return;
          if (d.name.startsWith(".")) continue;
          const abs = path.join(current, d.name);
          if (d.isDirectory()) {
            entries.push({ path: toWorkspaceRelative(abs), type: "dir" });
            if (recursive && depth < 8) walk(abs, depth + 1);
          } else if (d.isFile()) {
            if (wanted.length > 0 && !wanted.includes(path.extname(d.name).toLowerCase())) {
              continue;
            }
            const st = fs.statSync(abs);
            entries.push({
              path: toWorkspaceRelative(abs),
              type: "file",
              sizeBytes: st.size,
              modified: st.mtime.toISOString().slice(0, 19).replace("T", " "),
            });
          }
        }
      };
      walk(root, 0);

      if (entries.length === 0) {
        return textResult(
          `該当なし。${dir || "(作業フォルダ直下)"} に${
            wanted.length ? ` ${wanted.join("/")} の` : ""
          }ファイルはありませんでした。`,
          { entries: [] },
        );
      }

      const lines = entries.map((e) =>
        e.type === "dir"
          ? `[DIR ] ${e.path}/`
          : `[FILE] ${e.path}  ${e.sizeBytes}B  更新:${e.modified}`,
      );
      return textResult(
        `${entries.length}件:\n${lines.join("\n")}`,
        { entries },
      );
    } catch (err) {
      return toToolError(err);
    }
  },
  { annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
);

// ---------------------------------------------------------------------------
// 2. read_table : CSV / Excel を覗く
// ---------------------------------------------------------------------------

const readTableTool = tool(
  "read_table",
  [
    "CSV または Excel(.xlsx) を読み、列名と先頭数行を返す。",
    "文字コード(UTF-8 / Shift_JIS)は自動判定する。",
    "目的は『どんな列があるか』の確認。全行を読ませて自分で合計しようとしないこと。",
    "合計・件数・グループ別集計が必要なら aggregate_table を使う。",
  ].join(" "),
  {
    file: z.string().describe("読むファイル。作業フォルダからの相対パス"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("返すデータ行数(ヘッダを除く)。省略時は 10 行"),
    sheet: z
      .string()
      .optional()
      .describe("Excel のシート名。省略時は先頭シート"),
  },
  async (args) => {
    try {
      const abs = resolveExistingInWorkspace(args.file);
      if (!fs.existsSync(abs)) {
        return errorResult(
          `ファイルが存在しません: ${args.file}`,
          "list_files で実在するパスを確認してください。",
        );
      }
      const table = await readTable(abs, {
        limit: args.limit ?? 10,
        displayName: toWorkspaceRelative(abs),
        ...(args.sheet ? { sheet: args.sheet } : {}),
      });

      if (table.columns.length === 0) {
        return errorResult(`${args.file} は空です(ヘッダ行がありません)。`);
      }

      const head = `ファイル: ${table.source}${
        table.encoding ? ` / 文字コード: ${table.encoding}` : ""
      }\n列(${table.columns.length}): ${table.columns.join(" | ")}\n表示行数: ${
        table.rowCount
      }${table.truncated ? "(limit で打ち切り)" : ""}`;

      const preview = table.rows
        .map((r, i) => `${i + 1}. ${table.columns.map((c) => `${c}=${r[c] ?? ""}`).join(", ")}`)
        .join("\n");

      return textResult(`${head}\n\n${preview}`, {
        columns: table.columns,
        rowCount: table.rowCount,
        truncated: table.truncated,
        encoding: table.encoding ?? null,
      });
    } catch (err) {
      return toToolError(err);
    }
  },
  { annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
);

// ---------------------------------------------------------------------------
// 3. aggregate_table : 集計は必ずここを通す
// ---------------------------------------------------------------------------

const filterSchema = z.object({
  column: z.string().describe("条件をかける列名"),
  op: z
    .enum(["eq", "ne", "contains", "gt", "gte", "lt", "lte"])
    .describe("比較演算子。eq=等しい, ne=等しくない, contains=部分一致, gt/gte/lt/lte=大小比較"),
  value: z.union([z.string(), z.number()]).describe("比較する値"),
});

const aggregateTable = tool(
  "aggregate_table",
  [
    "CSV / Excel を読み込み、指定した列でグループ化して件数・合計・平均を計算する。",
    "計算はこのツールの中で厳密に行われるので、金額の集計は必ずこれを使うこと。",
    "自分で数字を足して答えを書いてはいけない。",
    "先に read_table で列名を確認してから呼ぶと失敗しにくい。",
  ].join(" "),
  {
    file: z.string().describe("集計対象ファイル。作業フォルダからの相対パス"),
    group_by: z
      .array(z.string())
      .optional()
      .describe('グループ化する列名。例: ["部門"] や ["部門","取引先"]。省略時は全体で1グループ'),
    sum: z
      .array(z.string())
      .optional()
      .describe('合計する数値列。例: ["請求金額"]'),
    avg: z.array(z.string()).optional().describe("平均を出す数値列"),
    filters: z
      .array(filterSchema)
      .optional()
      .describe("絞り込み条件。すべて満たす行だけが集計対象になる。省略時は絞り込まない"),
    sheet: z.string().optional().describe("Excel のシート名。省略時は先頭シート"),
  },
  async (args) => {
    try {
      const abs = resolveExistingInWorkspace(args.file);
      if (!fs.existsSync(abs)) {
        return errorResult(
          `ファイルが存在しません: ${args.file}`,
          "list_files で実在するパスを確認してください。",
        );
      }
      const table = await readTable(abs, {
        limit: 100000,
        displayName: toWorkspaceRelative(abs),
        ...(args.sheet ? { sheet: args.sheet } : {}),
      });

      const spec: AggregateSpec = {
        groupBy: args.group_by ?? [],
        sum: args.sum ?? [],
        avg: args.avg ?? [],
        filters: (args.filters ?? []) as Filter[],
      };
      const result = aggregate(table, spec);

      const markdown = aggregateToMarkdown(result, spec);
      const summary = [
        `対象: ${table.source}`,
        `全${result.totalRows}行のうち条件に合致 ${result.matchedRows}行 / ${result.groups.length}グループ`,
        "",
        markdown,
      ].join("\n");

      return textResult(summary, {
        source: table.source,
        totalRows: result.totalRows,
        matchedRows: result.matchedRows,
        grandTotals: result.grandTotals,
        groups: result.groups,
        markdownTable: markdown,
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("列が存在しません")) {
        return errorResult(
          err.message,
          "read_table で正確な列名を確認してから、group_by / sum を指定し直してください。",
        );
      }
      return toToolError(err);
    }
  },
  { annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
);

// ---------------------------------------------------------------------------
// 4. write_report : 成果物を書き出す(副作用あり)
// ---------------------------------------------------------------------------

const writeReport = tool(
  "write_report",
  [
    "レポートを Markdown と HTML の2形式で作業フォルダに書き出す。",
    "本文は Markdown で渡す。見出し・箇条書き・表が使える。",
    "HTML の体裁はツール側が付けるので、HTML タグを書かないこと。",
    "aggregate_table が返した markdownTable をそのまま本文に貼ると、数字がずれない。",
  ].join(" "),
  {
    file: z
      .string()
      .describe("出力先。作業フォルダからの相対パス。拡張子なしで指定する(例: reports/2026-08_未入金)"),
    title: z.string().describe("レポートのタイトル"),
    body_markdown: z.string().describe("本文(Markdown)"),
  },
  async (args) => {
    try {
      const base = args.file.replace(/\.(md|html?)$/i, "");
      const mdAbs = resolveInWorkspace(`${base}.md`);
      const htmlAbs = resolveInWorkspace(`${base}.html`);

      fs.mkdirSync(path.dirname(mdAbs), { recursive: true });

      const md = `# ${args.title}\n\n${args.body_markdown}\n`;
      fs.writeFileSync(mdAbs, md, "utf-8");
      fs.writeFileSync(htmlAbs, wrapHtmlDocument(args.title, args.body_markdown), "utf-8");

      return textResult(
        `レポートを書き出しました:\n- ${toWorkspaceRelative(mdAbs)} (${Buffer.byteLength(md, "utf-8")}B)\n- ${toWorkspaceRelative(htmlAbs)}`,
        { markdownPath: toWorkspaceRelative(mdAbs), htmlPath: toWorkspaceRelative(htmlAbs) },
      );
    } catch (err) {
      return toToolError(err);
    }
  },
  // 書き込みなので readOnlyHint は付けない。destructiveHint は既定 true のまま
  { annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false } },
);

// ---------------------------------------------------------------------------
// 5. move_file : ファイル整理(破壊的)
// ---------------------------------------------------------------------------

const moveFile = tool(
  "move_file",
  [
    "作業フォルダ内でファイルを移動・改名する。フォルダ整理に使う。",
    "移動先に同名ファイルがある場合は上書きせず失敗する。",
    "作業フォルダの外へは移動できない。削除はできない。",
  ].join(" "),
  {
    from: z.string().describe("移動元。作業フォルダからの相対パス"),
    to: z.string().describe("移動先。作業フォルダからの相対パス。フォルダが無ければ作る"),
  },
  async (args) => {
    try {
      const fromAbs = resolveExistingInWorkspace(args.from);
      const toAbs = resolveInWorkspace(args.to);

      if (!fs.existsSync(fromAbs)) {
        return errorResult(`移動元が存在しません: ${args.from}`);
      }
      if (fs.existsSync(toAbs)) {
        return errorResult(
          `移動先に既にファイルがあります: ${args.to}`,
          "別の名前を指定するか、先に list_files で既存ファイルを確認してください。",
        );
      }

      fs.mkdirSync(path.dirname(toAbs), { recursive: true });
      fs.renameSync(fromAbs, toAbs);

      return textResult(
        `移動しました: ${toWorkspaceRelative(fromAbs)} -> ${toWorkspaceRelative(toAbs)}`,
        { from: toWorkspaceRelative(fromAbs), to: toWorkspaceRelative(toAbs) },
      );
    } catch (err) {
      return toToolError(err);
    }
  },
  { annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } },
);

// ---------------------------------------------------------------------------
// MCP サーバとしてまとめる
// ---------------------------------------------------------------------------

/**
 * createSdkMcpServer でツールを1つのサーバに束ねる。
 * ここで付けた name("office")が、Claude 側で見えるツール名の一部になる:
 *   mcp__office__list_files のように mcp__<サーバ名>__<ツール名> という形。
 * allowedTools / hooks の matcher でこの名前を指すことになるので、
 * サーバ名は後から気軽に変えられない。
 */
export const officeServer = createSdkMcpServer({
  name: "office",
  version: "1.0.0",
  instructions:
    "社内の業務ファイル(CSV/Excel)を調べ、集計し、レポートとして書き出すためのツール群。",
  tools: [listFiles, readTableTool, aggregateTable, writeReport, moveFile],
});

/** 読み取り専用ツールの完全修飾名(自動承認してよいもの) */
export const READ_ONLY_TOOLS = [
  "mcp__office__list_files",
  "mcp__office__read_table",
  "mcp__office__aggregate_table",
] as const;

/** 副作用のあるツールの完全修飾名(人間の承認を挟むもの) */
export const WRITE_TOOLS = [
  "mcp__office__write_report",
  "mcp__office__move_file",
] as const;

export const ALL_OFFICE_TOOLS = [...READ_ONLY_TOOLS, ...WRITE_TOOLS];
