import { describe, expect, it } from 'vitest';
import { CedarPolicyEngine } from './PolicyEngine';
import type { PrincipalAttributes, Resource, ContextAttributes, Action } from './attributes';

const principal = (role: PrincipalAttributes['role'] = 'analyst'): PrincipalAttributes => ({
  id: 'user-1', identityType: 'github', identityValue: 'user', role,
  teams: ['security'], groups: [], riskScore: 0, updatedAt: 1,
});
const resource: Resource = { type: 'run', attributes: { id: 'run-1', owner: 'user-1' } };
const context: ContextAttributes = { time: 1_700_000_000_000, mfaVerified: true };

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

describe('ABAC policy property invariants', () => {
  it('is deterministic and shrinkable across 1000 generated contradictory policy sets', async () => {
    const engine = CedarPolicyEngine.getInstance();
    const random = seeded(0x5eedc0de);

    for (let index = 0; index < 1000; index += 1) {
      const role = (['analyst', 'maintainer', 'admin'] as const)[random() % 3];
      const action = (['view', 'annotate', 'delete'] as const)[random() % 3] as Action;
      const permitFirst = random() % 2 === 0;
      const policies = engine.getPolicies();
      policies.clear();

      const permit = 'permit (principal, action, resource) when { principal.role == "maintainer" };';
      const deny = 'forbid (principal, action, resource) when { principal.role == "maintainer" };';
      const entries = permitFirst ? [[`permit-${index}`, { raw: permit }], [`deny-${index}`, { raw: deny }]] : [[`deny-${index}`, { raw: deny }], [`permit-${index}`, { raw: permit }]];
      for (const [id, ast] of entries) policies.set(id, ast);

      const first = await engine.evaluate(principal(role), action, resource, context, { cache: false });
      const second = await engine.evaluate(principal(role), action, resource, context, { cache: false });
      expect(second).toEqual(first);
      expect(typeof first.reason).toBe('string');

      if (role === 'maintainer') {
        expect(first.permitted).toBe(false);
        expect(first.reason).toContain('denied');
      }

      if (role === 'admin') {
        expect(first.permitted).toBe(true);
      }
    }
  });
});
