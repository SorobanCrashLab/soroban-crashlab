/**
 * 5-field cron parser with strict ambiguity rejection and explicit timezone
 * validation — zero runtime dependencies (#1422, #2532 / HRD-072).
 *
 * Grammar (whitespace-separated):
 *
 *   ┌───────────── minute        (0-59)
 *   │ ┌───────────── hour         (0-23)
 *   │ │ ┌───────────── day-of-month (1-31)
 *   │ │ │ ┌───────────── month       (1-12)
 *   │ │ │ │ ┌───────────── day-of-week (0-6, Sunday = 0; 7 also accepted as Sunday in non-strict mode)
 *   * * * * *
 */

export interface CronFieldSpec {
  readonly name: string;
  readonly min: number;
  readonly max: number;
}

export const CRON_FIELDS = {
  minute: { name: 'minute', min: 0, max: 59 },
  hour: { name: 'hour', min: 0, max: 23 },
  dayOfMonth: { name: 'day-of-month', min: 1, max: 31 },
  month: { name: 'month', min: 1, max: 12 },
  dayOfWeek: { name: 'day-of-week', min: 0, max: 6 },
} as const satisfies Record<string, CronFieldSpec>;

/** Maximum valid day-of-month for each calendar month (Feb allows 29 for leap years). */
const MAX_DAYS_IN_MONTH: Readonly<Record<number, number>> = {
  1: 31,
  2: 29,
  3: 31,
  4: 30,
  5: 31,
  6: 30,
  7: 31,
  8: 31,
  9: 30,
  10: 31,
  11: 30,
  12: 31,
};

/**
 * Ambiguous timezone abbreviations (e.g. CST can mean China, Central US, or Cuba;
 * IST can mean India, Israel, or Ireland) are always rejected.
 */
const AMBIGUOUS_TIMEZONE_ABBREVIATIONS = new Set([
  'EST',
  'EDT',
  'CST',
  'CDT',
  'MST',
  'MDT',
  'PST',
  'PDT',
  'IST',
  'BST',
  'AST',
  'ADT',
  'CET',
  'CEST',
  'EET',
  'EEST',
  'WET',
  'WEST',
  'JST',
  'KST',
  'AEST',
  'AEDT',
  'ACST',
  'AWST',
  'LOCAL',
  'SYSTEM',
]);

export interface CronExpression {
  /** The trimmed source expression. */
  readonly source: string;
  /** Explicit IANA timezone (e.g. "UTC", "America/New_York"). */
  readonly timezone: string;
  readonly minute: number[];
  readonly hour: number[];
  readonly dayOfMonth: number[];
  readonly month: number[];
  readonly dayOfWeek: number[];
  /** True when the day-of-month field is not `*` (i.e. it restricts which days match). */
  readonly dayOfMonthRestricted: boolean;
  /** True when the day-of-week field is not `*`. */
  readonly dayOfWeekRestricted: boolean;
}

export interface ValidatedCronSchedule {
  readonly expression: CronExpression;
  readonly timezone: string;
  readonly source: string;
  readonly canonical: string;
}

export interface ParseCronOptions {
  /** Explicit IANA timezone (defaults to "UTC" for legacy parseCron callers). */
  timezone?: string;
  /**
   * When true, rejects ambiguous cron constructs:
   * - simultaneously restricted day-of-month and day-of-week
   * - non-standard Sunday alias `7`
   * - redundant/oversized steps (`* /1`, steps exceeding the range)
   * - duplicate values within a field
   * - unsatisfiable month/day-of-month combinations (e.g. Feb 30, Apr 31)
   */
  strict?: boolean;
}

export class CronParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronParseError';
  }
}

/**
 * Strictly validates an explicit IANA timezone identifier (e.g. "UTC",
 * "America/New_York", "Europe/London"). Rejects missing, empty, or ambiguous
 * abbreviations such as "EST", "PST", "CST", "IST", or "LOCAL".
 */
