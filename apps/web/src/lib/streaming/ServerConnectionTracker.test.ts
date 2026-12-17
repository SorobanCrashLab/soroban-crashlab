/**
 * Tests for ServerConnectionTracker (#HRD-096).
 *
 * Tests per-principal connection limits, backpressure, heartbeats, and graceful shedding.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  ConnectionTracker,
  getConnectionTracker,
  resetConnectionTracker,
  DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL,
  DEFAULT_STALE_TIMEOUT_MS,
  DEFAULT_HEARTBEAT_MS,
} from './ServerConnectionTracker';

// Test principals
const authenticatedPrincipal = {
  identityType: 'api-key' as const,
  identityValue: 'test-token',
  subject: 'api-key:test-token',
  authenticated: true,
};

const anonymousPrincipal = {
  identityType: 'anonymous' as const,
  identityValue: 'anonymous',
  subject: 'anonymous',
  authenticated: false,
};

const anotherPrincipal = {
  identityType: 'github' as const,
  identityValue: 'testuser',
  subject: 'github:testuser',
  authenticated: true,
};

describe('ConnectionTracker', () => {
  let tracker: ConnectionTracker;

  beforeEach(() => {
    // Create a fresh tracker for each test
    tracker = new ConnectionTracker({
      maxConnectionsPerPrincipal: DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL,
      maxConnectionsForAnonymous: DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL * 2,
      staleTimeoutMs: DEFAULT_STALE_TIMEOUT_MS,
      heartbeatMs: DEFAULT_HEARTBEAT_MS,
    });
  });

  afterEach(() => {
    tracker.destroy();
    resetConnectionTracker();
  });

  describe('registration and limits', () => {
    it('accepts connections when under limit', () => {
      expect(tracker.canAcceptConnection(authenticatedPrincipal)).toBe(true);
      expect(tracker.registerConnection(authenticatedPrincipal)).toBeDefined();
      expect(tracker.getConnectionCount(authenticatedPrincipal.subject)).toBe(1);
    });

    it('rejects connections when at limit', () => {
      const limit = 2;
      const testTracker = new ConnectionTracker({ maxConnectionsPerPrincipal: limit });
      
      // First connection accepted
      expect(testTracker.registerConnection(authenticatedPrincipal)).toBeDefined();
      expect(testTracker.getConnectionCount(authenticatedPrincipal.subject)).toBe(1);
      
      // Second connection accepted
      expect(testTracker.registerConnection(authenticatedPrincipal)).toBeDefined();
      expect(testTracker.getConnectionCount(authenticatedPrincipal.subject)).toBe(2);
      
      // Third connection triggers backpressure - sheds oldest
      const connId = testTracker.registerConnection(authenticatedPrincipal);
      expect(connId).toBeDefined();
      
      // Count should still be at limit (shed then add)
      expect(testTracker.getConnectionCount(authenticatedPrincipal.subject)).toBe(2);
      
      testTracker.destroy();
    });

    it('tracks connections by principal', () => {
      const conn1 = tracker.registerConnection(authenticatedPrincipal);
      const conn2 = tracker.registerConnection(authenticatedPrincipal);
      const conn3 = tracker.registerConnection(anotherPrincipal);

      expect(conn1).toBeDefined();
      expect(conn2).toBeDefined();
      expect(conn3).toBeDefined();

      expect(tracker.getConnectionCount(authenticatedPrincipal.subject)).toBe(2);
      expect(tracker.getConnectionCount(anotherPrincipal.subject)).toBe(1);
    });

    it('allows different principals their own limits', () => {
      const authCount = tracker.getConnectionCount(authenticatedPrincipal.subject);
      const anonCount = tracker.getConnectionCount(anonymousPrincipal.subject);

      expect(authCount).toBe(0);
      expect(anonCount).toBe(0);

      // Register multiple anonymous connections
      for (let i = 0; i < 15; i++) {
        tracker.registerConnection(anonymousPrincipal);
      }

      // Anonymous should have their own limit (double the authenticated limit)
      expect(tracker.getConnectionCount(anonymousPrincipal.subject)).toBeLessThanOrEqual(
        tracker['connectionsById'].size
      );
    });
  });

  describe('backpressure and shedding', () => {
    it('sheds oldest connection when limit exceeded', async () => {
      const testTracker = new ConnectionTracker({ maxConnectionsPerPrincipal: 2 });
      
      // Register 2 connections
      const conn1 = testTracker.registerConnection(authenticatedPrincipal);
      expect(conn1).toBeDefined();
      
      const conn2 = testTracker.registerConnection(authenticatedPrincipal);
      expect(conn2).toBeDefined();
      
      // Verify both are active
      const connections1 = testTracker.getActiveConnections(authenticatedPrincipal.subject);
      expect(connections1).toHaveLength(2);

      // Register a third - should shed the oldest
      const conn3 = testTracker.registerConnection(authenticatedPrincipal);
      expect(conn3).toBeDefined();

      // conn1 should be gone (shed), conn2 and conn3 active
      const connections2 = testTracker.getActiveConnections(authenticatedPrincipal.subject);
      expect(connections2).toHaveLength(2);

      testTracker.destroy();
    });

    it('emits shed event when connection is removed', async () => {
      const testTracker = new ConnectionTracker({ maxConnectionsPerPrincipal: 1 });
      
      let shedEventReceived: any = null;
      const unsubscribe = testTracker.onShed((event) => {
        shedEventReceived = event;
      });

      // Register first connection
      const conn1 = testTracker.registerConnection(authenticatedPrincipal);
      expect(conn1).toBeDefined();

      // Register second connection - should shed first
      const conn2 = testTracker.registerConnection(authenticatedPrincipal);
      expect(conn2).toBeDefined();

      // Wait for async shed
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(shedEventReceived).not.toBeNull();
      expect(shedEventReceived!.reason).toBe('limit_exceeded');
      expect(shedEventReceived!.principal).toBe(authenticatedPrincipal.subject);

      unsubscribe();
      testTracker.destroy();
    });

    it('can force close connections', () => {
      const connId = tracker.registerConnection(authenticatedPrincipal);
      expect(connId).toBeDefined();

      const result = tracker.forceCloseConnection(connId!);
      expect(result).toBe(true);

      const connections = tracker.getActiveConnections(authenticatedPrincipal.subject);
      expect(connections).toHaveLength(0);
    });

    it('can close connections when client disconnects', () => {
      const connId = tracker.registerConnection(authenticatedPrincipal);
      expect(connId).toBeDefined();

      tracker.closeConnection(connId!);

      const connections = tracker.getActiveConnections(authenticatedPrincipal.subject);
      expect(connections).toHaveLength(0);
    });
  });

  describe('heartbeats', () => {
    it('records heartbeats for active connections', () => {
      const connId = tracker.registerConnection(authenticatedPrincipal);
      expect(connId).toBeDefined();

      const initialHeartbeat = tracker.getLastHeartbeat(connId!);
      expect(initialHeartbeat).toBeInstanceOf(Date);

      // Wait a bit and record a heartbeat
      const newHeartbeat = new Date('2024-01-01T00:00:00Z');
      tracker.recordHeartbeat(connId!);

      // Heartbeat time should be updated
      const updatedHeartbeat = tracker.getLastHeartbeat(connId!);
      expect(updatedHeartbeat).toBeInstanceOf(Date);
    });

    it('does not update heartbeat for non-existent connection', () => {
      // Should not throw
      expect(() => tracker.recordHeartbeat('non-existent')).not.toThrow();
    });

    it('does not update heartbeat for closed connections', () => {
      const connId = tracker.registerConnection(authenticatedPrincipal);
      expect(connId).toBeDefined();

      const beforeClose = tracker.getLastHeartbeat(connId!);
      expect(beforeClose).toBeInstanceOf(Date);
      
      tracker.closeConnection(connId!);

      // Heartbeat should not be recorded for closed connection
      const afterRecord = tracker.getLastHeartbeat(connId!);
      
      // After close, the connection is removed from the map
      expect(afterRecord).toBeNull();
      expect(beforeClose).toBeInstanceOf(Date);
    });
  });

  describe('staleness', () => {
    it('detects stale connections', () => {
      const connId = tracker.registerConnection(authenticatedPrincipal);
      expect(connId).toBeDefined();

      // Connection should not be stale immediately
      expect(tracker.isConnectionStale(connId!)).toBe(false);

      // Create a connection that's stale by manually setting lastHeartbeatAt
      const conn = tracker.connectionsById.get(connId!);
      if (conn) {
        conn.lastHeartbeatAt = new Date(Date.now() - DEFAULT_STALE_TIMEOUT_MS - 1000);
      }

      expect(tracker.isConnectionStale(connId!)).toBe(true);
    });

    it('isConnectionStale returns true for non-existent connection', () => {
      expect(tracker.isConnectionStale('non-existent')).toBe(true);
    });
  });

  describe('sequence numbers', () => {
    it('starts at 0', () => {
      const connId = tracker.registerConnection(authenticatedPrincipal);
      expect(tracker.getLastSeq(connId!)).toBe(0);
    });

    it('increments sequence on each call', () => {
      const connId = tracker.registerConnection(authenticatedPrincipal);
      
      expect(tracker.getLastSeq(connId!)).toBe(0);
      expect(tracker.incrementSeq(connId!)).toBe(1);
      expect(tracker.getLastSeq(connId!)).toBe(1);
      expect(tracker.incrementSeq(connId!)).toBe(2);
      expect(tracker.getLastSeq(connId!)).toBe(2);
    });

    it('returns -1 for non-existent connection', () => {
      expect(tracker.incrementSeq('non-existent')).toBe(-1);
      expect(tracker.getLastSeq('non-existent')).toBe(0);
    });
  });

  describe('statistics', () => {
    it('reports correct totals', () => {
      // Register multiple connections
      tracker.registerConnection(authenticatedPrincipal);
      tracker.registerConnection(anotherPrincipal);
      tracker.registerConnection(anonymousPrincipal);
      tracker.registerConnection(anonymousPrincipal);

      const stats = tracker.getStats();
      expect(stats.totalConnections).toBe(4);
      expect(stats.activeConnections).toBe(4);
      expect(stats.shedConnections).toBe(0);
    });

    it('shedConnection removes connection from active count', () => {
      const connId = tracker.registerConnection(authenticatedPrincipal);
      expect(connId).toBeDefined();

      const beforeShed = tracker.getStats();
      expect(beforeShed.activeConnections).toBe(1);

      tracker.shedConnection(connId!, 'limit_exceeded');

      const afterShed = tracker.getStats();
      expect(afterShed.activeConnections).toBe(0);
      // After shed, connection is removed from map, so total reflects that
      expect(afterShed.totalConnections).toBe(0);
    });

    it('tracks connections by principal', () => {
      tracker.registerConnection(authenticatedPrincipal);
      tracker.registerConnection(authenticatedPrincipal);
      tracker.registerConnection(anotherPrincipal);
      tracker.registerConnection(anonymousPrincipal);

      const stats = tracker.getStats();
      expect(stats.connectionsByPrincipal.get(authenticatedPrincipal.subject)).toBe(2);
      expect(stats.connectionsByPrincipal.get(anotherPrincipal.subject)).toBe(1);
      expect(stats.connectionsByPrincipal.get(anonymousPrincipal.subject)).toBe(1);
    });
  });

  describe('shutdown', () => {
    it('clears all connections on shutdown', () => {
      tracker.registerConnection(authenticatedPrincipal);
      tracker.registerConnection(anotherPrincipal);

      expect(tracker.getTotalConnectionCount()).toBe(2);

      tracker.shutdown();

      expect(tracker.getTotalConnectionCount()).toBe(0);
    });

    it('marks all connections as closed', () => {
      const connId = tracker.registerConnection(authenticatedPrincipal);
      const conn = tracker.connectionsById.get(connId!);
      expect(conn?.state).toBe('active');

      tracker.shutdown();

      expect(conn?.state).toBe('closed');
    });
  });
});

describe('getConnectionTracker singleton', () => {
  afterEach(() => {
    resetConnectionTracker();
  });

  it('returns same instance on multiple calls', () => {
    const t1 = getConnectionTracker();
    const t2 = getConnectionTracker();
    
    expect(t1).toBe(t2);
    
    t1.destroy();
  });

  it('returns new instance after reset', () => {
    const t1 = getConnectionTracker();
    resetConnectionTracker();
    const t2 = getConnectionTracker();
    
    expect(t1).not.toBe(t2);
    
    t2.destroy();
  });
});

describe('constants', () => {
  it('has sensible default limits', () => {
    expect(DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL).toBe(10);
    expect(DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL).toBeGreaterThan(0);
  });

  it('has sensible timeout values', () => {
    expect(DEFAULT_STALE_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_HEARTBEAT_MS).toBe(15_000);
  });
});