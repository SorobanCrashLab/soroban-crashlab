/**
 * Server-side connection tracker for SSE streams (#HRD-096).
 *
 * Enforces per-principal connection limits with backpressure,
 * heartbeats, and graceful shedding. Tracked connections are
 * keyed by principal subject for fine-grained control.
 */

import type { RbacPrincipal } from '../rbac';

// ─── Constants ───────────────────────────────────────────────────────────────────

/** Default max connections per authenticated principal. */
export const DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL = 10;

/** How long before we consider a connection stale (no heartbeat). */
export const DEFAULT_STALE_TIMEOUT_MS = 30_000;

/** Heartbeat interval for active connections. */
export const DEFAULT_HEARTBEAT_MS = 15_000;

/** Time to wait before attempting to reconnect a shed connection. */
export const DEFAULT_RECONNECT_DELAY_MS = 5_000;

// ─── Types ─────────────────────────────────────────────────────────────────────

/** Connection state. */
export type ConnectionState = 'active' | 'shed_graceful' | 'shed_force' | 'closed';

/** Shed event emitted when a connection is terminated. */
export interface ShedEvent {
  /** The principal whose connection was shed. */
  principal: string;
  /** The connection that was shed. */
  connectionId: string;
  /** Reason for shedding. */
  reason: 'limit_exceeded' | 'stale' | 'server_recycling' | 'force_disconnect';
  /** When the shed happened. */
  at: Date;
  /** How many connections the principal had at shed time. */
  activeCountAtShed: number;
}

/** Heartbeat event received from a client. */
export interface HeartbeatEvent {
  /** Connection that sent the heartbeat. */
  connectionId: string;
  /** When it was received. */
  at: Date;
}

/** A tracked SSE connection. */
export interface TrackedConnection {
  /** Unique connection identifier. */
  readonly id: string;
  /** The authenticated principal. */
  readonly principal: RbacPrincipal;
  /** When the connection was established. */
  readonly createdAt: Date;
  /** Last time we received a heartbeat from this connection. */
  lastHeartbeatAt: Date;
  /** Current connection state. */
  state: ConnectionState;
  /** Sequence number of last sent event. */
  lastSeq: number;
}

/** Options for creating a connection tracker. */
export interface ConnectionTrackerOptions {
  /** Maximum connections per principal (authenticated users). */
  maxConnectionsPerPrincipal?: number;
  /** Maximum connections for anonymous principals. */
  maxConnectionsForAnonymous?: number;
  /** How long before a connection is considered stale. */
  staleTimeoutMs?: number;
  /** Heartbeat interval for active connections. */
  heartbeatMs?: number;
}

/** Callback fired when a connection is shed. */
export type ShedCallback = (event: ShedEvent) => void;

// ─── Connection Tracker ────────────────────────────────────────────────────────

/**
 * Tracks SSE connections per principal with limits and shedding.
 *
 * Each connection is identified by a unique ID and associated with
 * a principal. When limits are exceeded, the oldest connections
 * are gracefully shed with client notification.
 */