export function validateTimezone(timezone: string): string {
  if (typeof timezone !== 'string') {
    throw new CronParseError('An explicit IANA timezone string is required.');
  }
  const trimmed = timezone.trim();
  if (!trimmed) {
    throw new CronParseError('Timezone must not be empty; specify an explicit IANA timezone (e.g. "UTC").');
  }

  const upper = trimmed.toUpperCase();
  if (AMBIGUOUS_TIMEZONE_ABBREVIATIONS.has(upper)) {
    throw new CronParseError(
      `Timezone "${trimmed}" is an ambiguous abbreviation; use an explicit IANA identifier such as "UTC" or "America/New_York".`,
    );
  }

  // Only allow "UTC" / "Etc/UTC" or canonical Area/Location IANA names (no bare GMT+5 / legacy aliases)
  if (trimmed !== 'UTC' && !trimmed.includes('/')) {
    throw new CronParseError(
      `Timezone "${trimmed}" must be "UTC" or a canonical IANA Area/Location identifier (e.g. "America/New_York").`,
    );
  }

  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone;
    if (!resolved) {
      throw new CronParseError(`Timezone "${trimmed}" is not a recognized IANA timezone.`);
    }
    return trimmed === 'UTC' ? 'UTC' : resolved;
  } catch (error) {
    if (error instanceof CronParseError) throw error;
    throw new CronParseError(`Timezone "${trimmed}" is not a valid IANA timezone.`);
  }
}

function parseNumber(token: string, spec: CronFieldSpec, term: string): number {
  if (!/^\d+$/.test(token)) {
    throw new CronParseError(
      `The ${spec.name} value "${token}" in "${term}" is not a non-negative integer.`,
    );
  }
  const n = Number(token);
  if (n < spec.min || n > spec.max) {
    throw new CronParseError(
      `The ${spec.name} value ${n} in "${term}" is out of range (${spec.min}-${spec.max}).`,
    );
  }
  return n;
}

function parseTerm(
  term: string,
  spec: CronFieldSpec,
  out: Set<number>,
  strict: boolean,
): void {
  if (/[?LW#@]/i.test(term)) {
    throw new CronParseError(
      `The ${spec.name} term "${term}" uses non-standard/ambiguous cron syntax.`,
    );
  }

  const slashParts = term.split('/');
  if (slashParts.length > 2) {
    throw new CronParseError(`The ${spec.name} term "${term}" has more than one step ('/').`);
  }

  const rangePart = slashParts[0];
  let step = 1;
  const hasStep = slashParts.length === 2;
  if (hasStep) {
    const stepPart = slashParts[1];
    if (!/^\d+$/.test(stepPart)) {
      throw new CronParseError(
        `The ${spec.name} step "${stepPart}" in "${term}" is not a positive integer.`,
      );
    }
    step = Number(stepPart);
    if (step === 0) {
      throw new CronParseError(`The ${spec.name} step in "${term}" must be 1 or greater.`);
    }
    if (strict && step === 1) {
      throw new CronParseError(
        `The ${spec.name} step "/1" in "${term}" is redundant and ambiguous; omit "/1".`,
      );
    }
  }

  if (rangePart === '') {
    throw new CronParseError(`The ${spec.name} term "${term}" is missing a value before '/'.`);
  }

  let lo: number;
  let hi: number;

  if (rangePart === '*') {
    lo = spec.min;
    hi = spec.max;
  } else if (rangePart.includes('-')) {
    const bounds = rangePart.split('-');
    if (bounds.length !== 2 || bounds[0] === '' || bounds[1] === '') {
      throw new CronParseError(`The ${spec.name} range "${rangePart}" is malformed.`);
    }
    lo = parseNumber(bounds[0], spec, term);
    hi = parseNumber(bounds[1], spec, term);
    if (lo > hi) {
      throw new CronParseError(
        `The ${spec.name} range "${rangePart}" is inverted (${lo} > ${hi}).`,
      );
    }
    if (strict && lo === hi) {
      throw new CronParseError(
        `The ${spec.name} range "${rangePart}" collapses to a single value (${lo}); write "${lo}" directly.`,
      );
    }
  } else {
    if (strict && hasStep) {
      throw new CronParseError(
        `The ${spec.name} term "${term}" uses ambiguous open-ended step syntax "a/n"; use an explicit range "${rangePart}-${spec.max}/${step}".`,
      );
    }
    const value = parseNumber(rangePart, spec, term);
    lo = value;
    // "a/n" runs from a to the field maximum; a bare "a" is just that value.
    hi = hasStep ? spec.max : value;
  }

  if (strict && hasStep && step > hi - lo) {
    throw new CronParseError(
      `The ${spec.name} step ${step} in "${term}" exceeds the range span (${lo}-${hi}) and would silently collapse to a single value.`,
    );
  }

  for (let v = lo; v <= hi; v += step) {
    if (strict && out.has(v)) {
      throw new CronParseError(
        `The ${spec.name} field contains duplicate/overlapping value ${v} via "${term}".`,
      );
    }
    out.add(v);
  }
}

function parseField(
  raw: string,
  spec: CronFieldSpec,
  strict: boolean,
): { values: number[]; restricted: boolean } {
  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new CronParseError(`The ${spec.name} field is empty.`);
  }

  const restricted = trimmed !== '*';
  const set = new Set<number>();
  for (const rawTerm of trimmed.split(',')) {
    const term = rawTerm.trim();
    if (term === '') {
      throw new CronParseError(`The ${spec.name} field "${raw}" has an empty list item.`);
    }
    parseTerm(term, spec, set, strict);
  }

  return { values: [...set].sort((a, b) => a - b), restricted };
}

