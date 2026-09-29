/**
 * レポート出力。Markdown と、閲覧用の HTML を同じ内容から生成する。
 *
 * ここも LLM に HTML を書かせない。LLM が渡してくるのは
 * 「タイトル」「本文(Markdown)」「集計結果」だけで、体裁はコードが決める。
 * そうしないと実行のたびに見た目が変わり、成果物として配れない。
 */
import type { AggregateResult } from "./table.js";

/** 数値を日本の業務表記(3桁区切り)にする */
export function formatNumber(n: number): string {
  const rounded = Number.isInteger(n) ? n : Math.round(n * 100) / 100;
  return rounded.toLocaleString("ja-JP");
}

/** 集計結果を Markdown の表にする */
export function aggregateToMarkdown(result: AggregateResult, spec: {
  groupBy: string[];
  sum?: string[];
  avg?: string[];
}): string {
  const sumCols = spec.sum ?? [];
  const avgCols = spec.avg ?? [];
  const header = [...spec.groupBy, "件数", ...sumCols.map((c) => `${c}(合計)`), ...avgCols.map((c) => `${c}(平均)`)];

  const lines: string[] = [];
  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`| ${header.map(() => "---").join(" | ")} |`);

  for (const g of result.groups) {
    const cells = [
      ...spec.groupBy.map((c) => g.key[c] ?? ""),
      formatNumber(g.count),
      ...sumCols.map((c) => formatNumber(g.sums[c] ?? 0)),
      ...avgCols.map((c) => formatNumber(g.avgs[c] ?? 0)),
    ];
    lines.push(`| ${cells.join(" | ")} |`);
  }

  if (sumCols.length > 0) {
    const totalCells = [
      ...spec.groupBy.map((_, i) => (i === 0 ? "**合計**" : "")),
      formatNumber(result.matchedRows),
      ...sumCols.map((c) => `**${formatNumber(result.grandTotals[c] ?? 0)}**`),
      ...avgCols.map(() => ""),
    ];
    lines.push(`| ${totalCells.join(" | ")} |`);
  }

  return lines.join("\n");
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * HTML エスケープ。
 * 日本語を数値文字参照に変換してしまう実装があるが、それでは読めなくなるので
 * 置換対象は HTML の構文文字だけに限定する。
 */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] ?? c);
}

/** ごく小さい Markdown → HTML 変換(見出し・表・箇条書き・強調・段落) */
export function markdownToHtml(md: string): string {
  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;

  const inline = (s: string): string => {
    let t = escapeHtml(s);
    t = t.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    t = t.replace(/`(.+?)`/g, "<code>$1</code>");
    // 外部リンクは必ず別タブで開く
    t = t.replace(
      /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener">$1</a>',
    );
    return t;
  };

  while (i < lines.length) {
    const line = lines[i]!;

    if (line.trim() === "") {
      i += 1;
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      out.push(`<h${level}>${inline(heading[2]!)}</h${level}>`);
      i += 1;
      continue;
    }

    // 表: | a | b | の次行が | --- | --- |
    if (line.trim().startsWith("|") && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? "")) {
      const cells = (row: string) =>
        row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      const head = cells(line);
      i += 2;
      const body: string[][] = [];
      while (i < lines.length && lines[i]!.trim().startsWith("|")) {
        body.push(cells(lines[i]!));
        i += 1;
      }
      out.push("<table>");
      out.push(`<thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead>`);
      out.push("<tbody>");
      for (const r of body) {
        out.push(`<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`);
      }
      out.push("</tbody></table>");
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      out.push("<ul>");
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        out.push(`<li>${inline(lines[i]!.replace(/^\s*[-*]\s+/, ""))}</li>`);
        i += 1;
      }
      out.push("</ul>");
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() !== "" && !/^(#{1,4}\s|[-*]\s|\|)/.test(lines[i]!.trim())) {
      para.push(lines[i]!);
      i += 1;
    }
    out.push(`<p>${inline(para.join(" "))}</p>`);
  }

  return out.join("\n");
}

/** Markdown 本文を、単体で配布できる HTML に包む */
export function wrapHtmlDocument(title: string, bodyMarkdown: string, generatedAt = new Date()): string {
  const body = markdownToHtml(bodyMarkdown);
  const stamp = generatedAt.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --fg:#1b1d21; --bg:#ffffff; --muted:#5c6470; --line:#dfe3e8; --accent:#1f5f9c; --head:#f2f5f8; }
  @media (prefers-color-scheme: dark) {
    :root { --fg:#e6e8eb; --bg:#16181c; --muted:#9aa4b2; --line:#2e333b; --accent:#7fb2e5; --head:#1f232a; }
  }
  * { box-sizing: border-box; }
  body { margin:0; padding:32px 16px 64px; background:var(--bg); color:var(--fg);
         font-family:"Segoe UI","Yu Gothic UI","Noto Sans JP",system-ui,sans-serif; line-height:1.75; }
  main { max-width: 900px; margin: 0 auto; }
  h1 { font-size:1.6rem; border-bottom:3px solid var(--accent); padding-bottom:.4em; margin-top:0; }
  h2 { font-size:1.25rem; border-left:5px solid var(--accent); padding-left:.6em; margin-top:2em; }
  h3 { font-size:1.05rem; color:var(--accent); margin-top:1.6em; }
  table { border-collapse:collapse; width:100%; margin:1.2em 0; font-size:.93rem; }
  th, td { border:1px solid var(--line); padding:.5em .7em; text-align:left; }
  th { background:var(--head); font-weight:600; }
  td:not(:first-child) { text-align:right; font-variant-numeric: tabular-nums; }
  code { background:var(--head); padding:.1em .35em; border-radius:3px; font-size:.9em; }
  a { color:var(--accent); }
  .meta { color:var(--muted); font-size:.85rem; margin-bottom:2em; }
</style>
</head>
<body>
<main>
${body}
<p class="meta">生成日時: ${escapeHtml(stamp)} / 生成: ai-agent-lab (Claude Agent SDK)</p>
</main>
</body>
</html>
`;
}
