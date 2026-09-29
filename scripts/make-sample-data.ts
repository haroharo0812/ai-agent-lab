/**
 * 学習用のダミー業務データを workspace/ に生成する。
 *
 * 実務に寄せるために、わざと次の「面倒さ」を混ぜてある:
 *   - 文字コードが UTF-8(BOM付き) と Shift_JIS で混在している
 *   - 金額に 3桁区切りカンマが入っている列がある(= 素朴な parseFloat では落ちる)
 *   - CSV の備考欄にカンマと改行が入っている(= split(",") では壊れる)
 *   - Excel には数式セルがある(= 値ではなく式が入っている)
 *   - 整理されていないファイルが散らばっている
 *
 * 乱数は固定シードなので、何度実行しても同じデータになる(テストが安定する)。
 */
import fs from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import iconv from "iconv-lite";
import { WORKSPACE_ROOT } from "../src/config.js";

// --- 決定論的な擬似乱数(xorshift32) -----------------------------------------
let seed = 20260917;
function rand(): number {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 0xffffffff;
}
const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;
const randInt = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));

const 部門 = ["管理部", "営業1部", "営業2部", "技術部", "工事部"] as const;
const 取引先 = [
  "株式会社アオバ設備",
  "有限会社カワセ工業",
  "サクラ電機株式会社",
  "タチバナ建設株式会社",
  "ナガセ商事株式会社",
  "ヒラタ空調サービス",
] as const;
const 件名 = [
  "空調機定期点検",
  "フィルタ交換一式",
  "冷温水ポンプ更新",
  "制御盤改修工事",
  "自動制御点検",
  "配管更新工事",
] as const;
const 入金状況 = ["入金済", "未入金", "一部入金"] as const;

interface 請求 {
  請求番号: string;
  請求日: string;
  部門: string;
  取引先: string;
  件名: string;
  請求金額: number;
  消費税: number;
  合計金額: number;
  入金予定日: string;
  入金状況: string;
  備考: string;
}

