/**
 * PR annotations for crash reproducers (#2201).
 *
 * GitHub accepts at most 50 annotations per check-run create/update request,
 * so larger crash sets are split across several check runs. Each annotation
 * points at the file:line from the reproducer and carries the crash signature,
 * type and gas usage in `raw_details`.
 */

export const MAX_ANNOTATIONS_PER_REQUEST = 50;

export type AnnotationLevel = 'notice' | 'warning' | 'failure';

export interface CrashAnnotationInput {
  file: string;
  startLine: number;
  endLine?: number;
  message: string;
  crashType?: string;
  signature?: string;
  gasUsed?: number;
  severity?: 'critical' | 'high' | 'medium' | 'low' | 'info';
  runUrl?: string;
}

export interface CheckAnnotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: AnnotationLevel;
  message: string;
  title?: string;
  raw_details?: string;
}

export function annotationLevelForSeverity(
  severity: CrashAnnotationInput['severity'],
): AnnotationLevel {
  switch (severity) {
    case 'critical':
    case 'high':
      return 'failure';
    case 'medium':
      return 'warning';
    case 'low':
    case 'info':
    case undefined:
    default:
      return 'notice';
  }
}

export function toCheckAnnotation(input: CrashAnnotationInput): CheckAnnotation {
  const path = input.file.trim().replace(/^\/+/, '');
  if (!path) throw new Error('annotation file path is required');
  const start = Math.max(1, Math.floor(input.startLine));
  const end = Math.max(start, Math.floor(input.endLine ?? start));

  const details: string[] = [];
  if (input.crashType) details.push(`crash: ${input.crashType}`);
  if (input.signature) details.push(`signature: ${input.signature}`);
  if (input.gasUsed !== undefined) details.push(`gas: ${input.gasUsed}`);
  if (input.runUrl) details.push(`run: ${input.runUrl}`);

  return {
    path,
    start_line: start,
    end_line: end,
    annotation_level: annotationLevelForSeverity(input.severity),
    message: input.message.slice(0, 65_535),
    ...(input.crashType ? { title: `CrashLab: ${input.crashType}`.slice(0, 255) } : {}),
    ...(details.length > 0 ? { raw_details: details.join('\n') } : {}),
  };
}

export function chunkAnnotations(
  annotations: readonly CheckAnnotation[],
  size: number = MAX_ANNOTATIONS_PER_REQUEST,
): CheckAnnotation[][] {
  if (size < 1) throw new Error('chunk size must be >= 1');
  const chunks: CheckAnnotation[][] = [];
  for (let index = 0; index < annotations.length; index += size) {
    chunks.push(annotations.slice(index, index + size));
  }
  return chunks;
}

export interface AnnotationCheckRun {
  name: string;
  head_sha: string;
  status: 'completed';
  conclusion: 'neutral' | 'failure';
  output: {
    title: string;
    summary: string;
    annotations: CheckAnnotation[];
  };
}

export interface AnnotationCheckRunInput {
  name: string;
  headSha: string;
  annotations: readonly CrashAnnotationInput[];
  runUrl?: string;
}

/**
 * Builds one check-run payload per 50-annotation chunk. Any collapse of
 * failure-level annotations makes the conclusion `failure`; otherwise it is
 * informational (`neutral`).
 */
export function buildAnnotationCheckRuns(
  input: AnnotationCheckRunInput,
): AnnotationCheckRun[] {
  const annotations = input.annotations.map(toCheckAnnotation);
  const chunks = chunkAnnotations(annotations);
  const total = annotations.length;
  const failureCount = annotations.filter((a) => a.annotation_level === 'failure').length;

  return chunks.map((chunk, index) => ({
    name: chunks.length > 1 ? `${input.name} (${index + 1}/${chunks.length})` : input.name,
    head_sha: input.headSha,
    status: 'completed',
    conclusion: failureCount > 0 ? 'failure' : 'neutral',
    output: {
      title: `CrashLab: ${total} crash annotation${total === 1 ? '' : 's'}`,
      summary:
        failureCount > 0
          ? `${failureCount} high/critical crash${failureCount === 1 ? '' : 'es'} linked to source lines.`
          : `${total} crash reproducer${total === 1 ? '' : 's'} linked to source lines.`,
      annotations: chunk,
    },
  }));
}
