/**
 * 実ファイルに対する結合テスト。
 *
 * scripts/make-sample-data.ts が生成した「意地悪なデータ」を
 * そのまま読めるか、集計値が既知の正解と一致するかを確認する。
 * ここが通っていれば、エージェントの答えが合っているかを
 * 人間が電卓を叩かずに検証できる。
 */
import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { readTable, aggregate } from "../src/lib/table.js";
import { markdownToHtml, escapeHtml, wrapHtmlDocument } from "../src/lib/render.js";
import { WORKSPACE_ROOT } from "../src/config.js";

const INBOX = path.join(WORKSPACE_ROOT, "受信データ");
const CSV_AUG = path.join(INBOX, "請求明細_2026-08.csv");
const CSV_JUL = path.join(INBOX, "請求明細_2026-07.csv");
const XLSX = path.join(INBOX, "入金実績_2026-08.xlsx");

// 正解値は make-sample-data.ts が出力するサマリと一致する
const 期待_8月請求合計 = 228_250_000;
const 期待_8月件数 = 72;
const 期待_8月未入金合計 = 35_772_000;
const 期待_8月未入金件数 = 11;

const hasData = fs.existsSync(CSV_AUG);

describe.skipIf(!hasData)("サンプルデータの読み込み", () => {
  it("Shift_JIS の CSV を文字化けせずに読む", async () => {
    const t = await readTable(CSV_AUG);
    expect(t.encoding).toBe("shift_jis");
    expect(t.columns).toContain("部門");
    expect(t.columns).toContain("合計金額");
    expect(t.rowCount).toBe(期待_8月件数);
    // 日本語が正しくデコードされている
    expect(t.rows.some((r) => String(r["部門"]).includes("営業"))).toBe(true);
  });

  it("UTF-8 BOM 付き CSV の BOM が列名に混入しない", async () => {
    const t = await readTable(CSV_JUL);
    expect(t.encoding).toBe("utf-8-bom");
    // BOM が残っていると "﻿請求番号" になってしまう
    expect(t.columns[0]).toBe("請求番号");
  });

  it("3桁区切りカンマ付きの金額を数値として集計できる", async () => {
    const t = await readTable(CSV_AUG);
    const r = aggregate(t, { groupBy: [], sum: ["合計金額"] });
    expect(r.matchedRows).toBe(期待_8月件数);
    expect(r.grandTotals["合計金額"]).toBe(期待_8月請求合計);
  });

  it("備考欄のカンマ・改行で列がずれない", async () => {
    const t = await readTable(CSV_AUG, { limit: 100000 });
    // 列がずれていれば「入金状況」に想定外の値が入る
    const statuses = new Set(t.rows.map((r) => String(r["入金状況"])));
    expect([...statuses].every((s) => ["入金済", "未入金", "一部入金"].includes(s))).toBe(true);
  });

  it("未入金の合計が正解と一致する", async () => {
    const t = await readTable(CSV_AUG);
    const r = aggregate(t, {
      groupBy: ["部門"],
      sum: ["合計金額"],
      filters: [{ column: "入金状況", op: "ne", value: "入金済" }],
    });
    expect(r.matchedRows).toBe(期待_8月未入金件数);
    expect(r.grandTotals["合計金額"]).toBe(期待_8月未入金合計);
  });

  it("Excel の数式セルは計算結果として読める", async () => {
    const t = await readTable(XLSX);
    expect(t.columns).toContain("差引入金額");
    const row = t.rows[0]!;
    // 数式(D2-E2)ではなく、その結果の数値が入っていること
    expect(typeof row["差引入金額"]).toBe("number");
    expect(row["差引入金額"]).toBe(Number(row["入金額"]) - Number(row["手数料"]));
  });

  it("対応していない拡張子は理由付きで失敗する", async () => {
    const txt = path.join(WORKSPACE_ROOT, "未整理", "メモ_請求処理.txt");
    // .txt は CSV として読む扱いなので、代わりに未対応拡張子を作って確認する
    const fake = path.join(WORKSPACE_ROOT, ".test-unsupported.pdf");
    fs.writeFileSync(fake, "dummy");
    await expect(readTable(fake)).rejects.toThrow(/対応していない拡張子/);
    fs.unlinkSync(fake);
    expect(fs.existsSync(txt)).toBe(true);
  });
});

describe("レポート生成", () => {
  it("HTML エスケープは構文文字だけを置換し、日本語はそのまま残す", () => {
    expect(escapeHtml('<b>"営業1部" & 技術部</b>')).toBe(
      "&lt;b&gt;&quot;営業1部&quot; &amp; 技術部&lt;/b&gt;",
    );
  });

  it("Markdown の表を HTML の table に変換する", () => {
    const md = ["| 部門 | 金額 |", "| --- | --- |", "| 営業1部 | 1,000 |"].join("\n");
    const html = markdownToHtml(md);
    expect(html).toContain("<table>");
    expect(html).toContain("<th>部門</th>");
    expect(html).toContain("<td>1,000</td>");
  });

  it("外部リンクは必ず別タブで開く", () => {
    const html = markdownToHtml("[公式](https://example.com/doc)");
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener"');
  });

  it("完成した HTML は単体で開ける形になっている", () => {
    const html = wrapHtmlDocument("月次レポート", "## 概要\n\n本文です。");
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain('<html lang="ja">');
    expect(html).toContain("<title>月次レポート</title>");
    expect(html).toContain("<h2>概要</h2>");
  });
});
