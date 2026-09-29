/**
 * 表データ(CSV / XLSX)の読み込みと集計。
 *
 * 設計の要:「数を数える・足す」は絶対に LLM にやらせない。
 * LLM に任せるのは「どのファイルを、どの列で、どうグループ化するか」の判断だけで、
 * 実際の計算はこの純粋な TypeScript 関数が行う。
 * こうしておくと結果が決定論的になり、単体テストで担保できる。
 */
import fs from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";

/** 1行 = 列名 -> セル値 */
export type Row = Record<string, string | number | null>;

export interface Table {
  /** 列名(ファイル上の並び順を保つ) */
  columns: string[];
  rows: Row[];
  /** 読み込み元(ワークスペース相対の表示名) */
  source: string;
  /** 実際に読み込んだ行数 */
  rowCount: number;
  /** limit で打ち切った場合 true */
  truncated: boolean;
  /** CSV のとき、判定した文字コード */
  encoding?: "utf-8" | "utf-8-bom" | "shift_jis";
}

// ---------------------------------------------------------------------------
// 文字コード
// ---------------------------------------------------------------------------

/**
 * 日本の業務 CSV は UTF-8 と Shift_JIS が混在する。
 * BOM → 厳密 UTF-8 デコード → 失敗したら Shift_JIS、の順で判定する。
 * Node.js 20 以降は full-icu 同梱なので TextDecoder("shift_jis") が使える。
 */
export function decodeTextAuto(buf: Buffer): {
  text: string;
  encoding: "utf-8" | "utf-8-bom" | "shift_jis";
} {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return {
      text: new TextDecoder("utf-8").decode(buf.subarray(3)),
      encoding: "utf-8-bom",
    };
  }
  try {
    // fatal: true にすると不正なバイト列で例外になる = UTF-8 でないと判定できる
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return { text, encoding: "utf-8" };
  } catch {
    return {
      text: new TextDecoder("shift_jis").decode(buf),
      encoding: "shift_jis",
    };
  }
}

// ---------------------------------------------------------------------------
// CSV パーサ
// ---------------------------------------------------------------------------

