/**
 * Lighthouse baseline + budget evaluation (#2625).
 *
 * Pure functions, no I/O: `lighthouse-budgets.mjs` feeds them LHR files and the
 * committed `lighthouse-baselines.json`, and the unit tests feed them synthetic
 * LHRs, so the pass / fail / reviewability rules are tested without a browser.
 *
 * Two independent gates per route, form factor and metric:
 *
 *   1. Budget   — a hard ceiling. Measured > budget fails.
 *   2. Baseline — the last reviewed measurement. Measured > baseline plus the
 *                 tolerance fails, so a regression is caught long before it
 *                 reaches the (deliberately loose) budget.
 *
 * Metrics:
 *   - `lcp` = `largest-contentful-paint`.
 *   - `inp` = `interaction-to-next-paint` when the LHR has it (user-flow /
 *     timespan runs). Navigation-mode Lighthouse cannot measure INP, so the lab
 *     proxy `total-blocking-time` is used and the result says so (`source`).
 */

export const BASELINE_SCHEMA = 1;
export const FORM_FACTORS = ['desktop', 'mobile'];
export const METRIC_KEYS = ['lcp', 'inp'];

const AUDIT_IDS = {
  lcp: ['largest-contentful-paint'],
  inp: ['interaction-to-next-paint', 'total-blocking-time'],
};

/**
 * `http://127.0.0.1:3210/runs/run-1024?x=1` -> `/runs/run-1024`.
 * Replay result pages are keyed by a per-job id (`/replay/<job>`), so they are
 * all reported as `/replay/[id]` and one baseline covers whichever job was audited.
 */
export function routeOf(url) {
  try {
    return new URL(url).pathname.replace(/(.)\/$/, '$1').replace(/^\/replay\/[^/]+$/, '/replay/[id]');
  } catch {
    return url;
  }
}

