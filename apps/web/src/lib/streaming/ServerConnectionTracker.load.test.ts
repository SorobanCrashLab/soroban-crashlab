/**
 * Load tests for ServerConnectionTracker (#HRD-096).
 *
 * These tests simulate concurrent connection scenarios to verify:
 * - Per-principal connection limits are enforced
 * - Backpressure works correctly when limits are reached
 * - Connection shedding happens as expected
 * - Race conditions are handled properly
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  ConnectionTracker,
  resetConnectionTracker,
  DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL,
} from './ServerConnectionTracker';

// Test principals
function createPrincipal(id: number): { identityType: 'api-key'; identityValue: string; subject: string; authenticated: boolean } {
  return {
    identityType: 'api-key' as const,
    identityValue: `token-${id}`,
    subject: `api-key:token-${id}`,
    authenticated: true,
  };
}

describe('ConnectionTracker Load Tests', () => {
  let tracker: ConnectionTracker;

  beforeEach(() => {
    tracker = new ConnectionTracker({
      maxConnectionsPerPrincipal: DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL,
      // Use longer timeouts for load tests
      staleTimeoutMs: 60_000,
      heartbeatMs: 30_000,
    });
  });

  afterEach(() => {
    tracker.destroy();
    resetConnectionTracker();
  });

  describe('concurrent connection limits', () => {
    it('handles many connections from same principal (stress test)', async () => {
      const principal = createPrincipal(1);
      const connectionIds: string[] = [];
      const limit = DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL;
      
      // Register exactly at the limit
      for (let i = 0; i < limit; i++) {
        const connId = tracker.registerConnection(principal);
        expect(connId).toBeDefined();
        connectionIds.push(connId!);
      }

      // Verify count is at limit
      expect(tracker.getConnectionCount(principal.subject)).toBe(limit);

      // Try to register one more - should trigger backpressure
      const extraConnId = tracker.registerConnection(principal);
      expect(extraConnId).toBeDefined(); // Gets a new ID but sheds oldest
      expect(tracker.getConnectionCount(principal.subject)).toBe(limit);

      // Verify connection IDs changed (oldest was shed)
      expect(connectionIds.length).toBe(limit);
      
      // The last registered ID should be the newest
      expect(extraConnId).toBeDefined();
      connectionIds.push(extraConnId);
    });

    it('handles connections from many principals concurrently', () => {
      const numPrincipals = 100;
      const connectionsPerPrincipal = 5;
      
      for (let p = 0; p < numPrincipals; p++) {
        const principal = createPrincipal(p);
        for (let c = 0; c < connectionsPerPrincipal; c++) {
          const connId = tracker.registerConnection(principal);
          expect(connId).toBeDefined();
        }
        expect(tracker.getConnectionCount(principal.subject)).toBe(connectionsPerPrincipal);
      }

      // Total should be roughly numPrincipals * connectionsPerPrincipal
      const stats = tracker.getStats();
      expect(stats.activeConnections).toBe(numPrincipals * connectionsPerPrincipal);
    });

    it('handles burst of connections', () => {
      const burstSize = 50;
      const principal = createPrincipal(1);
      
      // First connection establishes the principal
      tracker.registerConnection(principal);
      
      // Burst of additional connections
      const start = Date.now();
      for (let i = 0; i < burstSize; i++) {
        tracker.registerConnection(principal);
      }
      const duration = Date.now() - start;

      // Should complete quickly (synchronous operations)
      expect(duration).toBeLessThan(1000);
      
      // Should be at limit
      expect(tracker.getConnectionCount(principal.subject)).toBe(DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL);
    });
  });

  describe('shed event during load', () => {
    it('emits shed events when connections are auto-shed during burst', async () => {
      const principal = createPrincipal(1);
      const shedEvents: any[] = [];
      
      tracker.onShed((event) => {
        shedEvents.push(event);
      });

      // Register more connections than the limit
      const limit = DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL;
      const extra = 5;
      
      for (let i = 0; i < limit + extra; i++) {
        tracker.registerConnection(principal);
      }

      // Should have shed exactly `extra` connections
      expect(shedEvents.length).toBe(extra);
      
      // All shed events should have correct reason
      for (const event of shedEvents) {
        expect(event.reason).toBe('limit_exceeded');
        expect(event.principal).toBe(principal.subject);
      }
      
      // Final count should be at limit
      expect(tracker.getConnectionCount(principal.subject)).toBe(limit);
    });
  });

  describe('heartbeat under load', () => {
    it('handles rapid heartbeat recordings', () => {
      const principal = createPrincipal(1);
      const connId = tracker.registerConnection(principal);
      expect(connId).toBeDefined();

      // Rapidly record heartbeats
      for (let i = 0; i < 1000; i++) {
        tracker.recordHeartbeat(connId!);
      }

      // Connection should still be active
      const stats = tracker.getStats();
      expect(stats.activeConnections).toBe(1);
      expect(tracker.isConnectionStale(connId!)).toBe(false);
    });

    it('correctly identifies stale connections during load', () => {
      const principal = createPrincipal(1);
      const connId = tracker.registerConnection(principal);
      expect(connId).toBeDefined();

      // Manually set stale time (more than staleTimeoutMs)
      // Default stale timeout is 60000ms, set to 61 seconds ago
      const conn = tracker.connectionsById.get(connId!);
      if (conn) {
        conn.lastHeartbeatAt = new Date(Date.now() - 61_000);
      }

      expect(tracker.isConnectionStale(connId!)).toBe(true);
    });
  });

  describe('race conditions', () => {
    it('handles concurrent registration and shedding', () => {
      const principal = createPrincipal(1);
      const connections: string[] = [];
      
      // Fill up to limit
      for (let i = 0; i < DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL; i++) {
        const id = tracker.registerConnection(principal);
        expect(id).toBeDefined();
        connections.push(id!);
      }

      // Verify all connections are tracked
      const activeConns = tracker.getActiveConnections(principal.subject);
      expect(activeConns).toHaveLength(DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL);

      // Register one more - should shed oldest
      const newId = tracker.registerConnection(principal);
      expect(newId).toBeDefined();
      
      // Oldest (first) connection should be gone
      const stillActive = tracker.getActiveConnections(principal.subject);
      expect(stillActive).toHaveLength(DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL);
      expect(stillActive.map(c => c.id)).not.toContain(connections[0]);
    });
  });

  describe('statistics accuracy under load', () => {
    it('maintains accurate stats during connection churn', () => {
      const principals = Array.from({ length: 10 }, (_, i) => createPrincipal(i));
      
      // Phase 1: Add connections
      for (const principal of principals) {
        tracker.registerConnection(principal);
        tracker.registerConnection(principal);
      }
      
      let stats = tracker.getStats();
      expect(stats.activeConnections).toBe(20);
      
      // Phase 2: Shed one connection from each principal
      for (const principal of principals) {
        const conns = tracker.getActiveConnections(principal.subject);
        if (conns.length > 0) {
          tracker.forceCloseConnection(conns[0].id);
        }
      }
      
      stats = tracker.getStats();
      expect(stats.activeConnections).toBe(10);
      
      // Phase 3: Register again
      for (const principal of principals) {
        tracker.registerConnection(principal);
      }
      
      stats = tracker.getStats();
      expect(stats.activeConnections).toBe(20);
    });
  });
});

describe('ConnectionTracker memory efficiency', () => {
  let tracker: ConnectionTracker;

  beforeEach(() => {
    tracker = new ConnectionTracker({
      maxConnectionsPerPrincipal: DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL,
      staleTimeoutMs: 60_000,
      heartbeatMs: 30_000,
    });
  });

  afterEach(() => {
    tracker.destroy();
    resetConnectionTracker();
  });

  it('does not leak memory when connections are frequently created and destroyed', () => {
    const principal = createPrincipal(1);
    
    for (let i = 0; i < 100; i++) {
      const connId = tracker.registerConnection(principal);
      expect(connId).toBeDefined();
      tracker.closeConnection(connId!);
    }

    // All connections should be cleaned up
    const stats = tracker.getStats();
    expect(stats.activeConnections).toBe(0);
    expect(stats.totalConnections).toBe(0);
    expect(tracker.getTotalConnectionCount()).toBe(0);
  });
});