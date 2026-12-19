import { InvocationScenario, redactScenario } from './schema';
import { serializeScenario } from './serialize';

export function exportScenario(scenario: InvocationScenario, format: 'json' | 'fixture' | 'api'): string {
  const safe = redactScenario(scenario);
  const json = serializeScenario(safe);
  if (format === 'fixture') return `// Soroban CrashLab scenario fixture\nexport const scenario = ${JSON.stringify(JSON.parse(json), null, 2)} as const;\n`;
  if (format === 'api') return JSON.stringify({ endpoint: '/api/invocations/simulate', method: 'POST', body: JSON.parse(json) }, null, 2);
  return JSON.stringify(JSON.parse(json), null, 2);
}

/** SHA-256 over the canonical serialization: changes iff any scenario context changes. */
export async function scenarioDigest(scenario: InvocationScenario): Promise<string> {
  // Digest covers the full replay context (ledger/auth/artifact) but never secret material.
  const bytes = new TextEncoder().encode(serializeScenario(redactScenario(scenario)));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
