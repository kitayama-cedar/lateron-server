import { createHistogram } from 'node:perf_hooks';

// 固定名称和有界直方图，只记录耗时和计数，不接收路由参数、账号或内容。
export function durationWindow() {
  const histogram = createHistogram();
  let slow = 0;
  function record(start: number) {
    const us = Math.max(1, Math.round((performance.now() - start) * 1000));
    if (us >= 100_000) slow++;
    histogram.record(us);
  }
  return {
    record,
    take() {
      const value = {
        count: histogram.count,
        slow,
        p50: histogram.percentile(50),
        p95: histogram.percentile(95),
        p99: histogram.percentile(99),
        max: histogram.max,
      };
      histogram.reset();
      slow = 0;
      return value;
    },
  };
}
export const durations = {
  http: durationWindow(),
  maintenance: durationWindow(),
  aiFirstText: durationWindow(),
  aiTask: durationWindow(),
  vectorIndex: durationWindow(),
  vectorQuery: durationWindow(),
};
export const counts = {
  http5xx: 0,
  http4xx: 0,
  syncPages: 0,
  syncFull: 0,
  uploadedBytes: 0,
  downloadedBytes: 0,
  bodiesScanned: 0,
  bodiesDeleted: 0,
  settlementErrors: 0,
  aiFailed: 0,
  providerFailures: 0,
  vectorChunks: 0,
};
export function takeMetrics() {
  const counters = { ...counts };
  for (const key of Object.keys(counts) as (keyof typeof counts)[])
    counts[key] = 0;
  return {
    ...counters,
    latencyUs: Object.fromEntries(
      Object.entries(durations).map(([name, h]) => [name, h.take()]),
    ),
  };
}
