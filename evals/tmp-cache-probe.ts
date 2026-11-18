// 一次性探针：直连智谱 API，打印完整 usage，判定隐式上下文缓存是否命中
process.loadEnvFile(new URL('../.env', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const apiKey = process.env.ZHIPU_API_KEY;
if (apiKey === undefined) throw new Error('ZHIPU_API_KEY 未配置');

const filler = Array.from(
  { length: 400 },
  (_, i) =>
    `规则${i + 1}：这是一条用于填充前缀长度的稳定说明文本，内容本身不重要，但必须逐字相同才能命中缓存。额外补充一句说明以增加长度，再补一句。`,
).join('\n');
const system = `你是测试节点，请严格按知识库回答。\n【知识库开始】\n${filler}\n【知识库结束】`;

const model = process.argv[2] ?? 'glm-5.3-flash';
const body = {
  model,
  thinking: { type: 'enabled' },
  reasoning_effort: 'low',
  max_tokens: 50,
  messages: [
    { role: 'system', content: system },
    { role: 'user', content: '只回答两个字：收到' },
  ],
};

for (let i = 1; i <= 3; i += 1) {
  const response = await fetch('https://open.bigmodel.cn/api/paas/v4/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await response.json()) as Record<string, unknown>;
  const usage = data.usage as
    | { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: Record<string, number> }
    | undefined;
  if (data.error !== undefined) {
    console.log(`第${i}次 error: ${JSON.stringify(data.error)}`);
  } else {
    console.log(
      `第${i}次: prompt=${usage?.prompt_tokens} completion=${usage?.completion_tokens} details=${JSON.stringify(usage?.prompt_tokens_details)}`,
    );
  }
  if (i < 3) await new Promise((resolve) => setTimeout(resolve, 20_000));
}
