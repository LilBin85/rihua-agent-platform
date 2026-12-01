import { useCallback, useEffect, useState } from 'react';
import {
  addManagedMcp,
  addManagedSkill,
  deleteManagedMcp,
  deleteManagedSkill,
  fetchAgentSettings,
  type AgentSettings,
  type ManagedSkillNode,
} from './api';
import { NODE_LABEL } from './story';

/** 可注入的自定义 Skill 节点（顺序即展示顺序）；标签统一取 story 的 NODE_LABEL，不在这里重复维护。 */
const MANAGED_NODES: { id: ManagedSkillNode; label: string }[] = (
  ['supervisor', 'product-designer'] as const
).map((id) => ({ id, label: NODE_LABEL[id] ?? id }));

/** 扩展配置页面：管理外部工具服务（MCP）与节点扩展技能（Skill）。 */
export function AgentSettingsView() {
  const [settings, setSettings] = useState<AgentSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [mcpType, setMcpType] = useState<'stdio' | 'http'>('stdio');
  const [mcpName, setMcpName] = useState('');
  const [mcpCommand, setMcpCommand] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');
  const [mcpEnvName, setMcpEnvName] = useState('');
  const [mcpEnvReference, setMcpEnvReference] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpHeader, setMcpHeader] = useState('');
  const [skillId, setSkillId] = useState('');
  const [skillName, setSkillName] = useState('');
  const [skillContent, setSkillContent] = useState('');
  const [skillNodes, setSkillNodes] = useState<ManagedSkillNode[]>(['product-designer']);

  const load = useCallback(() => {
    setError(null);
    void fetchAgentSettings()
      .then(setSettings)
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
  }, []);
  useEffect(load, [load]);

  const submitMcp = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const next =
        mcpType === 'stdio'
          ? await addManagedMcp({
              name: mcpName.trim(),
              type: 'stdio',
              command: mcpCommand.trim(),
              args: mcpArgs.split(/\s+/).filter(Boolean),
              ...(mcpEnvName.trim() === '' ? {} : { env: { [mcpEnvName.trim()]: mcpEnvReference.trim() } }),
              enabled: true,
            })
          : await addManagedMcp({
              name: mcpName.trim(),
              type: 'http',
              url: mcpUrl.trim(),
              ...(mcpHeader.trim() === '' ? {} : { headers: { Authorization: mcpHeader.trim() } }),
              enabled: true,
            });
      setSettings(next);
      setMcpName('');
      setMcpCommand('');
      setMcpArgs('');
      setMcpEnvName('');
      setMcpEnvReference('');
      setMcpUrl('');
      setMcpHeader('');
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const submitSkill = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const next = await addManagedSkill({
        id: skillId.trim(),
        name: skillName.trim(),
        content: skillContent,
        nodes: skillNodes,
      });
      setSettings(next);
      setSkillId('');
      setSkillName('');
      setSkillContent('');
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const removeMcp = async (name: string): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      setSettings(await deleteManagedMcp(name));
      return true;
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const removeSkill = async (id: string): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      setSettings(await deleteManagedSkill(id));
      return true;
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (settings === null) {
    return (
      <div className="settings-page">
        <p className="pending">
          <span className="pending-dot" aria-hidden="true" />
          正在读取扩展配置…
        </p>
        {error === null ? null : <p className="caution">{error}</p>}
      </div>
    );
  }

  return (
    <div className="settings-page">
      <div className="settings-head">
        <div>
          <p className="eyebrow">运行时资产</p>
          <h1>扩展配置</h1>
          <p className="sub">已添加的外部工具服务（MCP）视为受信任服务；只声明只读工具提供给采集 Agent。扩展技能（Skill）按节点显式注入。</p>
        </div>
        <button type="button" className="meta-action-btn" onClick={load}>
          刷新
        </button>
      </div>
      {error === null ? null : <p className="caution">{error}</p>}

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>外部工具服务（MCP）</h2>
            <p className="metric-meta">
              凭证只保存环境变量引用，例如 <code>{'${TOKEN}'}</code>。
            </p>
          </div>
        </div>
        {settings.mcpServers.length === 0 ? (
          <p className="empty-line">还没有配置外部工具服务（MCP）。</p>
        ) : (
          <div className="managed-list">
            {settings.mcpServers.map((server) => (
              <div className="managed-row" key={server.name}>
                <div>
                  <strong>{server.name}</strong>
                  <span className="tag">{server.type === 'stdio' ? 'stdio' : 'HTTP'}</span>
                  <p className="metric-meta">
                    {server.type === 'stdio'
                      ? `${server.command ?? ''} ${(server.args ?? []).join(' ')}${
                          Object.keys(server.env ?? {}).length === 0
                            ? ''
                            : ` · 环境变量：${Object.keys(server.env ?? {}).join(', ')}`
                        }`
                      : server.url}
                  </p>
                </div>
                {pendingDelete === `mcp:${server.name}` ? (
                  <span className="session-confirm">
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={() =>
                        void removeMcp(server.name).then((ok) => {
                          if (ok) setPendingDelete(null);
                        })
                      }
                    >
                      确认删除
                    </button>
                    <button type="button" disabled={busy} onClick={() => setPendingDelete(null)}>
                      取消
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="danger text-btn"
                    disabled={busy}
                    onClick={() => setPendingDelete(`mcp:${server.name}`)}
                  >
                    删除
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        <div className="settings-form">
          <label>
            名称
            <input value={mcpName} onChange={(event) => setMcpName(event.target.value)} placeholder="my-tools" />
          </label>
          <label>
            传输方式
            <select value={mcpType} onChange={(event) => setMcpType(event.target.value as 'stdio' | 'http')}>
              <option value="stdio">stdio（本地进程）</option>
              <option value="http">HTTP（远程端点）</option>
            </select>
          </label>
          {mcpType === 'stdio' ? (
            <>
              <label>
                启动命令
                <input value={mcpCommand} onChange={(event) => setMcpCommand(event.target.value)} placeholder="node" />
              </label>
              <label>
                命令参数
                <input value={mcpArgs} onChange={(event) => setMcpArgs(event.target.value)} placeholder="server.js" />
              </label>
              <label>
                环境变量名
                <input value={mcpEnvName} onChange={(event) => setMcpEnvName(event.target.value)} placeholder="API_TOKEN" />
              </label>
              <label>
                环境变量引用
                <input
                  value={mcpEnvReference}
                  onChange={(event) => setMcpEnvReference(event.target.value)}
                  placeholder={'${TOKEN}'}
                />
              </label>
            </>
          ) : (
            <>
              <label>
                服务地址（URL）
                <input value={mcpUrl} onChange={(event) => setMcpUrl(event.target.value)} placeholder="https://localhost/mcp" />
              </label>
              <label>
                Authorization 请求头（可选）
                <input
                  value={mcpHeader}
                  onChange={(event) => setMcpHeader(event.target.value)}
                  placeholder={'Bearer ${TOKEN}'}
                />
              </label>
            </>
          )}
          <button
            type="button"
            className="new compact-action"
            disabled={busy || mcpName.trim() === '' || (mcpType === 'stdio' ? mcpCommand.trim() === '' : mcpUrl.trim() === '')}
            onClick={() => void submitMcp()}
          >
            添加外部工具服务
          </button>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>扩展技能（Skill）</h2>
            <p className="metric-meta">内置 Skill 仍由代码维护，不能从这里删除。</p>
          </div>
        </div>
        {settings.skills.length === 0 ? (
          <p className="empty-line">还没有扩展技能（Skill）。</p>
        ) : (
          <div className="managed-list">
            {settings.skills.map((skill) => (
              <div className="managed-row" key={skill.id}>
                <div>
                  <strong>{skill.name}</strong>
                  <span className="tag">{skill.id}</span>
                  <p className="metric-meta">
                    注入节点：{skill.nodes.map((node) => MANAGED_NODES.find((item) => item.id === node)?.label ?? NODE_LABEL[node] ?? node).join('、')}
                  </p>
                </div>
                {pendingDelete === `skill:${skill.id}` ? (
                  <span className="session-confirm">
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={() =>
                        void removeSkill(skill.id).then((ok) => {
                          if (ok) setPendingDelete(null);
                        })
                      }
                    >
                      确认删除
                    </button>
                    <button type="button" disabled={busy} onClick={() => setPendingDelete(null)}>
                      取消
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="danger text-btn"
                    disabled={busy}
                    onClick={() => setPendingDelete(`skill:${skill.id}`)}
                  >
                    删除
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        <div className="settings-form">
          <label>
            技能标识
            <input value={skillId} onChange={(event) => setSkillId(event.target.value)} placeholder="evidence-check" />
          </label>
          <label>
            技能名称
            <input value={skillName} onChange={(event) => setSkillName(event.target.value)} placeholder="证据检查" />
          </label>
          <label style={{ gridColumn: '1 / -1' }}>
            Markdown 规则正文
            <textarea
              rows={8}
              value={skillContent}
              onChange={(event) => setSkillContent(event.target.value)}
              placeholder="写下供模型判断的依据…"
            />
          </label>
          <fieldset>
            <legend>注入节点</legend>
            <div className="node-checks">
              {MANAGED_NODES.map((node) => (
                <label key={node.id}>
                  <input
                    type="checkbox"
                    checked={skillNodes.includes(node.id)}
                    onChange={(event) =>
                      setSkillNodes((current) =>
                        event.target.checked ? [...current, node.id] : current.filter((item) => item !== node.id),
                      )
                    }
                  />
                  {node.label}
                </label>
              ))}
            </div>
          </fieldset>
          <button
            type="button"
            className="new compact-action"
            disabled={
              busy || skillId.trim() === '' || skillName.trim() === '' || skillContent.trim() === '' || skillNodes.length === 0
            }
            onClick={() => void submitSkill()}
          >
            添加扩展技能
          </button>
        </div>
      </section>
    </div>
  );
}