/**
 * RFC4180 準拠の最小 CSV パーサ。
 * ダブルクォート内のカンマ・改行・エスケープ("")を扱う。
 * 「split(',') で済ませる」と、住所や備考欄で必ず破綻する。
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    row.push(field);
    field = "";
    rows.push(row);
    row = [];
  };

  while (i < text.length) {
    const ch = text[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'; // "" は 1 個の " を表すエスケープ
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === ",") {
      pushField();
      i += 1;
      continue;
    }
    if (ch === "\r") {
      // CRLF も LF も行末として扱う
      if (text[i + 1] === "\n") i += 1;
      pushRow();
      i += 1;
      continue;
    }
    if (ch === "\n") {
      pushRow();
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }

  // 末尾に改行が無い場合の最終行
  if (field !== "" || row.length > 0) pushRow();

  return rows;
}

/** "1,234" "¥1,234" "1234円" などを数値化。数値に見えなければ null */
export function parseNumberLoose(value: string): number | null {
  const cleaned = value
    .trim()
    .replace(/[,\s¥￥円]/g, "")
    // 全角数字・記号を半角へ
    .replace(/[０-９．＋－]/g, (c) =>
      String.fromCharCode(c.charCodeAt(0) - 0xfee0),
    );
  if (cleaned === "") return null;
  if (!/^[+-]?\d+(\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** セル文字列を、数値に見えるなら number、そうでなければ string にする */
function coerceCell(value: string): string | number | null {
  if (value === "") return null;
  const n = parseNumberLoose(value);
  return n === null ? value : n;
}

// ---------------------------------------------------------------------------
// 読み込み
// ---------------------------------------------------------------------------

export interface ReadTableOptions {
  /** 読み込む最大行数(ヘッダを除く)。既定 5000 */
  limit?: number;
  /** XLSX のときに読むシート名。未指定なら先頭シート */
  sheet?: string;
  /** 表示用の source 名 */
  displayName?: string;
}

/** 絶対パスの CSV / XLSX を読み込んで Table にする */
export async function readTable(
  absolutePath: string,
  options: ReadTableOptions = {},
): Promise<Table> {
  const limit = options.limit ?? 5000;
  const source = options.displayName ?? path.basename(absolutePath);
  const ext = path.extname(absolutePath).toLowerCase();

  if (ext === ".csv" || ext === ".txt" || ext === ".tsv") {
    return readCsvTable(absolutePath, limit, source);
  }
  if (ext === ".xlsx" || ext === ".xlsm") {
    return readXlsxTable(absolutePath, limit, source, options.sheet);
  }
  throw new Error(
    `対応していない拡張子です: ${ext}(対応: .csv .tsv .txt .xlsx .xlsm)`,
  );
}

function readCsvTable(
  absolutePath: string,
  limit: number,
  source: string,
): Table {
  const { text, encoding } = decodeTextAuto(fs.readFileSync(absolutePath));
  const matrix = parseCsv(text).filter(
    (r) => !(r.length === 1 && r[0]?.trim() === ""),
  );

  if (matrix.length === 0) {
    return { columns: [], rows: [], source, rowCount: 0, truncated: false, encoding };
  }

  const columns = (matrix[0] ?? []).map((c, idx) => c.trim() || `列${idx + 1}`);
  const body = matrix.slice(1);
  const truncated = body.length > limit;
  const rows: Row[] = body.slice(0, limit).map((cells) => {
    const row: Row = {};
    columns.forEach((col, idx) => {
      row[col] = coerceCell(cells[idx] ?? "");
    });
    return row;
  });

  return { columns, rows, source, rowCount: rows.length, truncated, encoding };
}

async function readXlsxTable(
  absolutePath: string,
  limit: number,
  source: string,
  sheetName?: string,
): Promise<Table> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(absolutePath);

  const ws = sheetName ? wb.getWorksheet(sheetName) : wb.worksheets[0];
  if (!ws) {
    const names = wb.worksheets.map((w) => w.name).join(", ");
    throw new Error(
      `シートが見つかりません: ${sheetName ?? "(先頭シート)"} / 存在するシート: ${names}`,
    );
  }

  const headerRow = ws.getRow(1);
  const columns: string[] = [];
  headerRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    const v = cellToPrimitive(cell.value);
    columns.push(v === null || v === "" ? `列${colNumber}` : String(v));
  });

  const rows: Row[] = [];
  let truncated = false;
  for (let r = 2; r <= ws.rowCount; r++) {
    if (rows.length >= limit) {
      truncated = true;
      break;
    }
    const excelRow = ws.getRow(r);
    const row: Row = {};
    let hasValue = false;
    columns.forEach((col, idx) => {
      const v = cellToPrimitive(excelRow.getCell(idx + 1).value);
      row[col] = v;
      if (v !== null && v !== "") hasValue = true;
    });
    if (hasValue) rows.push(row);
  }

  return { columns, rows, source, rowCount: rows.length, truncated };
}

/** ExcelJS のセル値(数式・リッチテキスト・日付など)を素の値に落とす */
function cellToPrimitive(value: ExcelJS.CellValue): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    // 数式セルは { formula, result } 形式。表示値である result を採る
    if ("result" in value && value.result !== undefined) {
      return cellToPrimitive(value.result as ExcelJS.CellValue);
    }
    // リッチテキストは断片の連結
    if ("richText" in value && Array.isArray(value.richText)) {
      return value.richText.map((t) => t.text).join("");
    }
    if ("text" in value && typeof value.text === "string") return value.text;
  }
  return String(value);
}

// ---------------------------------------------------------------------------
// 集計
// ---------------------------------------------------------------------------

export interface AggregateSpec {
  /** グループ化する列(複数可、空配列なら全体で1グループ) */
  groupBy: string[];
  /** 合計する列 */
  sum?: string[];
  /** 平均を出す列 */
  avg?: string[];
  /** 絞り込み条件(すべて満たす行だけを対象にする) */
  filters?: Filter[];
}

export interface Filter {
  column: string;
  op: "eq" | "ne" | "contains" | "gt" | "gte" | "lt" | "lte";
  value: string | number;
}

export interface AggregateResult {
  groups: AggregateGroup[];
  /** 集計対象になった行数 */
  matchedRows: number;
  /** 元の行数 */
  totalRows: number;
  /** 合計列の総計 */
  grandTotals: Record<string, number>;
}

export interface AggregateGroup {
  key: Record<string, string>;
  count: number;
  sums: Record<string, number>;
  avgs: Record<string, number>;
}

