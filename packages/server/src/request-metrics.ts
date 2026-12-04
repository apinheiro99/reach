// Bounded, process-local request metrics: the one place that turns the newest terminal requests into average latency, p95 and rate. The sample
// is owned by ClientConnectionRegistry (only requests that were actually sent are recorded, once, when they reach ok, failed or timed out);
// nothing is persisted and a restart starts empty, so these numbers describe the retained window and must never be read as history.
export const MAX_METRIC_SAMPLES = 500;

export type RequestSample = { at: number; ms: number };
export type RequestMetrics = {
  /** Terminal requests currently retained (at most `max_samples`). */
  sample_count: number;
  max_samples: number;
  /** Mean duration of the retained requests, in ms; null without a sample. */
  avg_ms: number | null;
  /** Nearest-rank 95th percentile of the retained durations, in ms; null without a sample. */
  p95_ms: number | null;
  /** Requests per second between the oldest and the newest retained completion: (n - 1) / span; null below two samples or with a zero span. */
  rate_per_second: number | null;
  /** Completion time (epoch ms) of the oldest retained request and the span to the newest; null without a sample. */
  window_start: number | null;
  window_span_ms: number | null;
};

export function summarizeRequests(samples: readonly RequestSample[], max: number): RequestMetrics {
  const n = samples.length;
  if (n === 0) return { sample_count: 0, max_samples: max, avg_ms: null, p95_ms: null, rate_per_second: null, window_start: null, window_span_ms: null };
  const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
  const first = samples[0] as RequestSample;
  const span = (samples[n - 1] as RequestSample).at - first.at;
  return {
    sample_count: n,
    max_samples: max,
    avg_ms: sorted.reduce((sum, ms) => sum + ms, 0) / n,
    p95_ms: sorted[Math.ceil(0.95 * n) - 1] as number,
    rate_per_second: n < 2 || span <= 0 ? null : ((n - 1) / span) * 1000,
    window_start: first.at,
    window_span_ms: span,
  };
}
