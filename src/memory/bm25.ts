/**
 * v1 检索打分的词法部分（裁决 #19：CJK 二元 BM25，不引向量库/图库）。
 */

/** 连续汉字 / 连续字母数字：标点、空白只作分隔，不跨段拼字。 */
const TOKEN_RUN = /[\p{Script=Han}]+|[a-zA-Z0-9]+/gu;

/**
 * 连续汉字切二元组、连续字母数字切小写整词。
 *
 * 旧实现先 `match(/\p{Script=Han}/gu)` 再取相邻对，会把标点两侧的汉字粘成假 token
 * （`外膜，溶解` → `膜溶`），产生 query 永远命中不了的噪声（M8-1）。
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const run of text.match(TOKEN_RUN) ?? []) {
    if (!/^\p{Script=Han}/u.test(run)) {
      tokens.push(run.toLowerCase());
      continue;
    }
    const chars = Array.from(run);
    if (chars.length === 1) {
      tokens.push(chars[0]!);
      continue;
    }
    for (let i = 0; i + 1 < chars.length; i += 1) {
      tokens.push(chars[i]! + chars[i + 1]!);
    }
  }
  return tokens;
}

export interface Bm25Match {
  /** 除以本批最大值的 0..1 归一化分（批量相关，只用于排序）。 */
  readonly score: number;
  /** 命中的不同 query 词数（与批量无关，绝对门槛用）。 */
  readonly overlap: number;
}

const K1 = 1.2;
const B = 0.75;

/**
 * 标准 BM25：query 与每篇文档的词法匹配分 + 命中词数。
 * 归一化分无任何重叠时全为 0，调用方据此弃答。
 */
export function bm25Scores(
  query: string,
  docs: readonly { id: string; text: string }[],
): Map<string, Bm25Match> {
  const queryTokens = new Set(tokenize(query));
  const docTokens = docs.map((doc) => tokenize(doc.text));
  const avgLen = docTokens.reduce((sum, tokens) => sum + tokens.length, 0) / Math.max(docs.length, 1);

  const matches = new Map<string, Bm25Match>();
  let max = 0;
  for (let i = 0; i < docs.length; i += 1) {
    const doc = docs[i]!;
    const tokens = docTokens[i]!;
    if (tokens.length === 0) {
      matches.set(doc.id, { score: 0, overlap: 0 });
      continue;
    }
    const tf = new Map<string, number>();
    for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);

    let score = 0;
    let overlap = 0;
    for (const term of queryTokens) {
      const freq = tf.get(term);
      if (freq === undefined) continue;
      overlap += 1;
      const df = docTokens.filter((candidate) => candidate.includes(term)).length;
      const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
      score += idf * ((freq * (K1 + 1)) / (freq + K1 * (1 - B + (B * tokens.length) / avgLen)));
    }
    matches.set(doc.id, { score, overlap });
    if (score > max) max = score;
  }

  if (max > 0) {
    for (const [id, match] of matches) {
      matches.set(id, { ...match, score: match.score / max });
    }
  }
  return matches;
}
