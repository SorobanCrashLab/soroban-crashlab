/**
 * Demo-only rotation helpers. The dashboard runs in mock mode; these keep the
 * workflow type-safe without pretending a real secret backend exists.
 */
type RotationInput = {
  tenantId: string;
  integrationId: string;
  name: string;
  overlapMs: number;
};

const activeVersions = new Map<string, number>();

function key(input: RotationInput): string {
  return `${input.tenantId}:${input.integrationId}:${input.name}`;
}

async function getActiveVersion(input: RotationInput): Promise<{ version: number }> {
  return { version: activeVersions.get(key(input)) ?? 1 };
}

async function generateAndStoreNextVersion(input: RotationInput): Promise<{ version: number }> {
  const version = (activeVersions.get(key(input)) ?? 1) + 1;
  return { version };
}

async function activateVersion(input: RotationInput & { version: number }): Promise<void> {
  activeVersions.set(key(input), input.version);
}

async function writeSecretAudit(input: RotationInput & Record<string, unknown>): Promise<void> {
  void input;
}

async function scheduleVersionRevocation(input: RotationInput & { version: number; revokeAt?: number }): Promise<void> {
  void input;
}

export async function rotateSecret(input: {
  tenantId: string;
  integrationId: string;
  name: string;
  overlapMs: number;
}) {
  const previous = await getActiveVersion(input);
  const next = await generateAndStoreNextVersion(input);

  await activateVersion({ ...input, version: next.version });

  await writeSecretAudit({
    ...input,
    action: 'rotate',
    previousVersion: previous.version,
    newVersion: next.version,
  });

  await scheduleVersionRevocation({
    ...input,
    version: previous.version,
    revokeAt: Date.now() + input.overlapMs,
  });

  return { activeVersion: next.version };
}
