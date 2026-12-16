import type { BreakdownRow, StatsSummary, StoredRequestRow } from '../core/types.js';

export type Align = 'left' | 'right';

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatSpeed(tps: number | null): string {
  if (tps === null || !Number.isFinite(tps) || tps <= 0) return '-';
  if (tps >= 1_000) return `${(tps / 1_000).toFixed(1)}k/s`;
  return `${tps.toFixed(1)}/s`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '-';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

export function formatPct(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0.0%';
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

export function renderTable(
  headers: string[],
  rows: string[][],
  alignments?: Align[],
): string {
  const colCount = headers.length;
  const widths = headers.map((h) => h.length);
  if (rows.length === 0 && widths.length > 0 && widths[0] < 9) {
    widths[0] = 9;
  }
  for (const row of rows) {
    for (let i = 0; i < colCount; i += 1) {
      const cell = row[i] ?? '';
      if (cell.length > widths[i]) widths[i] = cell.length;
    }
  }

  const pad = (val: string, width: number, align: Align): string => {
    if (val.length >= width) return val;
    const diff = width - val.length;
    return align === 'right' ? ' '.repeat(diff) + val : val + ' '.repeat(diff);
  };

  const makeBorder = (left: string, mid: string, right: string): string =>
    left + widths.map((w) => '─'.repeat(w + 2)).join(mid) + right;

  const formatRow = (cells: string[]): string =>
    '│ ' +
    cells
      .map((c, i) => pad(c ?? '', widths[i], alignments?.[i] ?? 'left'))
      .join(' │ ') +
    ' │';

  const lines: string[] = [
    makeBorder('┌', '┬', '┐'),
    formatRow(headers),
    makeBorder('├', '┼', '┤'),
  ];

  if (rows.length === 0) {
    const emptyRow = Array.from({ length: colCount }, (_, i) => (i === 0 ? '(no data)' : ''));
    lines.push(formatRow(emptyRow));
  } else {
    for (const r of rows) {
      lines.push(formatRow(r));
    }
  }

  lines.push(makeBorder('└', '┴', '┘'));
  return lines.join('\n');
}

export function renderSummaryReport(title: string, summary: StatsSummary): string {
  const precisionStr = Object.entries(summary.precisionCounts)
    .map(([k, v]) => `${k}:${v}`)
    .join(', ');

  const rows: string[][] = [
    ['Requests', String(summary.requests), 'Est. Cost', formatCost(summary.costUsd)],
    [
      'Input Tokens',
      `${formatTokens(summary.inputTokens)} (new) + ${formatTokens(summary.cacheCreationTokens)} (cw) + ${formatTokens(summary.cacheReadTokens)} (cr)`,
      'Cache Hit',
      formatPct(summary.cacheHitRate),
    ],
    [
      'Output Tokens',
      formatTokens(summary.outputTokens),
      'Total Tokens',
      formatTokens(summary.totalTokens),
    ],
    [
      'Input Speed (avg/p50/p95)',
      `${formatSpeed(summary.avgInputTps)} / ${formatSpeed(summary.p50InputTps)} / ${formatSpeed(summary.p95InputTps)}`,
      'Prefill (uncached)',
      `${formatSpeed(summary.avgPrefillTps)} (p50 ${formatSpeed(summary.p50PrefillTps)})`,
    ],
    [
      'Output Speed (avg/p50/p95)',
      `${formatSpeed(summary.avgOutputTps)} / ${formatSpeed(summary.p50OutputTps)} / ${formatSpeed(summary.p95OutputTps)}`,
      'TTFT (avg/p50/p95)',
      `${formatDuration(summary.avgTtftMs)} / ${formatDuration(summary.p50TtftMs)} / ${formatDuration(summary.p95TtftMs)}`,
    ],
    [
      'Avg API Duration',
      formatDuration(summary.avgDurationMs),
      'Sources',
      precisionStr || '-',
    ],
  ];

  return [
    `=== ${title} ===`,
    renderTable(['Metric', 'Value', 'Metric', 'Value'], rows, [
      'left',
      'left',
      'left',
      'left',
    ]),
  ].join('\n');
}

export function renderBreakdownTable(label: string, rows: BreakdownRow[]): string {
  const headers = [
    label,
    'Reqs',
    'In(total)',
    'Cache%',
    'Out',
    'In tok/s',
    'Out tok/s',
    'TTFT',
    'Cost',
  ];
  const tableRows = rows.map((r) => {
    const totalIn = r.inputTokens + r.cacheCreationTokens + r.cacheReadTokens;
    return [
      r.key.length > 34 ? `${r.key.slice(0, 31)}...` : r.key,
      String(r.requests),
      formatTokens(totalIn),
      formatPct(r.cacheHitRate),
      formatTokens(r.outputTokens),
      formatSpeed(r.avgInputTps),
      formatSpeed(r.avgOutputTps),
      formatDuration(r.avgTtftMs),
      formatCost(r.costUsd),
    ];
  });
  return renderTable(headers, tableRows, [
    'left',
    'right',
    'right',
    'right',
    'right',
    'right',
    'right',
    'right',
    'right',
  ]);
}

export function renderRecentTable(rows: StoredRequestRow[]): string {
  const headers = [
    'Time',
    'Model',
    'In(total)',
    'Out',
    'In tok/s',
    'Out tok/s',
    'TTFT',
    'Dur',
    'Tier',
  ];
  const tableRows = rows.map((r) => {
    const d = new Date(r.started_at_ms);
    const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    const totalIn = r.input_tokens + r.cache_creation_tokens + r.cache_read_tokens;
    const shortModel = r.model.length > 26 ? `${r.model.slice(0, 23)}...` : r.model;
    return [
      timeStr,
      shortModel,
      formatTokens(totalIn),
      formatTokens(r.output_tokens),
      formatSpeed(r.input_tps),
      formatSpeed(r.output_tps),
      formatDuration(r.ttft_ms),
      formatDuration(r.duration_ms),
      r.precision_tier,
    ];
  });
  return renderTable(headers, tableRows, [
    'left',
    'left',
    'right',
    'right',
    'right',
    'right',
    'right',
    'right',
    'left',
  ]);
}
