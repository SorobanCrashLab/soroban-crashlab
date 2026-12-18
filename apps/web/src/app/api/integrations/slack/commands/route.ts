/**
 * POST /api/integrations/slack/commands (#2202)
 *
 * Request URL for the `/crashlab` slash command. Slack signs the raw
 * form-encoded body with `X-Slack-Signature` / `X-Slack-Request-Timestamp`;
 * the HMAC is verified before the body is parsed. Responses are ephemeral so
 * command output never spams the channel.
 */

import { NextResponse } from 'next/server';
import {
  createInMemoryCommandDataSource,
  runSlashCommand,
  type SlashCommandDataSource,
} from '@/integrations/slack-pagerduty/commandHandler';
import { parseSlashCommandForm } from '@/integrations/slack-pagerduty/slashCommands';
import { buildErrorResponse } from '@/integrations/slack-pagerduty/slackBlocks';
import { verifySlackRequest } from '@/lib/integrations/slack-signature';

// Same process-lifetime pattern as the Slack triage store. Wire a real run
// store here when one is available in the deployment.
let dataSource: SlashCommandDataSource | null = null;

function getDataSource(): SlashCommandDataSource {
  if (!dataSource) dataSource = createInMemoryCommandDataSource();
  return dataSource;
}

export async function POST(request: Request): Promise<Response> {
  const secret = process.env.SLACK_SIGNING_SECRET?.trim();
  if (!secret) {
    return NextResponse.json(
      buildErrorResponse('Slack signing secret is not configured.'),
      { status: 503 },
    );
  }

  // Must read the raw body before parsing: that exact byte string is signed.
  const rawBody = await request.text();
  const verification = verifySlackRequest({
    secret,
    signature: request.headers.get('x-slack-signature'),
    timestamp: request.headers.get('x-slack-request-timestamp'),
    body: rawBody,
    nowSeconds: Math.floor(Date.now() / 1000),
  });

  if (!verification.ok) {
    return NextResponse.json(
      buildErrorResponse('Invalid Slack signature.'),
      {
        status: verification.reason === 'not-configured' ? 503 : 401,
        headers: verification.reason
          ? { 'X-Slack-Reject-Reason': verification.reason }
          : undefined,
      },
    );
  }

  const parsedEnvelope = parseSlashCommandForm(new URLSearchParams(rawBody));
  if (!parsedEnvelope.ok) {
    return NextResponse.json(buildErrorResponse(parsedEnvelope.error), { status: 400 });
  }

  const response = await runSlashCommand(parsedEnvelope.envelope, getDataSource());
  return NextResponse.json(response);
}
