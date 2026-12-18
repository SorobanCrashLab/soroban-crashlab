/**
 * Process membership directory (#1894).
 *
 * `CRASHLAB_TENANCY_MEMBERSHIPS` holds a JSON array of memberships. Unset
 * means single-tenant mode: every *authenticated* principal is a member of the
 * default org (where the backfill puts existing data) with its RBAC role.
 * Anonymous principals are never members of anything.
 */

import { z } from 'zod';
import type { UserRole } from '../storage/role-store';
import { DEFAULT_ORG_ID, ORG_ID_PATTERN, PROJECT_ID_PATTERN } from './storage-keys';
import { createInMemoryMembershipDirectory, type Membership, type MembershipDirectory } from './tenant-scope';

const MembershipsSchema = z.array(
  z
    .object({
      principal: z.string().min(1),
      orgId: z.string().regex(ORG_ID_PATTERN),
      projects: z.union([z.literal('*'), z.array(z.string().regex(PROJECT_ID_PATTERN))]),
      role: z.enum(['analyst', 'maintainer']),
    })
    .strict(),
);

export function loadMembershipDirectory(
  principal: { subject: string; authenticated: boolean },
  role: UserRole,
  raw = process.env.CRASHLAB_TENANCY_MEMBERSHIPS,
): MembershipDirectory {
  if (raw?.trim()) return createInMemoryMembershipDirectory(MembershipsSchema.parse(JSON.parse(raw)) as Membership[]);
  if (!principal.authenticated) return createInMemoryMembershipDirectory([]);
  return createInMemoryMembershipDirectory([{ principal: principal.subject, orgId: DEFAULT_ORG_ID, projects: '*', role }]);
}

export interface MutableMembershipDirectory extends MembershipDirectory {
  provisionMembership(membership: Membership): { created: boolean; membership: Membership };
  revokeMembership(membership: Pick<Membership, 'principal' | 'orgId' | 'projects' | 'role'>): boolean;
  listMemberships(): readonly Membership[];
}

export function createMutableMembershipDirectory(initial: readonly Membership[] = []): MutableMembershipDirectory {
  const entries: Membership[] = initial.map((m) => ({
    ...m,
    projects: m.projects === '*' ? '*' : [...m.projects],
  }));

  const matchesProjects = (a: Membership['projects'], b: Membership['projects']): boolean => {
    if (a === '*' || b === '*') return a === b;
    if (a.length !== b.length) return false;
    return a.every((p, idx) => p === b[idx]);
  };

  return {
    membershipsFor: (principal) => entries.filter((m) => m.principal === principal),
    listMemberships: () => entries.map((m) => ({ ...m, projects: m.projects === '*' ? '*' : [...m.projects] })),
    provisionMembership: (membership) => {
      const existing = entries.find(
        (m) =>
          m.principal === membership.principal &&
          m.orgId === membership.orgId &&
          m.role === membership.role &&
          matchesProjects(m.projects, membership.projects),
      );
      if (existing) {
        return { created: false, membership: existing };
      }
      const copy: Membership = {
        ...membership,
        projects: membership.projects === '*' ? '*' : [...membership.projects],
      };
      entries.push(copy);
      return { created: true, membership: copy };
    },
    revokeMembership: (membership) => {
      const idx = entries.findIndex(
        (m) =>
          m.principal === membership.principal &&
          m.orgId === membership.orgId &&
          m.role === membership.role &&
          matchesProjects(m.projects, membership.projects),
      );
      if (idx === -1) return false;
      entries.splice(idx, 1);
      return true;
    },
  };
}