function make請求(年月: string, count: number, startNo: number): 請求[] {
  const [y, m] = 年月.split("-").map(Number) as [number, number];
  const rows: 請求[] = [];
  for (let i = 0; i < count; i++) {
    const 金額 = randInt(5, 480) * 10000; // 5万〜480万、1万円単位
    const 税 = Math.floor(金額 * 0.1);
    const day = randInt(1, 28);
    const 状況 = rand() < 0.35 ? pick(入金状況) : "入金済";
    rows.push({
      請求番号: `INV-${年月.replace("-", "")}-${String(startNo + i).padStart(4, "0")}`,
      請求日: `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      部門: pick(部門),
      取引先: pick(取引先),
      件名: pick(件名),
      請求金額: 金額,
      消費税: 税,
      合計金額: 金額 + 税,
      入金予定日: `${y}-${String(m + 1).padStart(2, "0")}-${String(randInt(20, 28)).padStart(2, "0")}`,
      入金状況: 状況,
      備考:
        rand() < 0.2
          ? '検収書あり, 原本は本社保管\n(担当: 事務課)' // カンマと改行を含む厄介な値
          : "",
    });
  }
  return rows;
}

/** CSV の1セルを RFC4180 に沿ってクォートする */
function csvCell(v: string | number, withComma = false): string {
  let s = String(v);
  if (typeof v === "number" && withComma) s = v.toLocaleString("en-US");
  if (/[",\r\n]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

function to請求Csv(rows: 請求[], commaMoney: boolean): string {
  const headers = [
    "請求番号", "請求日", "部門", "取引先", "件名",
    "請求金額", "消費税", "合計金額", "入金予定日", "入金状況", "備考",
  ];
  const lines = [headers.join(",")];
  for (const r of rows) {
    lines.push(
      [
        csvCell(r.請求番号), csvCell(r.請求日), csvCell(r.部門), csvCell(r.取引先), csvCell(r.件名),
        csvCell(r.請求金額, commaMoney), csvCell(r.消費税, commaMoney), csvCell(r.合計金額, commaMoney),
        csvCell(r.入金予定日), csvCell(r.入金状況), csvCell(r.備考),
      ].join(","),
    );
  }
  return lines.join("\r\n") + "\r\n"; // 業務システムでよくある CRLF
}

async function main(): Promise<void> {
  const inbox = path.join(WORKSPACE_ROOT, "受信データ");
  const misc = path.join(WORKSPACE_ROOT, "未整理");
  fs.mkdirSync(inbox, { recursive: true });
  fs.mkdirSync(misc, { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE_ROOT, "reports"), { recursive: true });

  // --- 7月分: UTF-8 (BOM付き)、金額はカンマなし --------------------------
  const jul = make請求("2026-07", 60, 1);
  fs.writeFileSync(
    path.join(inbox, "請求明細_2026-07.csv"),
    "﻿" + to請求Csv(jul, false),
    "utf-8",
  );

  // --- 8月分: Shift_JIS、金額に3桁区切りカンマあり ------------------------
  const aug = make請求("2026-08", 72, 1);
  fs.writeFileSync(
    path.join(inbox, "請求明細_2026-08.csv"),
    iconv.encode(to請求Csv(aug, true), "Shift_JIS"),
  );

  // --- 取引先マスタ (UTF-8) ------------------------------------------------
  const masterLines = ["取引先コード,取引先名,与信限度額,担当部門,支払サイト"];
  取引先.forEach((name, i) => {
    masterLines.push(
      [`C${String(i + 1).padStart(3, "0")}`, name, randInt(500, 5000) * 10000, pick(部門), pick(["翌月末", "翌々月末", "60日"])].join(","),
    );
  });
  fs.writeFileSync(path.join(inbox, "取引先マスタ.csv"), masterLines.join("\r\n") + "\r\n", "utf-8");

  // --- 入金実績 (Excel、数式セル入り) --------------------------------------
  const wb = new ExcelJS.Workbook();
  wb.creator = "ai-agent-lab sample generator";
  const ws = wb.addWorksheet("入金実績");
  ws.addRow(["入金日", "請求番号", "取引先", "入金額", "手数料", "差引入金額"]);
  const paid = aug.filter((r) => r.入金状況 === "入金済").slice(0, 40);
  paid.forEach((r, idx) => {
    const rowNo = idx + 2;
    const fee = randInt(0, 1) === 1 ? 880 : 0;
    ws.addRow([
      `2026-09-${String(randInt(1, 28)).padStart(2, "0")}`,
      r.請求番号,
      r.取引先,
      r.合計金額,
      fee,
      // 数式セル: 値ではなく式が入っている。result を読まないと空になる
      { formula: `D${rowNo}-E${rowNo}`, result: r.合計金額 - fee },
    ]);
  });
  ws.getRow(1).font = { bold: true };
  ws.columns.forEach((c) => (c.width = 18));
  await wb.xlsx.writeFile(path.join(inbox, "入金実績_2026-08.xlsx"));

  // --- 未整理フォルダに散らかったファイル ----------------------------------
  fs.writeFileSync(
    path.join(misc, "メモ_請求処理.txt"),
    ["8月分の請求は Shift_JIS で届いている。", "未入金の一覧を月初に経理へ提出すること。"].join("\r\n"),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(misc, "請求明細_2026-06_旧.csv"),
    "﻿" + to請求Csv(make請求("2026-06", 20, 1), false),
    "utf-8",
  );

  // 生成結果の確認用サマリ
  const total = aug.reduce((a, r) => a + r.合計金額, 0);
  const unpaid = aug.filter((r) => r.入金状況 !== "入金済");
  const unpaidTotal = unpaid.reduce((a, r) => a + r.合計金額, 0);

  console.log("サンプルデータを生成しました:");
  console.log(`  ${path.join(WORKSPACE_ROOT, "受信データ")}`);
  console.log(`    請求明細_2026-07.csv  ${jul.length}件 (UTF-8 BOM)`);
  console.log(`    請求明細_2026-08.csv  ${aug.length}件 (Shift_JIS, 金額カンマ区切り)`);
  console.log(`    取引先マスタ.csv      ${取引先.length}件`);
  console.log(`    入金実績_2026-08.xlsx ${paid.length}件 (数式セルあり)`);
  console.log(`  ${misc}`);
  console.log("");
  console.log("--- 正解値(エージェントの答え合わせ用) ---");
  console.log(`  2026-08 請求合計   : ${total.toLocaleString("ja-JP")} 円 (${aug.length}件)`);
  console.log(`  2026-08 未入金合計 : ${unpaidTotal.toLocaleString("ja-JP")} 円 (${unpaid.length}件)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
