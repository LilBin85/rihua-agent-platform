import fs from 'node:fs';
import path from 'node:path';

/** 真实模式入口：`<cwd>/.env` 存在时加载；Node 不自动读 .env，且已存在的环境变量优先。 */
export function loadLocalEnv(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
}