/**
 * 小数を含む合計で誤差を出さないための整数化加算。
 *
 * 0.1 + 0.2 === 0.30000000000000004 になるのが IEEE754 の仕様で、
 * 金額を扱う集計ではこれがそのまま帳簿の1円ズレになる。
 * いったん最大小数桁数だけ 10^n 倍して整数で足し、最後に戻す。
 */
export function sumExact(values: number[]): number {
  if (values.length === 0) return 0;
  let maxDecimals = 0;
  for (const v of values) {
    const s = String(v);
    const dot = s.indexOf(".");
    if (dot >= 0) {
      const d = s.length - dot - 1;
      if (d > maxDecimals) maxDecimals = d;
    }
  }
  if (maxDecimals === 0) {
    return values.reduce((a, b) => a + b, 0);
  }
  const scale = 10 ** maxDecimals;
  const scaledSum = values.reduce((a, b) => a + Math.round(b * scale), 0);
  return scaledSum / scale;
}

function matchFilter(row: Row, f: Filter): boolean {
  const cell = row[f.column];
  if (cell === undefined) return false;

  switch (f.op) {
    case "eq":
      return String(cell) === String(f.value);
    case "ne":
      return String(cell) !== String(f.value);
    case "contains":
      return String(cell ?? "").includes(String(f.value));
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const a = typeof cell === "number" ? cell : parseNumberLoose(String(cell ?? ""));
      const b =
        typeof f.value === "number" ? f.value : parseNumberLoose(String(f.value));
      if (a === null || b === null) return false;
      if (f.op === "gt") return a > b;
      if (f.op === "gte") return a >= b;
      if (f.op === "lt") return a < b;
      return a <= b;
    }
  }
}

/** Table を仕様どおりに集計する。完全に決定論的 */
export function aggregate(table: Table, spec: AggregateSpec): AggregateResult {
  const known = new Set(table.columns);
  for (const col of [...spec.groupBy, ...(spec.sum ?? []), ...(spec.avg ?? [])]) {
    if (!known.has(col)) {
      throw new Error(
        `列が存在しません: ${col} / 存在する列: ${table.columns.join(", ")}`,
      );
    }
  }

  const filters = spec.filters ?? [];
  const matched = table.rows.filter((row) => filters.every((f) => matchFilter(row, f)));

  // グループ化。キーは JSON 化して安定させる
  const buckets = new Map<string, { key: Record<string, string>; rows: Row[] }>();
  for (const row of matched) {
    const key: Record<string, string> = {};
    for (const col of spec.groupBy) key[col] = String(row[col] ?? "(未設定)");
    const id = JSON.stringify(spec.groupBy.map((c) => key[c]));
    let bucket = buckets.get(id);
    if (!bucket) {
      bucket = { key, rows: [] };
      buckets.set(id, bucket);
    }
    bucket.rows.push(row);
  }

  const numericOf = (rows: Row[], col: string): number[] =>
    rows
      .map((r) => {
        const v = r[col];
        if (typeof v === "number") return v;
        if (typeof v === "string") return parseNumberLoose(v);
        return null;
      })
      .filter((v): v is number => v !== null);

  const groups: AggregateGroup[] = [...buckets.values()].map((bucket) => {
    const sums: Record<string, number> = {};
    for (const col of spec.sum ?? []) sums[col] = sumExact(numericOf(bucket.rows, col));
    const avgs: Record<string, number> = {};
    for (const col of spec.avg ?? []) {
      const nums = numericOf(bucket.rows, col);
      avgs[col] = nums.length === 0 ? 0 : sumExact(nums) / nums.length;
    }
    return { key: bucket.key, count: bucket.rows.length, sums, avgs };
  });

  // 合計列の降順 → キーの昇順で並べ、出力を安定させる
  const primarySum = (spec.sum ?? [])[0];
  groups.sort((a, b) => {
    if (primarySum) {
      const diff = (b.sums[primarySum] ?? 0) - (a.sums[primarySum] ?? 0);
      if (diff !== 0) return diff;
    }
    return JSON.stringify(a.key).localeCompare(JSON.stringify(b.key));
  });

  const grandTotals: Record<string, number> = {};
  for (const col of spec.sum ?? []) {
    grandTotals[col] = sumExact(groups.map((g) => g.sums[col] ?? 0));
  }

  return {
    groups,
    matchedRows: matched.length,
    totalRows: table.rows.length,
    grandTotals,
  };
}
