/**
 * Static query depth and complexity limits (#2254).
 *
 * Limits are enforced before execution so a deeply nested or wide query can
 * never reach the data source. Complexity is AST-based and deliberately
 * conservative: list fields are charged `weight * limit`, and a `limit` passed
 * through a variable is charged at `maxPageSize` because its runtime value is
 * not known statically.
 */

import {
  GraphQLError,
  Kind,
  getNamedType,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from 'graphql';

export interface QueryLimits {
  maxDepth: number;
  maxComplexity: number;
  maxPageSize: number;
  defaultPageSize: number;
  maxQueryLength: number;
}

export const DEFAULT_QUERY_LIMITS: QueryLimits = {
  maxDepth: 10,
  maxComplexity: 5_000,
  maxPageSize: 100,
  defaultPageSize: 20,
  maxQueryLength: 50_000,
};

/**
 * Cost per list field. Single-object fields default to cost 1.
 * Keys are `ParentType.field`.
 */
export const FIELD_COMPLEXITY: Record<string, number> = {
  'Query.runs': 5,
  'Query.campaigns': 2,
  'Query.crashes': 5,
  'Query.artifacts': 2,
  'Query.integrations': 2,
  'Campaign.runs': 5,
  'Run.crashes': 5,
  'Run.artifacts': 2,
};

export interface QueryMetrics {
  depth: number;
  complexity: number;
}

export class QueryLimitError extends GraphQLError {
  constructor(message: string, code: 'QUERY_TOO_DEEP' | 'QUERY_TOO_COMPLEX' | 'QUERY_TOO_LARGE') {
    super(message, { extensions: { code } });
    this.name = 'QueryLimitError';
  }
}

function intArgument(field: FieldNode, name: string): number | 'variable' | undefined {
  const argument = field.arguments?.find((arg) => arg.name.value === name);
  if (!argument) return undefined;
  if (argument.value.kind === Kind.INT) return Number.parseInt(argument.value.value, 10);
  if (argument.value.kind === Kind.VARIABLE) return 'variable';
  return undefined;
}

function effectiveLimit(field: FieldNode, limits: QueryLimits): number {
  const value = intArgument(field, 'limit');
  if (value === 'variable') return limits.maxPageSize;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.min(Math.max(1, Math.floor(value)), limits.maxPageSize);
  }
  return limits.defaultPageSize;
}

interface WalkContext {
  fragments: Map<string, FragmentDefinitionNode>;
  schema?: GraphQLSchema;
  limits: QueryLimits;
}

/** Resolves the named child type via the schema, falling back to a guess. */
function childTypeName(
  schema: GraphQLSchema | undefined,
  parentType: string,
  fieldName: string,
): string {
  const parent = schema?.getType(parentType);
  if (parent && 'getFields' in parent) {
    const fields = parent.getFields();
    const field = fields[fieldName];
    if (field) return getNamedType(field.type).name;
  }
  return fieldName.charAt(0).toUpperCase() + fieldName.slice(1);
}

function walkSelectionSet(
  selectionSet: SelectionSetNode,
  parentType: string,
  depth: number,
  context: WalkContext,
  seenFragments: Set<string>,
): QueryMetrics {
  let deepest = 0;
  let total = 0;

  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      // Introspection fields are metadata only; they get negligible cost.
      if (selection.name.value.startsWith('__')) {
        deepest = Math.max(deepest, depth + 1);
        total += 1;
        continue;
      }
      const fieldDepth = depth + 1;
      const key = `${parentType}.${selection.name.value}`;
      const weight = FIELD_COMPLEXITY[key];
      const fieldCost = weight ? weight * effectiveLimit(selection, context.limits) : 1;

      let childMetrics: QueryMetrics = { depth: 0, complexity: 0 };
      if (selection.selectionSet) {
        childMetrics = walkSelectionSet(
          selection.selectionSet,
          childTypeName(context.schema, parentType, selection.name.value),
          fieldDepth,
          context,
          seenFragments,
        );
      }
      deepest = Math.max(deepest, fieldDepth, childMetrics.depth);
      total += fieldCost + childMetrics.complexity;
    } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
      const name = selection.name.value;
      if (seenFragments.has(name)) continue;
      const fragment = context.fragments.get(name);
      if (!fragment) continue;
      const nextSeen = new Set(seenFragments);
      nextSeen.add(name);
      const metrics = walkSelectionSet(
        fragment.selectionSet,
        parentType,
        depth,
        context,
        nextSeen,
      );
      deepest = Math.max(deepest, metrics.depth);
      total += metrics.complexity;
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      const metrics = walkSelectionSet(
        selection.selectionSet,
        parentType,
        depth,
        context,
        seenFragments,
      );
      deepest = Math.max(deepest, metrics.depth);
      total += metrics.complexity;
    }
  }

  return { depth: deepest, complexity: total };
}

function collectFragments(document: DocumentNode): Map<string, FragmentDefinitionNode> {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(definition.name.value, definition);
    }
  }
  return fragments;
}

/**
 * Computes the worst-case depth and complexity across the selected operation
 * (or all operations when `operationName` is omitted). Passing the schema
 * lets the walker follow real field types; without it, nested `Campaign.runs`
 * / `Run.crashes` weights cannot be resolved reliably.
 */
export function analyzeDocument(
  document: DocumentNode,
  limits: QueryLimits = DEFAULT_QUERY_LIMITS,
  operationName?: string | null,
  schema?: GraphQLSchema,
): QueryMetrics {
  const fragments = collectFragments(document);
  const operations = document.definitions.filter(
    (definition): definition is OperationDefinitionNode =>
      definition.kind === Kind.OPERATION_DEFINITION,
  );
  const selected = operationName
    ? operations.filter((operation) => operation.name?.value === operationName)
    : operations;

  const context: WalkContext = { fragments, schema, limits };
  let depth = 0;
  let complexity = 0;
  for (const operation of selected) {
    const rootType =
      operation.operation === 'mutation'
        ? 'Mutation'
        : operation.operation === 'subscription'
          ? 'Subscription'
          : 'Query';
    const metrics = walkSelectionSet(
      operation.selectionSet,
      rootType,
      0,
      context,
      new Set(),
    );
    depth = Math.max(depth, metrics.depth);
    complexity = Math.max(complexity, metrics.complexity);
  }
  return { depth, complexity };
}

/** Throws a `QueryLimitError` when any limit is exceeded. */
export function assertWithinLimits(
  document: DocumentNode,
  limits: QueryLimits = DEFAULT_QUERY_LIMITS,
  operationName?: string | null,
  schema?: GraphQLSchema,
): QueryMetrics {
  const analyzed = analyzeDocument(document, limits, operationName, schema);
  if (analyzed.depth > limits.maxDepth) {
    throw new QueryLimitError(
      `Query depth ${analyzed.depth} exceeds the maximum of ${limits.maxDepth}.`,
      'QUERY_TOO_DEEP',
    );
  }
  if (analyzed.complexity > limits.maxComplexity) {
    throw new QueryLimitError(
      `Query complexity ${analyzed.complexity} exceeds the maximum of ${limits.maxComplexity}.`,
      'QUERY_TOO_COMPLEX',
    );
  }
  return analyzed;
}

/** Clamps a resolver's `limit` argument to the configured page bounds. */
export function clampLimit(
  value: number | null | undefined,
  limits: Pick<QueryLimits, 'maxPageSize' | 'defaultPageSize'> = DEFAULT_QUERY_LIMITS,
): number {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return limits.defaultPageSize;
  }
  return Math.min(Math.max(1, Math.floor(value)), limits.maxPageSize);
}