export function median(values) {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** Metric value + the audit it came from, or `undefined` when the LHR has none. */
export function readMetric(lhr, metric) {
  for (const id of AUDIT_IDS[metric]) {
    const value = lhr?.audits?.[id]?.numericValue;
    if (typeof value === 'number' && Number.isFinite(value)) return { value, source: id };
  }
  return undefined;
}

/**
 * Median per route across LHR samples (LHCI asserts on the median, so do we).
 * Returns `{ [route]: { lcp?: {value, source}, inp?: {value, source}, runs } }`.
 */
export function summarizeLhrs(lhrs) {
  const byRoute = new Map();
  for (const lhr of lhrs) {
    const url = lhr?.finalDisplayedUrl ?? lhr?.finalUrl ?? lhr?.requestedUrl;
    if (!url) continue;
    const route = routeOf(url);
    const bucket = byRoute.get(route) ?? [];
    bucket.push(lhr);
    byRoute.set(route, bucket);
  }
  const summary = {};
  for (const [route, samples] of byRoute) {
    const entry = { runs: samples.length };
    for (const metric of METRIC_KEYS) {
      const reads = samples.map((s) => readMetric(s, metric)).filter(Boolean);
      if (reads.length === 0) continue;
      entry[metric] = { value: median(reads.map((r) => r.value)), source: reads[0].source };
    }
    summary[route] = entry;
  }
  return summary;
}

/** Structural problems with a baseline file; empty array means valid and reviewable. */
export function validateBaselineFile(file) {
  const errors = [];
  if (!file || typeof file !== 'object') return ['baseline file is not an object'];
  if (file.schema !== BASELINE_SCHEMA) errors.push(`schema must be ${BASELINE_SCHEMA}`);

  const t = file.tolerances;
  for (const metric of METRIC_KEYS) {
    const pct = t?.[metric]?.regressionPct;
    if (typeof pct !== 'number' || pct < 0) {
      errors.push(`tolerances.${metric}.regressionPct must be a non-negative number`);
    }
  }

  for (const ff of FORM_FACTORS) {
    const routes = file.formFactors?.[ff];
    if (!routes || Object.keys(routes).length === 0) {
      errors.push(`formFactors.${ff} must list at least one route`);
      continue;
    }
    for (const [route, entry] of Object.entries(routes)) {
      for (const metric of METRIC_KEYS) {
        const m = entry?.[metric];
        const where = `formFactors.${ff}["${route}"].${metric}`;
        if (!m || typeof m.budgetMs !== 'number' || m.budgetMs <= 0) {
          errors.push(`${where}.budgetMs must be a positive number`);
          continue;
        }
        if (m.baselineMs !== null && m.baselineMs !== undefined) {
          if (typeof m.baselineMs !== 'number' || m.baselineMs <= 0) {
            errors.push(`${where}.baselineMs must be a positive number or null`);
          } else if (m.baselineMs > m.budgetMs) {
            errors.push(`${where}: baseline ${m.baselineMs}ms exceeds budget ${m.budgetMs}ms`);
          }
        }
      }
    }
  }

  const history = file.history;
  if (!Array.isArray(history) || history.length === 0) {
    errors.push('history must record at least one reviewed entry');
  } else {
    history.forEach((h, i) => {
      for (const key of ['date', 'reason']) {
        if (typeof h?.[key] !== 'string' || h[key].trim() === '') {
          errors.push(`history[${i}].${key} is required`);
        }
      }
    });
  }
  return errors;
}

/**
 * Evaluates measurements against baselines for one form factor.
 *
 * `measured` is the output of {@link summarizeLhrs}. A route with a baseline
 * entry but no measurement FAILS (a silently skipped route is how budgets rot).
 * Returns `{ results, failures }`; each result carries everything a reviewer
 * needs to read the verdict.
 */
export function evaluateFormFactor(formFactor, measured, baselines) {
  const routes = baselines.formFactors?.[formFactor] ?? {};
  const results = [];

  for (const [route, entry] of Object.entries(routes)) {
    for (const metric of METRIC_KEYS) {
      const spec = entry[metric];
      const sample = measured?.[route]?.[metric];
      const base = { formFactor, route, metric, budgetMs: spec.budgetMs, baselineMs: spec.baselineMs ?? null };

      if (!sample) {
        results.push({ ...base, status: 'missing', reason: 'no measurement for this route/metric' });
        continue;
      }
      const value = Math.round(sample.value);
      const pct = baselines.tolerances[metric].regressionPct;
      const ceiling = spec.baselineMs == null ? null : Math.round(spec.baselineMs * (1 + pct / 100));

      let status = 'pass';
      let reason = '';
      if (value > spec.budgetMs) {
        status = 'over-budget';
        reason = `${value}ms exceeds the ${spec.budgetMs}ms budget`;
      } else if (ceiling !== null && value > ceiling) {
        status = 'regression';
        reason = `${value}ms is more than ${pct}% above the ${spec.baselineMs}ms baseline (limit ${ceiling}ms)`;
      }
      results.push({ ...base, value, source: sample.source, status, reason, ceilingMs: ceiling });
    }
  }

  return { results, failures: results.filter((r) => r.status !== 'pass') };
}

/**
 * Builds the next baseline file from fresh measurements.
 *
 * Lowering a baseline (an improvement) is always allowed. Raising one, or
 * touching a route that had none, needs `allowIncrease` AND a reason; every
 * update needs a reason and is appended to `history` so the diff in the PR
 * shows what changed and why. Budgets are never changed here — they are a
 * policy decision edited by hand and reviewed.
 */
export function proposeBaselineUpdate(baselines, measuredByFormFactor, options) {
  const { reason, allowIncrease = false, date = new Date().toISOString().slice(0, 10), reviewer } = options;
  if (typeof reason !== 'string' || reason.trim() === '') {
    throw new Error('a baseline update needs a reason (--reason "...")');
  }

  const next = structuredClone(baselines);
  const changes = [];

  for (const formFactor of FORM_FACTORS) {
    const routes = next.formFactors?.[formFactor] ?? {};
    for (const [route, entry] of Object.entries(routes)) {
      for (const metric of METRIC_KEYS) {
        const sample = measuredByFormFactor?.[formFactor]?.[route]?.[metric];
        if (!sample) continue;
        const spec = entry[metric];
        const to = Math.round(sample.value);
        const from = spec.baselineMs ?? null;
        if (from === to) continue;
        const increase = from !== null && to > from; // first measurement of an unset baseline is not a regression
        if (increase && !allowIncrease) {
          throw new Error(
            `${formFactor} ${route} ${metric}: baseline would rise ${from ?? 'unset'} -> ${to}ms; ` +
              're-run with --allow-increase and a reason a reviewer can accept'
          );
        }
        if (to > spec.budgetMs) {
          throw new Error(
            `${formFactor} ${route} ${metric}: ${to}ms is over the ${spec.budgetMs}ms budget; ` +
              'fix the regression or raise the budget by hand in a reviewed change'
          );
        }
        spec.baselineMs = to;
        changes.push({ formFactor, route, metric, from, to });
      }
    }
  }

  if (changes.length > 0) {
    next.history = [
      ...next.history,
      { date, reason: reason.trim(), ...(reviewer ? { requestedBy: reviewer } : {}), changes },
    ];
  }
  return { next, changes };
}

export function formatMs(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`;
}

/** Markdown table for the job summary / PR comment. */
export function renderReport(evaluations) {
  const lines = ['## 🚦 Lighthouse LCP / INP baselines', ''];
  const failures = evaluations.flatMap((e) => e.failures);
  lines.push(
    failures.length === 0
      ? '✅ Every budget and baseline holds.'
      : `❌ ${failures.length} check(s) failed — see the rows marked 🔴.`
  );
  for (const { formFactor, results } of evaluations) {
    lines.push('', `### ${formFactor === 'desktop' ? '🖥️ Desktop' : '📱 Mobile'}`, '');
    lines.push('| Route | Metric | Measured | Baseline | Budget | Result |', '| --- | --- | --- | --- | --- | --- |');
    for (const r of results) {
      const measured = r.value === undefined ? '—' : formatMs(r.value);
      const baseline = r.baselineMs === null ? '—' : formatMs(r.baselineMs);
      const verdict = r.status === 'pass' ? '🟢' : `🔴 ${r.reason}`;
      const label = r.metric === 'inp' && r.source === 'total-blocking-time' ? 'INP (TBT proxy)' : r.metric.toUpperCase();
      lines.push(`| \`${r.route}\` | ${label} | ${measured} | ${baseline} | ${formatMs(r.budgetMs)} | ${verdict} |`);
    }
  }
  return lines.join('\n');
}
