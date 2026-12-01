import {
  CITATION_COVERAGE_THRESHOLD,
  FINAL_REPORT_FILE,
  INSIGHTS_FILE,
  PRD_CHECKLIST_TOTAL,
  PRD_FILE,
  FEATURES_FILE,
  PROTOTYPE_BRIEF_FILE,
  REPORT_DISCLAIMER_TEXT,
  UNVERIFIED_DATA_TAG,
  UPSTREAM_DATA_QUERIES_FILE,
  UPSTREAM_REVIEWS_FILE,
} from './constants.js';
import type {
  Insight,
  Insights,
  Prd,
  ReportValidationResult,
  UpstreamDataQueries,
  UpstreamQueryRecord,
} from './types.js';

/**
 * 确定性产物渲染器（R-NOD-03 / R-DAT-04）：
 * 所有 Markdown 与 JSON 均从同一份结构化数据及代码校验结果渲染，模型不改算数字。
 */

const INSIGHT_KIND_TITLES: Record<Insight['kind'], string> = {
  opportunity: '机会点',
  negative_attribution: '差评归因',
  priority: '需求优先级',
};

function formatRawCell(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

function collectQueryColumns(record: UpstreamQueryRecord): string[] {
  const ordered = [...record.evidence.dimensions];
  if (record.evidence.granularity !== undefined && !ordered.includes('period')) {
    ordered.push('period');
  }
  if (!ordered.includes('value')) {
    ordered.push('value');
  }
  if (record.evidence.comparison !== undefined) {
    if (!ordered.includes('previous_value')) ordered.push('previous_value');
    if (!ordered.includes('growth')) ordered.push('growth');
  }
  for (const row of record.rows) {
    for (const key of Object.keys(row)) {
      if (!ordered.includes(key)) ordered.push(key);
    }
  }
  return ordered;
}

/**
 * 直接从 `data/queries.json` 渲染数据中台事实表，原样保留数值与 `queryId`，不经模型改算。
 */
export function renderDataFactsMarkdown(queries: UpstreamDataQueries | null): string {
  if (queries === null) return '';

  const lines: string[] = ['## 数据中台事实', ''];

  if (queries.denied !== undefined) {
    lines.push(`- 权限拒绝（${queries.denied.code}）：${queries.denied.message}`, '');
  }

  if (queries.queries.length === 0) {
    lines.push('（本次未取到数据中台指标）', '');
  } else {
    for (const record of queries.queries) {
      const { evidence } = record;
      const filterText =
        evidence.filters.length === 0
          ? '无'
          : evidence.filters
              .map(
                (filter) =>
                  `${filter.dimension} in [${filter.values.join('、')}]（${filter.source === 'role' ? '角色范围' : '用户条件'}）`,
              )
              .join('；');

      lines.push(`### ${evidence.metric.label}（${evidence.metric.name} · queryId=${evidence.queryId}）`, '');
      lines.push(
        `- 指标口径：unit=${evidence.metric.unit}${evidence.metric.description ? ` ｜ ${evidence.metric.description}` : ''}`,
      );
      lines.push(
        `- 统计范围：${evidence.timeRange.start} ~ ${evidence.timeRange.end}${evidence.granularity === undefined ? '' : ` ｜ 粒度=${evidence.granularity}`}${evidence.comparison === undefined ? '' : ` ｜ 对比=${evidence.comparison}`}`,
      );
      lines.push(`- 角色与过滤：role=${evidence.role} ｜ ${filterText}`);
      if (record.note !== undefined && record.note.trim().length > 0) {
        lines.push(`- 备注：${record.note}`);
      }
      lines.push('');

      if (record.rows.length === 0) {
        lines.push('（查询结果为空）', '');
      } else {
        const columns = collectQueryColumns(record);
        lines.push(
          `| ${columns.join(' | ')} |`,
          `| ${columns.map(() => '---').join(' | ')} |`,
          ...record.rows.map(
            (row) => `| ${columns.map((col) => formatRawCell(row[col])).join(' | ')} |`,
          ),
          '',
        );
      }

      if (record.sql !== undefined && record.sql.trim().length > 0) {
        lines.push('```sql', record.sql, '```', '');
      }

      if (record.validation !== undefined && !record.validation.ok) {
        for (const gap of record.validation.gaps) {
          lines.push(`- 校验提示：${gap}`);
        }
        lines.push('');
      }
    }
  }

  if (queries.selfCorrectionRounds > 0 || queries.rawSqlRejected > 0) {
    lines.push(
      `- 问数护栏统计：自纠错轮次 ${queries.selfCorrectionRounds} ｜ 裸 SQL 拦截 ${queries.rawSqlRejected} 次`,
    );
  }
  for (const gap of queries.gaps) {
    lines.push(`- 数据中台缺口：${gap}`);
  }
  if (queries.gaps.length > 0 || queries.selfCorrectionRounds > 0 || queries.rawSqlRejected > 0) {
    lines.push('');
  }

  lines.push('> 以上数值均由数据中台受控语义层编译查询产出，代码直接渲染，模型未参与计算。', '');
  return lines.join('\n');
}

export interface RenderInsightsInput {
  readonly topic: string;
  readonly insights: Insights;
  readonly status: 'ok' | 'degraded';
  readonly reviewCount: number;
  readonly queries: UpstreamDataQueries | null;
  readonly gaps: readonly string[];
}

export function renderInsightsMarkdown(input: RenderInsightsInput): string {
  const lines: string[] = [
    `# 洞察报告：${input.topic}`,
    '',
    `> 状态：${input.status} ｜ 评论样本：${input.reviewCount} 条 ｜ 洞察：${input.insights.insights.length} 条`,
    '',
    '## 摘要',
    '',
    input.insights.summary,
    '',
  ];

  for (const kind of ['opportunity', 'negative_attribution', 'priority'] as const) {
    const items = input.insights.insights.filter((insight) => insight.kind === kind);
    if (items.length === 0) continue;
    lines.push(`## ${INSIGHT_KIND_TITLES[kind]}`, '');
    for (const insight of items) {
      const priority = insight.priority === undefined ? '' : `（${insight.priority}）`;
      const refs = insight.sourceIds.length > 0 ? insight.sourceIds.join('、') : '（无引用）';
      lines.push(`- **${insight.id}**${priority} ${insight.statement} —— 引用：${refs}`);
    }
    lines.push('');
  }

  const factsMd = renderDataFactsMarkdown(input.queries);
  if (factsMd.length > 0) {
    lines.push(factsMd);
  }

  if (input.gaps.length > 0) {
    lines.push('## 缺口清单', '', ...input.gaps.map((gap) => `- ${gap}`), '');
  }

  return lines.join('\n');
}

export interface RenderPrdInput {
  readonly prd: Prd;
  readonly status: 'ok' | 'degraded';
  readonly submissionCount: number;
  readonly validation: ReportValidationResult;
  readonly gaps: readonly string[];
}

export function renderPrdMarkdown(input: RenderPrdInput): string {
  const { prd, validation } = input;
  const unverifiedLocations = new Set(validation.coverage.unverified.map((item) => item.location));
  const coverageBelowThreshold =
    !validation.hasReviewData || validation.coverage.ratio < CITATION_COVERAGE_THRESHOLD;

  const lines: string[] = [
    `# ${prd.title}`,
    '',
    `> 状态：${input.status} ｜ 提交次数：${input.submissionCount} ｜ 引用覆盖率：${(validation.coverage.ratio * 100).toFixed(1)}%（${validation.coverage.coveredClaims}/${validation.coverage.totalClaims}） ｜ Checklist：${validation.checklist.passedCount}/${PRD_CHECKLIST_TOTAL}`,
    '',
  ];

  if (coverageBelowThreshold || !validation.passed) {
    lines.push(
      `> ${UNVERIFIED_DATA_TAG} 引用覆盖率未达 ${(CITATION_COVERAGE_THRESHOLD * 100).toFixed(0)}% 或未通过全部校验，未溯源需求与结论需人工复核。`,
      '',
    );
  }

  lines.push(
    '## 一、背景与机会',
    '',
    prd.background.trim().length > 0 ? prd.background : '（未填写）',
    '',
    '## 二、目标',
    '',
    ...(prd.goals.length > 0 ? prd.goals.map((goal) => `- ${goal}`) : ['（未填写）']),
    '',
    '## 三、非目标',
    '',
    ...(prd.nonGoals.length > 0 ? prd.nonGoals.map((item) => `- ${item}`) : ['（未填写）']),
    '',
    '## 四、需求清单',
    '',
  );

  if (prd.features.length === 0) {
    lines.push(`（无需求定义 ${UNVERIFIED_DATA_TAG}）`, '');
  }

  for (const feature of prd.features) {
    const isUnverified =
      !validation.hasReviewData || unverifiedLocations.has(`features.json#${feature.id}`);
    const unverifiedSuffix = isUnverified ? ` ${UNVERIFIED_DATA_TAG}` : '';
    lines.push(`### ${feature.id} ${feature.name}（${feature.priority}）${unverifiedSuffix}`, '');
    lines.push(`- 描述：${feature.description}`);
    lines.push(`- 用户故事：${feature.userStory}`);
    lines.push('- 验收标准：');
    if (feature.acceptanceCriteria.length === 0) {
      lines.push('  - （未填写）');
    } else {
      for (const criterion of feature.acceptanceCriteria) {
        lines.push(`  - ${criterion}`);
      }
    }
    const sources =
      feature.insightIds.length === 0 ? `（无引用 ${UNVERIFIED_DATA_TAG}）` : feature.insightIds.join('、');
    lines.push(`- 来源洞察：${sources}${isUnverified ? ` ${UNVERIFIED_DATA_TAG}` : ''}`, '');
  }

  lines.push(
    '## 五、风险与合规',
    '',
    ...(prd.risks.length > 0 ? prd.risks.map((risk) => `- ${risk}`) : ['（未填写）']),
    '',
    '## 六、指标',
    '',
    ...(prd.metrics.length > 0 ? prd.metrics.map((metric) => `- ${metric}`) : ['（未填写）']),
    '',
    '## 七、原型要点',
    '',
    ...(prd.prototypeBrief.length > 0
      ? prd.prototypeBrief.map((item) => `- ${item}`)
      : ['（未填写）']),
    '',
  );

  if (input.gaps.length > 0) {
    lines.push('## 缺口清单', '', ...input.gaps.map((gap) => `- ${gap}`), '');
  }

  return lines.join('\n');
}

export function renderPrototypeBriefMarkdown(
  prd: Prd,
  validation: ReportValidationResult,
  submissionCount: number,
): string {
  const unverifiedLocations = new Set(validation.coverage.unverified.map((item) => item.location));
  const lines: string[] = [
    `# 原型说明：${prd.title}`,
    '',
    `> 提交次数：${submissionCount} ｜ 需求来源：${PRD_FILE} 的 ${prd.features.length} 条需求`,
    '',
    '## 原型范围',
    '',
    ...(prd.prototypeBrief.length > 0
      ? prd.prototypeBrief.map((item) => `- ${item}`)
      : ['（数据缺口，暂不定义原型范围）']),
    '',
    '## 需求到页面的映射',
    '',
  ];

  if (prd.features.length === 0) {
    lines.push(`（无：数据缺口，暂不定义页面 ${UNVERIFIED_DATA_TAG}）`);
  } else {
    for (const feature of prd.features) {
      const tag =
        !validation.hasReviewData || unverifiedLocations.has(`features.json#${feature.id}`)
          ? ` ${UNVERIFIED_DATA_TAG}`
          : '';
      lines.push(`- ${feature.id} ${feature.name}（${feature.priority}）${tag}：详情页 / 商详卖点区`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

export interface DeliverableRow {
  readonly label: string;
  readonly relativePath: string;
  readonly exists: boolean;
}

export interface RenderFinalReportInput {
  readonly taskId: string;
  readonly topic: string;
  readonly degraded: boolean;
  readonly submissionCount: number;
  readonly generatedAtMs: number;
  readonly reviewCount: number;
  readonly insights: Insights;
  readonly prd: Prd;
  readonly validation: ReportValidationResult;
  readonly queries: UpstreamDataQueries | null;
  readonly deliverables: readonly DeliverableRow[];
  readonly gaps: readonly string[];
}

export function renderFinalReportMarkdown(input: RenderFinalReportInput): string {
  const { validation, insights, prd, queries } = input;
  const unverifiedLocations = new Set(validation.coverage.unverified.map((item) => item.location));
  const queryCount = queries?.queries.length ?? 0;

  const lines: string[] = [
    `# 最终报告：${input.topic}`,
    '',
    `> 状态：${input.degraded ? 'degraded' : 'ok'} ｜ 任务：${input.taskId} ｜ 提交次数：${input.submissionCount} ｜ 生成时间：${new Date(input.generatedAtMs).toISOString()}`,
    '',
    '## 一、交付物清单',
    '',
    '| 产物 | 路径 | 状态 |',
    '|---|---|---|',
    ...input.deliverables.map(
      (item) => `| ${item.label} | \`${item.relativePath}\` | ${item.exists ? '已产出' : '缺失'} |`,
    ),
    '',
    '## 二、结论摘要',
    '',
    `- 原始评论（${UPSTREAM_REVIEWS_FILE}）：${input.reviewCount} 条`,
    `- 提炼洞察（${INSIGHTS_FILE}）：${insights.insights.length} 条；摘要：${insights.summary}`,
    `- PRD 需求（${FEATURES_FILE}）：${prd.features.length} 条；已溯源 ${validation.coverage.coveredClaims}/${validation.coverage.totalClaims}，引用覆盖率 ${(validation.coverage.ratio * 100).toFixed(1)}%${!validation.hasReviewData || validation.coverage.ratio < CITATION_COVERAGE_THRESHOLD ? ` ${UNVERIFIED_DATA_TAG}` : ''}`,
    `- PRD 12 项检查：${validation.checklist.passedCount} / ${validation.checklist.totalCount}`,
    ...(queries !== null
      ? [`- 数据中台查询（${UPSTREAM_DATA_QUERIES_FILE}）：${queryCount} 项查询`]
      : []),
    '',
    '## 三、可溯源引用',
    '',
  ];

  if (insights.insights.length === 0) {
    lines.push('（无可用洞察引用）', '');
  } else {
    lines.push('### 洞察 → 原始评论', '');
    for (const insight of insights.insights) {
      const refs =
        insight.sourceIds.length > 0
          ? insight.sourceIds.join('、')
          : `（无引用 ${UNVERIFIED_DATA_TAG}）`;
      lines.push(`- ${insight.id} → ${refs}`);
    }
    lines.push('');
  }

  if (prd.features.length > 0) {
    lines.push('### 需求 → 洞察', '');
    for (const feature of prd.features) {
      const isUnverified =
        !validation.hasReviewData || unverifiedLocations.has(`features.json#${feature.id}`);
      const refs = feature.insightIds.length > 0 ? feature.insightIds.join('、') : '（无引用）';
      lines.push(
        `- ${feature.id} ${feature.name}（${feature.priority}）→ ${refs}${isUnverified ? ` ${UNVERIFIED_DATA_TAG}` : ''}`,
      );
    }
    lines.push('');
  }

  const factsMd = renderDataFactsMarkdown(queries);
  if (factsMd.length > 0) {
    lines.push(factsMd);
  }

  lines.push('## 四、缺口清单', '');
  if (input.gaps.length === 0) {
    lines.push('（无）', '');
  } else {
    for (const gap of input.gaps) {
      lines.push(`- ${gap}`);
    }
    lines.push('');
  }

  if (input.degraded || validation.issues.length > 0) {
    lines.push('## 五、评审意见附录', '');
    lines.push(
      `> PRD 12 项完整度：${validation.checklist.passedCount}/${validation.checklist.totalCount} ｜ 引用覆盖率：${(validation.coverage.ratio * 100).toFixed(1)}%`,
      '',
    );
    if (validation.issues.length === 0) {
      lines.push('（模型未提交可评审报告，无结构化问题列表）', '');
    } else {
      for (const issue of validation.issues) {
        lines.push(`- [${issue.severity}] ${issue.location} → ${issue.suggestion}`);
      }
      lines.push('');
    }
    if (validation.coverage.unverified.length > 0) {
      lines.push(`### 未通过数据验证的需求（${UNVERIFIED_DATA_TAG}）`, '');
      for (const claim of validation.coverage.unverified) {
        lines.push(`- \`${claim.location}\` ${claim.statement} ${UNVERIFIED_DATA_TAG}`);
      }
      lines.push('');
    }
  }

  lines.push('## 免责声明', '', REPORT_DISCLAIMER_TEXT, '');

  return lines.join('\n');
}

/** 生成与 Blackboard 产物列表对齐的交付物表数据。 */
export function buildDeliverablesTable(
  resolvePath: (node: string, file: string) => string | null,
  designAgentId: string,
  reviewScoutId: string | null,
  dataAnalystId: string | null,
): DeliverableRow[] {
  const rows: DeliverableRow[] = [
    {
      label: '洞察报告',
      relativePath: resolvePath(designAgentId, INSIGHTS_FILE) ?? `design/${INSIGHTS_FILE}`,
      exists: true,
    },
    {
      label: 'PRD 文档',
      relativePath: resolvePath(designAgentId, PRD_FILE) ?? `design/${PRD_FILE}`,
      exists: true,
    },
    {
      label: '需求清单',
      relativePath: resolvePath(designAgentId, FEATURES_FILE) ?? `design/${FEATURES_FILE}`,
      exists: true,
    },
    {
      label: '原型说明',
      relativePath:
        resolvePath(designAgentId, PROTOTYPE_BRIEF_FILE) ?? `design/${PROTOTYPE_BRIEF_FILE}`,
      exists: true,
    },
    {
      label: '最终报告',
      relativePath: resolvePath(designAgentId, FINAL_REPORT_FILE) ?? `design/${FINAL_REPORT_FILE}`,
      exists: true,
    },
  ];
  if (reviewScoutId !== null) {
    const rawPath = resolvePath(reviewScoutId, UPSTREAM_REVIEWS_FILE);
    if (rawPath !== null) {
      rows.unshift({ label: '原始评论', relativePath: rawPath, exists: true });
    }
  }
  if (dataAnalystId !== null) {
    const dataPath = resolvePath(dataAnalystId, UPSTREAM_DATA_QUERIES_FILE);
    if (dataPath !== null) {
      rows.unshift({ label: '数据中台查询', relativePath: dataPath, exists: true });
    }
  }
  return rows;
}
