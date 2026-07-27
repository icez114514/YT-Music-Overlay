type ChineseConverter = (value: string) => string;

let toSimplifiedChinese: ChineseConverter | null = null;

function getToSimplifiedChinese(): ChineseConverter {
  if (!toSimplifiedChinese) {
    const OpenCC = require("opencc-js") as {
      Converter: (options: { from: string; to: string }) => ChineseConverter;
    };
    toSimplifiedChinese = OpenCC.Converter({ from: "tw", to: "cn" });
  }
  return toSimplifiedChinese;
}

function normalizeTitle(value: string): string {
  return getToSimplifiedChinese()(value)
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, "");
}

export function titlesMatchAcrossChineseScripts(left: string, right: string): boolean {
  const normalizedLeft = normalizeTitle(left.slice(0, 500));
  const normalizedRight = normalizeTitle(right.slice(0, 500));
  if (!normalizedLeft || !normalizedRight) {
    return false;
  }

  const shorter = normalizedLeft.length <= normalizedRight.length ? normalizedLeft : normalizedRight;
  const longer = normalizedLeft.length > normalizedRight.length ? normalizedLeft : normalizedRight;
  return longer.includes(shorter);
}
