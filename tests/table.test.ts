/**
 * 表データの読み込みと集計のテスト。
 *
 * エージェントの答えが信用できるかは、結局このレイヤが正しいかで決まる。
 * LLM の出力は毎回変わるが、ここは変わってはいけない。
 */
import { describe, it, expect } from "vitest";
import {
  parseCsv,
  parseNumberLoose,
  decodeTextAuto,
  sumExact,
  aggregate,
  type Table,
} from "../src/lib/table.js";
import iconv from "iconv-lite";

describe("parseCsv", () => {
  it("単純な行を分解する", () => {
    expect(parseCsv("a,b,c\n1,2,3")).toEqual([
      ["a", "b", "c"],
      ["1", "2", "3"],
    ]);
  });

  it("CRLF を行末として扱う", () => {
    expect(parseCsv("a,b\r\n1,2\r\n")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  it("クォート内のカンマを分割しない", () => {
    expect(parseCsv('a,b\n"x, y",2')).toEqual([
      ["a", "b"],
      ["x, y", "2"],
    ]);
  });

  it("クォート内の改行を1セルとして保持する", () => {
    expect(parseCsv('備考,額\n"1行目\n2行目",100')).toEqual([
      ["備考", "額"],
      ["1行目\n2行目", "100"],
    ]);
  });

  it('"" を1個の " として展開する', () => {
    expect(parseCsv('a\n"彼は""はい""と言った"')).toEqual([
      ["a"],
      ['彼は"はい"と言った'],
    ]);
  });
});

describe("parseNumberLoose", () => {
  it.each([
    ["1234", 1234],
    ["1,234", 1234],
    ["¥1,234,567", 1234567],
    ["1234円", 1234],
    ["-500", -500],
    ["12.5", 12.5],
    ["１２３４", 1234], // 全角
    ["  42  ", 42],
  ])("%s -> %s", (input, expected) => {
    expect(parseNumberLoose(input)).toBe(expected);
  });

  it.each(["", "未定", "N/A", "12-34", "1.2.3"])("数値でない %s は null", (input) => {
    expect(parseNumberLoose(input)).toBeNull();
  });
});

describe("decodeTextAuto", () => {
  it("UTF-8 BOM を取り除いて判定する", () => {
    const buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("部門,金額", "utf-8")]);
    const { text, encoding } = decodeTextAuto(buf);
    expect(encoding).toBe("utf-8-bom");
    expect(text).toBe("部門,金額");
  });

  it("BOM なし UTF-8 をそのまま読む", () => {
    const { text, encoding } = decodeTextAuto(Buffer.from("部門,金額", "utf-8"));
    expect(encoding).toBe("utf-8");
    expect(text).toBe("部門,金額");
  });

  it("Shift_JIS を自動判別して読む", () => {
    const buf = iconv.encode("部門,金額\n営業1部,1000", "Shift_JIS");
    const { text, encoding } = decodeTextAuto(buf);
    expect(encoding).toBe("shift_jis");
    expect(text).toContain("営業1部");
  });
});

describe("sumExact", () => {
  it("浮動小数点の誤差を出さない", () => {
    // 素朴な reduce だと 0.30000000000000004 になる
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(sumExact([0.1, 0.2])).toBe(0.3);
  });

  it("消費税のような小数を大量に足しても誤差が出ない", () => {
    const values = Array.from({ length: 1000 }, () => 0.01);
    expect(sumExact(values)).toBe(10);
  });

  it("整数はそのまま足す", () => {
    expect(sumExact([100, 200, 300])).toBe(600);
  });

  it("空配列は 0", () => {
    expect(sumExact([])).toBe(0);
  });
});

const sample: Table = {
  columns: ["部門", "取引先", "金額", "状況"],
  rows: [
    { 部門: "営業1部", 取引先: "A社", 金額: 1000, 状況: "未入金" },
    { 部門: "営業1部", 取引先: "B社", 金額: 2000, 状況: "入金済" },
    { 部門: "営業2部", 取引先: "A社", 金額: 5000, 状況: "未入金" },
    { 部門: "営業2部", 取引先: "C社", 金額: "3,000", 状況: "未入金" }, // カンマ付き文字列
  ],
  source: "sample",
  rowCount: 4,
  truncated: false,
};

describe("aggregate", () => {
  it("グループ別に件数と合計を出す", () => {
    const r = aggregate(sample, { groupBy: ["部門"], sum: ["金額"] });
    expect(r.groups).toHaveLength(2);
    // 合計の降順に並ぶ
    expect(r.groups[0]!.key["部門"]).toBe("営業2部");
    expect(r.groups[0]!.sums["金額"]).toBe(8000); // 5000 + "3,000"
    expect(r.groups[1]!.sums["金額"]).toBe(3000);
    expect(r.grandTotals["金額"]).toBe(11000);
  });

  it("フィルタで絞り込める", () => {
    const r = aggregate(sample, {
      groupBy: ["部門"],
      sum: ["金額"],
      filters: [{ column: "状況", op: "eq", value: "未入金" }],
    });
    expect(r.matchedRows).toBe(3);
    expect(r.grandTotals["金額"]).toBe(9000);
  });

  it("大小比較のフィルタはカンマ付き文字列も数値として扱う", () => {
    const r = aggregate(sample, {
      groupBy: [],
      sum: ["金額"],
      filters: [{ column: "金額", op: "gte", value: 3000 }],
    });
    expect(r.matchedRows).toBe(2); // 5000 と "3,000"
    expect(r.grandTotals["金額"]).toBe(8000);
  });

  it("groupBy が空なら全体で1グループになる", () => {
    const r = aggregate(sample, { groupBy: [], sum: ["金額"] });
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0]!.count).toBe(4);
  });

  it("複数列でグループ化できる", () => {
    const r = aggregate(sample, { groupBy: ["部門", "取引先"], sum: ["金額"] });
    expect(r.groups).toHaveLength(4);
  });

  it("平均を出せる", () => {
    const r = aggregate(sample, { groupBy: ["部門"], avg: ["金額"] });
    const eigyo1 = r.groups.find((g) => g.key["部門"] === "営業1部")!;
    expect(eigyo1.avgs["金額"]).toBe(1500);
  });

  it("存在しない列を指定したら、どの列があるかを添えて失敗する", () => {
    expect(() => aggregate(sample, { groupBy: ["部署"], sum: ["金額"] })).toThrow(
      /列が存在しません: 部署.*部門/s,
    );
  });

  it("同じ入力なら常に同じ順序で返る(決定論的)", () => {
    const a = JSON.stringify(aggregate(sample, { groupBy: ["部門"], sum: ["金額"] }));
    const b = JSON.stringify(aggregate(sample, { groupBy: ["部門"], sum: ["金額"] }));
    expect(a).toBe(b);
  });
});
