import { describe, expect, it } from 'vitest';
import {
  MOCK_DATA_SOURCE,
  REAL_DATA_SOURCE,
  assertMockResponseMarked,
  buildMockResponse,
  isMockResponse,
} from './scenario-runtime';

const rule = {
  id: 'rule-1',
  statusCode: 200,
  headers: { 'Content-Type': 'application/json' },
  responseBody: JSON.stringify({ ok: true, value: 42 }),
};

describe('mock response data-source marker', () => {
  it('marks every mock response with dataSource=mock', () => {
    const response = buildMockResponse({ scenarioId: 'scn-1', rule });
    expect(response.dataSource).toBe('mock');
    expect(response.dataSource).toBe(MOCK_DATA_SOURCE);
    expect(response.scenarioId).toBe('scn-1');
    expect(response.ruleId).toBe('rule-1');
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ ok: true, value: 42 });
  });

  it('preserves marker for non-JSON bodies', () => {
    const response = buildMockResponse({
      scenarioId: 'scn-2',
      rule: { ...rule, responseBody: 'not-json' },
    });
    expect(response.dataSource).toBe('mock');
    expect(response.body).toBe('not-json');
  });

  it('distinguishes mock responses from real responses', () => {
    const mock = buildMockResponse({ scenarioId: 'scn-1', rule });
    const real = { dataSource: REAL_DATA_SOURCE, body: { ok: true } };
    expect(isMockResponse(mock)).toBe(true);
    expect(isMockResponse(real)).toBe(false);
    expect(isMockResponse({ ok: true })).toBe(false);
    expect(isMockResponse(null)).toBe(false);
  });

  it('asserts marker is present', () => {
    const mock = buildMockResponse({ scenarioId: 'scn-1', rule });
    expect(assertMockResponseMarked(mock)).toBe(mock);
  });
});
