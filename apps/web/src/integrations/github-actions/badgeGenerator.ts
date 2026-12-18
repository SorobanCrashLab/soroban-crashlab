/**
 * Dynamic SVG status badge for READMEs (#2201).
 *
 * Deliberately dependency-free: a shield-style badge rendered from a small
 * set of validated fields. All interpolated text is XML-escaped, and the
 * response is cacheable for 5 minutes to stay inside GitHub's image proxy.
 */

export const BADGE_CACHE_CONTROL = 'public, max-age=300, s-maxage=300, stale-while-revalidate=60';

export type BadgeStatus = 'passing' | 'failing' | 'running' | 'unknown';

const STATUS_COLORS: Record<BadgeStatus, string> = {
  passing: '#2ea043',
  failing: '#d73a49',
  running: '#dbab09',
  unknown: '#6a737d',
};

const STATUS_LABELS: Record<BadgeStatus, string> = {
  passing: 'passing',
  failing: 'failing',
  running: 'running',
  unknown: 'unknown',
};

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function normalizeBadgeStatus(value: string | null | undefined): BadgeStatus {
  switch ((value ?? '').toLowerCase()) {
    case 'passing':
    case 'pass':
    case 'success':
    case 'passed':
      return 'passing';
    case 'failing':
    case 'fail':
    case 'failure':
    case 'failed':
      return 'failing';
    case 'running':
    case 'in_progress':
    case 'queued':
      return 'running';
    default:
      return 'unknown';
  }
}

export interface BadgeInput {
  label?: string;
  status: BadgeStatus;
  /** Optional crash rate (0-1) appended to the value. */
  crashRate?: number;
}

export function renderStatusBadge(input: BadgeInput): string {
  const label = escapeXml((input.label ?? 'crashlab').slice(0, 40));
  const base = STATUS_LABELS[input.status];
  const rate =
    input.crashRate !== undefined && Number.isFinite(input.crashRate)
      ? ` · ${(Math.min(1, Math.max(0, input.crashRate)) * 100).toFixed(1)}%`
      : '';
  const value = escapeXml(`${base}${rate}`);
  const color = STATUS_COLORS[input.status];

  // Approximate text widths at 11px; stable enough for a badge and avoids
  // shipping a font-metrics dependency.
  const labelWidth = Math.max(54, label.length * 7 + 12);
  const valueWidth = Math.max(54, value.length * 7 + 12);
  const totalWidth = labelWidth + valueWidth;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${label}: ${value}">
  <title>${label}: ${value}</title>
  <linearGradient id="s" x2="0" y2="100%">
    <stop offset="0" stop-color="#bbb" stop-opacity=".1"/>
    <stop offset="1" stop-opacity=".1"/>
  </linearGradient>
  <clipPath id="r"><rect width="${totalWidth}" height="20" rx="3" fill="#fff"/></clipPath>
  <g clip-path="url(#r)">
    <rect width="${labelWidth}" height="20" fill="#555"/>
    <rect x="${labelWidth}" width="${valueWidth}" height="20" fill="${color}"/>
    <rect width="${totalWidth}" height="20" fill="url(#s)"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">
    <text x="${labelWidth / 2}" y="15" fill="#010101" fill-opacity=".3">${label}</text>
    <text x="${labelWidth / 2}" y="14">${label}</text>
    <text x="${labelWidth + valueWidth / 2}" y="15" fill="#010101" fill-opacity=".3">${value}</text>
    <text x="${labelWidth + valueWidth / 2}" y="14">${value}</text>
  </g>
</svg>`;
}

export function badgeResponseHeaders(): Record<string, string> {
  return {
    'Content-Type': 'image/svg+xml; charset=utf-8',
    'Cache-Control': BADGE_CACHE_CONTROL,
  };
}
