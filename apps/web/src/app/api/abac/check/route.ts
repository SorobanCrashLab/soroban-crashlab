import { checkRequestSize } from '@/lib/request-size-limits';
import type { UserRole } from '@/lib/abac/attributes';
import { NextRequest, NextResponse } from 'next/server';
import { PolicyEvaluator } from '@/lib/abac/PolicyEngine';
import type { ContextAttributes, PrincipalAttributes, Resource as _Resource } from '@/lib/abac/attributes';
import { logAuthorizationEvent } from '@/lib/abac/audit/AuditLogger';
import { safeErrorMessage } from '@/lib/error-sanitizer';
import { logger } from '@/lib/logger';

export async function POST(request: NextRequest) {

  // Shared body-size guard (#1572): bound hostile payloads before parsing.
  const sizeError = checkRequestSize(request);
  if (sizeError) return sizeError;
  const startTime = Date.now();

  try {
    const body = await request.json();
    const { action, resource, context, principal } = body;

    // Validate required fields
    if (!action || !resource) {
      return NextResponse.json(
        { error: 'Missing required fields: action and resource' },
        { status: 400 }
      );
    }

    // Build the principal from request or use provided
    let evalPrincipal: PrincipalAttributes;
    if (principal) {
      evalPrincipal = principal;
    } else {
      // Extract from auth context (would be populated by auth middleware)
      evalPrincipal = {
        id: 'anonymous',
        identityType: 'anonymous',
        identityValue: 'anonymous',
        role: 'guest' as UserRole,
        teams: [],
        groups: [],
        riskScore: 100,
        mfaVerified: false,
        lastLogin: Date.now(),
      };
    }

    // Build context
    const evalContext: ContextAttributes = {
      time: Date.now(),
      ip: request.headers.get('x-forwarded-for') ?? request.headers.get('x-real-ip') ?? undefined,
      location: undefined,
      device: request.headers.get('user-agent') ?? undefined,
      mfaVerified: false,
      requestId: request.headers.get('x-request-id') ?? crypto.randomUUID(),
      isDryRun: body.dryRun ?? false,
      ...context,
    };

    // Evaluate policy
    const evaluator = PolicyEvaluator.getInstance();
    const decision = await evaluator.evaluate(evalPrincipal, action, resource, evalContext);

    const latencyMs = Date.now() - startTime;

    // Log the authorization decision
    await logAuthorizationEvent({
      principal: {
        id: evalPrincipal.id,
        identityType: evalPrincipal.identityType,
        subject: evalPrincipal.identityValue,
        authenticated: evalPrincipal.identityType !== 'anonymous',
      },
      action,
      resource: {
        type: resource.type,
        id: String((resource.attributes as Record<string, unknown>).id ?? 'unknown'),
      },
      decision: decision.permitted ? 'permit' : 'deny',
      reason: decision.reason,
      policyId: decision.policyId,
      latencyMs,
    });

    return NextResponse.json(decision, {
      status: decision.permitted ? 200 : 403,
    });
  } catch (error) {
    const latencyMs = Date.now() - startTime;
    logger.error('ABAC check failed', { error });

    await logAuthorizationEvent({
      principal: {
        id: 'error',
        identityType: 'anonymous',
        subject: 'error',
        authenticated: false,
      },
      action: 'error',
      resource: {
        type: 'unknown',
        id: 'unknown',
      },
      decision: 'deny',
      reason: safeErrorMessage(error, 'Unknown error'),
      latencyMs,
    });

    return NextResponse.json(
      { permitted: false, reason: 'Internal server error' },
      { status: 500 }
    );
  }
}