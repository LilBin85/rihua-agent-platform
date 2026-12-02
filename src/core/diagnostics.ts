/**
 * 通用诊断原语（零业务语义，R-LAY-01）：
 * 缺口去重与 PII 脱敏在 supervisor / 各子 Agent / dry-run 之间共用同一份实现。
 */

const PII_PATTERNS: readonly RegExp[] = [
  /(?<!\d)1[3-9]\d{9}(?!\d)/g,
  /[\w.+-]+@[\w-]+\.[\w.-]+/g,
  /(?<!\d)\d{17}[\dXx](?!\d)/g,
];

/** 手机号 / 邮箱 / 身份证号统一替换为占位符（正则与替换文本不得改动）。 */
export function scrubPii(text: string): string {
  return PII_PATTERNS.reduce((cleaned, pattern) => cleaned.replace(pattern, '[已脱敏]'), text);
}

/** 追加去重后的缺口：空白串丢弃，按 trim 后文本去重并原样写入。 */
export function pushUniqueGap(target: string[], gap: string): void {
  const trimmed = gap.trim();
  if (trimmed.length > 0 && !target.includes(trimmed)) {
    target.push(trimmed);
  }
}
