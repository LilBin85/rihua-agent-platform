/**
 * v1 检索打分的词法部分（裁决 #19：CJK 二元 BM25，不引向量库/图库）。
 */

/** CJK 文本切二元组，ASCII 词小写整词；纯标点/空白丢弃。 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const ascii of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    tokens.push(ascii);
  }
  const han = text.match(/\p{Script=Han}/gu) ?? [];
  for (let i = 0; i + 1 < han.length; i += 1) {
    tokens.push(han[i]! + han[i + 1]!);
  }
  if (han.length === 1) tokens.push(han[0]!);
  return tokens;
}

const K1 = 1.2;
const B = 0.75;

/**
 * 标准 BM25：query 与每篇文档的词法匹配分。
 * 返回 0..1 的归一化分（除以最大值；无任何重叠时全为 0，调用方据此弃答）。
 */
export function bm25Scores(query: string, docs: readonly { id: string; text: string }[]): Map<string, number> {
  const queryTokens = new Set(tokenize(query));
  const docTokens = docs.map((doc) => tokenize(`${doc.text}`));
  const avgLen = docTokens.reduce((sum, t) => sum + t.length, 0) / Math.max(docs.length, 1);

  const scores = new Map<string, number>();
  let max = 0;
  for (let i = 0; i < docs.length; i += 1) {
    const doc = docs[i]!;
    const tokens = docTokens[i]!;
    if (tokens.length === 0) {
      scores.set(doc.id, 0);
      continue;
    }
    const tf = new Map<string, number>();
    for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);

    let score = 0;
    for (const term of queryTokens) {
      const freq = tf.get(term);
      if (freq === undefined) continue;
      const df = docs.filter((_, j) => docTokens[j]!.includes(term)).length;
      const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
      score += idf * ((freq * (K1 + 1)) / (freq + K1 * (1 - B + (B * tokens.length) / avgLen)));
    }
    scores.set(doc.id, score);
    if (score > max) max = score;
  }

  if (max > 0) {
    for (const [id, score] of scores) scores.set(id, score / max);
  }
  return scores;
}