function assertSatisfiableCalendar(dayOfMonth: number[], month: number[]): void {
  const hasPossibleDate = month.some((m) => {
    const maxDay = MAX_DAYS_IN_MONTH[m] ?? 31;
    return dayOfMonth.some((d) => d <= maxDay);
  });
  if (!hasPossibleDate) {
    throw new CronParseError(
      `Cron expression specifies an impossible calendar date (day-of-month ${dayOfMonth.join(',')} never occurs in month ${month.join(',')}).`,
    );
  }
}

const FIELD_ORDER = 'minute hour day-of-month month day-of-week';

/**
 * Parses a 5-field cron expression into sorted, de-duplicated value lists.
 *
 * @throws {CronParseError} with a precise, field-scoped message on any invalid input.
 */
export function parseCron(source: string, options: ParseCronOptions = {}): CronExpression {
  if (typeof source !== 'string') {
    throw new CronParseError('A cron expression must be a string.');
  }

  const strict = options.strict === true;
  const timezone = options.timezone !== undefined ? validateTimezone(options.timezone) : 'UTC';

  const trimmed = source.trim();
  if (trimmed === '') {
    throw new CronParseError('A cron expression must not be empty.');
  }

  if (trimmed.startsWith('@')) {
    throw new CronParseError(
      `Cron macro "${trimmed}" is ambiguous/unsupported; use an explicit 5-field cron expression (${FIELD_ORDER}).`,
    );
  }

  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new CronParseError(
      `A cron expression must have exactly 5 fields (${FIELD_ORDER}); got ${fields.length}.`,
    );
  }

  const minute = parseField(fields[0], CRON_FIELDS.minute, strict);
  const hour = parseField(fields[1], CRON_FIELDS.hour, strict);
  const dayOfMonth = parseField(fields[2], CRON_FIELDS.dayOfMonth, strict);
  const month = parseField(fields[3], CRON_FIELDS.month, strict);

  // In strict mode, Sunday must be 0 (not ambiguous 7); in non-strict mode, 7 folds to 0.
  const dayOfWeekSpec = strict
    ? CRON_FIELDS.dayOfWeek
    : { name: 'day-of-week', min: 0, max: 7 };
  const dayOfWeekRaw = parseField(fields[4], dayOfWeekSpec, strict);
  const dayOfWeek = [
    ...new Set(dayOfWeekRaw.values.map((v) => (v === 7 ? 0 : v))),
  ].sort((a, b) => a - b);

  if (strict) {
    if (dayOfMonth.restricted && dayOfWeekRaw.restricted) {
      throw new CronParseError(
        'Ambiguous cron expression: restricting both day-of-month and day-of-week simultaneously is disallowed (set one of them to "*").',
      );
    }
    assertSatisfiableCalendar(dayOfMonth.values, month.values);
  }

  return Object.freeze({
    source: trimmed,
    timezone,
    minute: minute.values,
    hour: hour.values,
    dayOfMonth: dayOfMonth.values,
    month: month.values,
    dayOfWeek,
    dayOfMonthRestricted: dayOfMonth.restricted,
    dayOfWeekRestricted: dayOfWeekRaw.restricted,
  });
}

/**
 * Strictly parses a cron expression with a mandatory explicit IANA timezone,
 * rejecting ambiguous cron syntax and returning an immutable validated schedule object.
 */
export function parseStrictSchedule(
  expression: string,
  timezone: string,
): Readonly<ValidatedCronSchedule> {
  const validatedTimezone = validateTimezone(timezone);
  const parsed = parseCron(expression, { timezone: validatedTimezone, strict: true });
  return Object.freeze({
    expression: parsed,
    timezone: validatedTimezone,
    source: parsed.source,
    canonical: `${parsed.source} [${validatedTimezone}]`,
  });
}

/** Parses `source`, returning the error message instead of throwing (null when valid). */
export function cronErrorMessage(source: string, options: ParseCronOptions = {}): string | null {
  try {
    parseCron(source, options);
    return null;
  } catch (error) {
    return error instanceof CronParseError ? error.message : 'Invalid cron expression.';
  }
}
