'use client';

import React from 'react';
import { safeMermaidText, validateMermaid } from '@/features/reports/editor/lib/mermaid';

interface DiagramExporterProps {
  code: string;
}

export type DiagramExportFormat = 'svg' | 'png' | 'pdf' | 'markdown';

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** One sanitised source is used by every export format. */
export function buildSanitizedDiagramExport(code: string, format: DiagramExportFormat): string {
  const safe = safeMermaidText(code);
  const validation = validateMermaid(code);
  const source = validation.valid ? safe : `Diagram unavailable: ${validation.diagnostics.join('; ')}`;
  if (format === 'markdown') return `\`\`\`mermaid\n${safe}\n\`\`\``;
  if (format === 'svg') {
    const escaped = escapeXml(source);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><title>Diagram export</title><rect width="100%" height="100%" fill="white"/><text x="20" y="40" font-family="monospace" font-size="14">${escaped.split('\n').join('</text><text x="20" dy="22" font-family="monospace" font-size="14">')}</text></svg>`;
  }
  // PDF and PNG consumers receive static, escaped text rather than executable markup.
  return escapeXml(source);
}

export function DiagramExporter({ code }: DiagramExporterProps) {
  const copyMarkdown = () => {
    const markdown = buildSanitizedDiagramExport(code, 'markdown');
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(markdown);
    }
  };

  const download = (format: 'svg' | 'pdf') => {
    const content = buildSanitizedDiagramExport(code, format);
    const mime = format === 'svg' ? 'image/svg+xml' : 'text/html';
    const blob = new Blob([format === 'pdf' ? `<!doctype html><html><body><pre>${content}</pre></body></html>` : content], { type: mime });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `diagram.${format === 'svg' ? 'svg' : 'html'}`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex items-center gap-2">
      <button type="button" onClick={copyMarkdown} className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-800">Copy Markdown</button>
      <button type="button" onClick={() => download('svg')} className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-800">SVG</button>
      <button type="button" onClick={() => download('pdf')} className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-800">PDF</button>
    </div>
  );
}
