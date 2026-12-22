/**
 * Client-side transactional data layer with compensating rollback (#2533).
 * 
 * Provides staged execution with best-effort rollback for multi-record updates.
 * NOT atomic - if the process crashes mid-transaction, partial state may persist.
 * Use for client-side consistency only.
 */

export class TransactionLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransactionLimitError';
  }
}

export class TransactionTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransactionTimeoutError';
  }
}

interface Operation {
  type: 'create' | 'update' | 'delete';
  path: string;
  id?: string;
  data?: unknown;
  originalData?: unknown; // For rollback
}

/**
 * Transaction context providing scoped data access.
 */
export interface Transaction {
  get(path: string, id: string): Promise<unknown>;
  create(path: string, data: unknown): Promise<{ id: string }>;
  update(path: string, id: string, data: unknown): Promise<void>;
  delete(path: string, id: string): Promise<void>;
}

export interface TransactionOptions {
  /** Maximum number of operations allowed in a single transaction */
  maxOperations?: number;
  /** Transaction timeout in milliseconds */
  timeout?: number;
}

const DEFAULT_OPTIONS: Required<TransactionOptions> = {
  maxOperations: 50,
  timeout: 30000,
};

/**
 * Executes a function within a transactional context.
 * 
 * Operations are staged in memory, then executed sequentially against the API.
 * On failure, compensating operations are executed in reverse order.
 * 
 * @throws {TransactionLimitError} when operation count exceeds maxOperations
 * @throws {TransactionTimeoutError} when execution exceeds timeout
 * @throws Original error from failed operation (with rollback errors attached if any)
 */
export async function withTransaction<T>(
  fn: (tx: Transaction) => Promise<T>,
  options: TransactionOptions = {}
): Promise<T> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const operations: Operation[] = [];
  const startTime = Date.now();
  let operationCount = 0;
  
  function checkLimit(): void {
    operationCount += 1;
    if (operationCount > opts.maxOperations) {
      throw new TransactionLimitError(
        `Transaction limit exceeded: ${operationCount} operations (max: ${opts.maxOperations})`
      );
    }
  }
  
  function checkTimeout(): void {
    const elapsed = Date.now() - startTime;
    if (elapsed > opts.timeout) {
      throw new TransactionTimeoutError(
        `Transaction timeout: ${elapsed}ms (max: ${opts.timeout}ms)`
      );
    }
  }
  
  // Build the transaction context
  const tx: Transaction = {
    async get(path: string, id: string): Promise<unknown> {
      checkLimit();
      checkTimeout();
      
      const response = await fetch(`${path}/${id}`);
      if (!response.ok) {
        throw new Error(`GET ${path}/${id} failed: ${response.statusText}`);
      }
      return response.json();
    },
    
    async create(path: string, data: unknown): Promise<{ id: string }> {
      checkLimit();
      checkTimeout();
      
      // Stage the operation
      operations.push({ type: 'create', path, data });
      
      // Return a placeholder ID (will be replaced with real ID during execution)
      return { id: `pending-${operations.length}` };
    },
    
    async update(path: string, id: string, data: unknown): Promise<void> {
      checkLimit();
      checkTimeout();
      
      // Fetch original data for rollback
      const originalData = await tx.get(path, id);
      
      // Stage the operation
      operations.push({ type: 'update', path, id, data, originalData });
    },
    
    async delete(path: string, id: string): Promise<void> {
      checkLimit();
      checkTimeout();
      
      // Fetch original data for rollback
      const originalData = await tx.get(path, id);
      
      // Stage the operation
      operations.push({ type: 'delete', path, id, originalData });
    },
  };
  
  // Execute the transaction function
  let result: T;
  try {
    result = await fn(tx);
  } catch (error) {
    // Transaction function threw - nothing to rollback if error was during staging
    throw error;
  }
  
  // If no operations were staged, return immediately
  if (operations.length === 0) {
    return result;
  }
  
  // Execute staged operations
  const executedOperations: Array<Operation & { realId?: string }> = [];
  
  try {
    for (const op of operations) {
      checkTimeout();
      
      if (op.type === 'create') {
        const response = await fetch(op.path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(op.data),
        });
        
        if (!response.ok) {
          throw new Error(`CREATE ${op.path} failed: ${response.statusText}`);
        }
        
        const { id } = await response.json();
        executedOperations.push({ ...op, realId: id });
      } else if (op.type === 'update') {
        const response = await fetch(`${op.path}/${op.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(op.data),
        });
        
        if (!response.ok) {
          throw new Error(`UPDATE ${op.path}/${op.id} failed: ${response.statusText}`);
        }
        
        executedOperations.push(op);
      } else if (op.type === 'delete') {
        const response = await fetch(`${op.path}/${op.id}`, {
          method: 'DELETE',
        });
        
        if (!response.ok) {
          throw new Error(`DELETE ${op.path}/${op.id} failed: ${response.statusText}`);
        }
        
        executedOperations.push(op);
      }
    }
    
    // All operations succeeded
    return result;
  } catch (error) {
    // Operation failed - attempt rollback in reverse order
    const rollbackErrors: Error[] = [];
    
    for (let i = executedOperations.length - 1; i >= 0; i--) {
      try {
        const op = executedOperations[i];
        
        if (op.type === 'create') {
          // Compensate by deleting the created resource
          const deleteResponse = await fetch(`${op.path}/${op.realId}`, {
            method: 'DELETE',
          });
          
          if (!deleteResponse.ok) {
            rollbackErrors.push(
              new Error(`Rollback failed: could not delete ${op.path}/${op.realId}`)
            );
          }
        } else if (op.type === 'update') {
          // Compensate by restoring original data
          const restoreResponse = await fetch(`${op.path}/${op.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(op.originalData),
          });
          
          if (!restoreResponse.ok) {
            rollbackErrors.push(
              new Error(`Rollback failed: could not restore ${op.path}/${op.id}`)
            );
          }
        } else if (op.type === 'delete') {
          // Compensate by recreating the deleted resource
          const recreateResponse = await fetch(op.path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(op.originalData),
          });
          
          if (!recreateResponse.ok) {
            rollbackErrors.push(
              new Error(`Rollback failed: could not recreate ${op.path}/${op.id}`)
            );
          }
        }
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError as Error);
      }
    }
    
    // Attach rollback errors to the original error
    if (rollbackErrors.length > 0) {
      const originalError = error as Error;
      (originalError as Error & { rollbackErrors?: Error[] }).rollbackErrors = rollbackErrors;
    }
    
    throw error;
  }
}