export class ConnectionTracker {
  private readonly _connectionsById = new Map<string, TrackedConnection>();
  private readonly _connectionsByPrincipal = new Map<string, Set<string>>();
  private readonly _shedCallbacks = new Set<ShedCallback>();
  private readonly _options: Required<ConnectionTrackerOptions>;
  private _staleCheckTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ConnectionTrackerOptions = {}) {
    this._options = {
      maxConnectionsPerPrincipal: options.maxConnectionsPerPrincipal ?? DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL,
      maxConnectionsForAnonymous: options.maxConnectionsForAnonymous ?? DEFAULT_MAX_CONNECTIONS_PER_PRINCIPAL * 2,
      staleTimeoutMs: options.staleTimeoutMs ?? DEFAULT_STALE_TIMEOUT_MS,
      heartbeatMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    };
    this.startStaleChecker();
  }

  /** Start the periodic stale connection checker. */
  private startStaleChecker(): void {
    this._staleCheckTimer = setInterval(() => {
      this.checkStaleConnections();
    }, this._options.heartbeatMs / 2).unref();
  }

  /** Check for stale connections and shed them. */
  private checkStaleConnections(): void {
    const now = Date.now();
    for (const conn of this._connectionsById.values()) {
      if (conn.state !== 'active') continue;
      
      const staleMs = now - conn.lastHeartbeatAt.getTime();
      if (staleMs > this._options.staleTimeoutMs) {
        this.shedConnection(conn.id, 'stale');
      }
    }
  }

  /** Get the max connections allowed for a principal. */
  private getLimitForPrincipal(principal: RbacPrincipal): number {
    if (!principal.authenticated) {
      return this._options.maxConnectionsForAnonymous;
    }
    return this._options.maxConnectionsPerPrincipal;
  }

  /** Get the set of connection IDs for a principal. */
  private getConnectionsForPrincipal(principalSubject: string): Set<string> {
    let conns = this._connectionsByPrincipal.get(principalSubject);
    if (!conns) {
      conns = new Set<string>();
      this._connectionsByPrincipal.set(principalSubject, conns);
    }
    return conns;
  }

  /**
   * Check if a new connection can be accepted for the principal.
   * Returns true if under limit, false if connection should be shed.
   */
  canAcceptConnection(principal: RbacPrincipal): boolean {
    const limit = this.getLimitForPrincipal(principal);
    const connsForPrincipal = this.getConnectionsForPrincipal(principal.subject);
    return connsForPrincipal.size < limit;
  }

  /**
   * Register a new connection.
   * Returns the connection ID if accepted, or null if shed immediately due to backpressure.
   */
  registerConnection(principal: RbacPrincipal): string | null {
    // First check if we need to shed an existing connection
    const limit = this.getLimitForPrincipal(principal);
    const existingConns = this.getConnectionsForPrincipal(principal.subject);
    
    if (existingConns.size >= limit) {
      // Emit backpressure - shed the oldest connection
      const oldestId = this.findOldestConnectionForPrincipal(principal.subject);
      if (oldestId) {
        this.shedConnection(oldestId, 'limit_exceeded');
      }
    }

    const connId = this.generateConnectionId(principal);
    const now = new Date();
    
    const conn: TrackedConnection = {
      id: connId,
      principal,
      createdAt: now,
      lastHeartbeatAt: now,
      state: 'active',
      lastSeq: 0,
    };
    
    this._connectionsById.set(connId, conn);
    this.getConnectionsForPrincipal(principal.subject).add(connId);
    
    return connId;
  }

  /** Find the oldest active connection for a principal. */
  private findOldestConnectionForPrincipal(principalSubject: string): string | null {
    const conns = this.getConnectionsForPrincipal(principalSubject);
    let oldest: TrackedConnection | null = null;
    
    for (const id of conns) {
      const conn = this._connectionsById.get(id);
      if (conn && conn.state === 'active') {
        if (!oldest || conn.createdAt < oldest.createdAt) {
          oldest = conn;
        }
      }
    }
    
    return oldest?.id ?? null;
  }

  /** Generate a unique connection ID. */
  private generateConnectionId(principal: RbacPrincipal): string {
    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(2, 8);
    return `${principal.subject.replace(/:/g, '_')}_${timestamp}_${random}`;
  }

  /**
   * Record a heartbeat for a connection.
   */
  recordHeartbeat(connectionId: string): void {
    const conn = this._connectionsById.get(connectionId);
    if (conn && conn.state === 'active') {
      conn.lastHeartbeatAt = new Date();
    }
  }

  /**
   * Get the current connection count for a principal.
   */
  getConnectionCount(principalSubject: string): number {
    return this.getConnectionsForPrincipal(principalSubject).size;
  }

  /**
   * Get all active connections for a principal.
   */
  getActiveConnections(principalSubject: string): TrackedConnection[] {
    const ids = this.getConnectionsForPrincipal(principalSubject);
    const result: TrackedConnection[] = [];
    
    for (const id of ids) {
      const conn = this._connectionsById.get(id);
      if (conn && conn.state === 'active') {
        result.push(conn);
      }
    }
    
    return result;
  }

  /**
   * Get total connection count across all principals.
   */
  getTotalConnectionCount(): number {
    let count = 0;
    for (const conn of this._connectionsById.values()) {
      if (conn.state === 'active') {
        count++;
      }
    }
    return count;
  }

  /**
   * Get direct access to the connections map (read-only for iteration).
   * Used by SSE route to check connection state.
   */
  get connectionsById(): Map<string, TrackedConnection> {
    return this._connectionsById;
  }

  /**
   * Shed a connection gracefully.
   * Emits a ShedEvent to all registered callbacks.
   */
  shedConnection(connectionId: string, reason: ShedEvent['reason']): boolean {
    const conn = this._connectionsById.get(connectionId);
    if (!conn || conn.state !== 'active') {
      return false;
    }

    conn.state = 'shed_graceful';
    
    const shedEvent: ShedEvent = {
      principal: conn.principal.subject,
      connectionId: conn.id,
      reason,
      at: new Date(),
      activeCountAtShed: this.getConnectionsForPrincipal(conn.principal.subject).size,
    };
    
    // Notify callbacks
    for (const cb of this._shedCallbacks) {
      try {
        cb(shedEvent);
      } catch {
        // Ignore callback errors
      }
    }
    
    // Remove from tracking
    this._connectionsById.delete(connectionId);
    this.getConnectionsForPrincipal(conn.principal.subject).delete(connectionId);
    
    return true;
  }

  /**
   * Force close a connection.
   */
  forceCloseConnection(connectionId: string): boolean {
    const conn = this._connectionsById.get(connectionId);
    if (!conn || conn.state !== 'active') {
      return false;
    }

    conn.state = 'shed_force';
    
    const shedEvent: ShedEvent = {
      principal: conn.principal.subject,
      connectionId: conn.id,
      reason: 'force_disconnect',
      at: new Date(),
      activeCountAtShed: this.getConnectionsForPrincipal(conn.principal.subject).size,
    };
    
    // Notify callbacks
    for (const cb of this._shedCallbacks) {
      try {
        cb(shedEvent);
      } catch {
        // Ignore callback errors
      }
    }
    
    // Remove from tracking
    this._connectionsById.delete(connectionId);
    this.getConnectionsForPrincipal(conn.principal.subject).delete(connectionId);
    
    return true;
  }

  /**
   * Close a connection when client disconnects.
   */
  closeConnection(connectionId: string): void {
    const conn = this._connectionsById.get(connectionId);
    if (!conn) return;
    
    conn.state = 'closed';
    this._connectionsById.delete(connectionId);
    this.getConnectionsForPrincipal(conn.principal.subject).delete(connectionId);
  }

  /**
   * Increment the sequence number for a connection.
   * Returns the new sequence number.
   */
  incrementSeq(connectionId: string): number {
    const conn = this._connectionsById.get(connectionId);
    if (!conn) return -1;
    conn.lastSeq++;
    return conn.lastSeq;
  }

  /**
   * Get the last sequence for a connection.
   */
  getLastSeq(connectionId: string): number {
    const conn = this._connectionsById.get(connectionId);
    return conn?.lastSeq ?? 0;
  }

  /**
   * Get last heartbeat time for a connection.
   */
  getLastHeartbeat(connectionId: string): Date | null {
    const conn = this._connectionsById.get(connectionId);
    return conn?.lastHeartbeatAt ?? null;
  }

  /**
   * Check if a connection is stale (no heartbeat for too long).
   */
  isConnectionStale(connectionId: string): boolean {
    const conn = this._connectionsById.get(connectionId);
    if (!conn) return true;
    
    const now = Date.now();
    const lastMs = conn.lastHeartbeatAt.getTime();
    
    return (now - lastMs) > this._options.staleTimeoutMs;
  }

  /**
   * Register a callback for when connections are shed.
   */
  onShed(callback: ShedCallback): () => void {
    this._shedCallbacks.add(callback);
    return () => {
      this._shedCallbacks.delete(callback);
    };
  }

  /**
   * Get statistics about current connections.
   */
  getStats(): {
    totalConnections: number;
    activeConnections: number;
    shedConnections: number;
    connectionsByPrincipal: Map<string, number>;
  } {
    const byPrincipal = new Map<string, number>();
    let active = 0;
    let shed = 0;

    for (const [, conn] of this._connectionsById) {
      if (conn.state === 'active') {
        active++;
        const count = byPrincipal.get(conn.principal.subject) ?? 0;
        byPrincipal.set(conn.principal.subject, count + 1);
      } else {
        shed++;
      }
    }

    return {
      totalConnections: active + shed,
      activeConnections: active,
      shedConnections: shed,
      connectionsByPrincipal: byPrincipal,
    };
  }

  /**
   * Clean up all connections (shutdown).
   */
  shutdown(): void {
    for (const conn of this._connectionsById.values()) {
      conn.state = 'closed';
    }
    this._connectionsById.clear();
    this._connectionsByPrincipal.clear();
  }

  /**
   * Clean up the stale check timer.
   */
  destroy(): void {
    if (this._staleCheckTimer) {
      clearInterval(this._staleCheckTimer);
      this._staleCheckTimer = null;
    }
    this.shutdown();
  }
}

// ─── Singleton Instance ──────────────────────────────────────────────────────

/**
 * Global connection tracker instance.
 * Process-wide singleton for tracking all SSE connections.
 */
let globalTracker: ConnectionTracker | null = null;

/**
 * Get or create the global connection tracker.
 */
export function getConnectionTracker(options?: ConnectionTrackerOptions): ConnectionTracker {
  if (!globalTracker) {
    globalTracker = new ConnectionTracker(options);
  }
  return globalTracker;
}

/**
 * Reset the global tracker (for testing).
 */
export function resetConnectionTracker(): void {
  if (globalTracker) {
    globalTracker.destroy();
    globalTracker = null;
  }
}