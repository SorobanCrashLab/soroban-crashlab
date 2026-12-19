import { describe, expect, it } from 'vitest';
import { buildSanitizedDiagramExport } from './DiagramExporter';

const hostile = 'flowchart TD\n  A[<script onload=evil()>Steal & keys</script>] --> B';

describe('diagram export sanitisation', () => {
  it('uses escaped, script-free content in every export format', () => {
    for (const format of ['markdown', 'svg', 'png', 'pdf'] as const) {
      const output = buildSanitizedDiagramExport(hostile, format);
      expect(output).not.toContain('<script');
      expect(output).not.toContain('onload=');
      if (format === 'svg' || format === 'pdf') expect(output).not.toContain('<script');
    }
  });

  it('exports the same sanitised source as the preview pipeline', async () => {
    const { safeMermaidText } = await import('@/features/reports/editor/lib/mermaid');
    const expected = safeMermaidText(hostile);
    expect(buildSanitizedDiagramExport(hostile, 'markdown')).toContain(expected);
  });
});
