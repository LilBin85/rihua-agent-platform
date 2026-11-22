import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readJsonDocument, writeJsonDocument } from '../src/core/agent-settings.js';

const tempDirs: string[] = [];
function settingsPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-settings-'));
  tempDirs.push(dir);
  return path.join(dir, 'agent-settings.json');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('通用本地 JSON 设置存储', () => {
  it('读取缺失文档为空对象并原子写入 JSON', () => {
    const file = settingsPath();
    expect(readJsonDocument(file)).toEqual({});
    writeJsonDocument(file, { mcpServers: [], skills: [] });
    expect(readJsonDocument(file)).toEqual({ mcpServers: [], skills: [] });
    expect(fs.existsSync(`${file}.tmp-${process.pid}`)).toBe(false);
  });

  it('损坏 JSON 显式报错，不伪装为空配置', () => {
    const file = settingsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{broken', 'utf8');
    expect(() => readJsonDocument(file)).toThrow(/解析失败/);
  });
});
