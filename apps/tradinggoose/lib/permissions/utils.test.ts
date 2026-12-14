import { workspace } from '@tradinggoose/db/schema'
import { drizzle } from 'drizzle-orm/node-postgres'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  assertActiveWorkspaceAccess,
  buildWorkspaceAccessScope,
  checkWorkspaceAccess,
  getManageableWorkspaces,
  getUserEntityPermissions,
  getUsersWithPermissions,
  getWorkspaceById,
  getWorkspacePermission,
  hasWorkspaceAdminAccess,
} from './utils'

const { select, results } = vi.hoisted(() => ({ select: vi.fn(), results: [] as unknown[][] }))
vi.mock('@tradinggoose/db', () => ({ db: { select } }))
beforeEach(() => {
  results.length = 0
  select.mockReset().mockImplementation(() => {
    const rows = results.shift() ?? []
    const chain: any = {
      then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
    }
    for (const key of ['from', 'where', 'limit', 'innerJoin', 'leftJoin', 'orderBy'])
      chain[key] = () => chain
    return chain
  })
})
const personal = {
  id: 'ws',
  ownerId: 'A',
  billingOwnerType: 'user' as const,
  billingOwnerOrganizationId: null,
}
const team = {
  ...personal,
  billingOwnerType: 'organization' as const,
  billingOwnerOrganizationId: 'team',
}

describe('workspace authority', () => {
  it('derives personal owner admin without a grant', async () => {
    expect(await getWorkspacePermission(personal, 'A')).toBe('admin')
    expect(select).not.toHaveBeenCalled()
  })
  it.each(['owner', 'admin'])('derives team %s admin without a direct grant', async (role) => {
    results.push([{ role }])
    expect(await getWorkspacePermission(team, 'B')).toBe('admin')
    expect(select).toHaveBeenCalledOnce()
  })
  it('retains an independent grant after team departure', async () => {
    results.push([], [{ permissionType: 'admin' }])
    expect(await getWorkspacePermission(team, 'A')).toBe('admin')
    expect(select).toHaveBeenCalledTimes(2)
  })
  it('uses a current ordinary member grant without retaining owner authority', async () => {
    results.push([{ role: 'member' }], [{ permissionType: 'read' }])
    expect(await getWorkspacePermission(team, 'A')).toBe('read')
  })
  it('resolves the highest explicit personal collaborator grant', async () => {
    results.push([
      { permissionType: 'write' },
      { permissionType: 'admin' },
      { permissionType: 'read' },
    ])
    expect(await getWorkspacePermission(personal, 'B')).toBe('admin')
  })
  it('restores personal authority and denies former derived team authority on release', async () => {
    expect(await getWorkspacePermission(personal, 'A')).toBe('admin')
    results.push([])
    expect(await getWorkspacePermission(personal, 'B')).toBeNull()
  })
  it('single-record and entity readers share membership authority', async () => {
    results.push([team], [], [], [team], [{ role: 'admin' }])
    expect(await checkWorkspaceAccess('ws', 'A')).toMatchObject({
      exists: true,
      hasAccess: false,
      canWrite: false,
    })
    expect(await getUserEntityPermissions('B', 'workspace', 'ws')).toBe('admin')
  })
  it('discovery uses the membership-aware SQL scope without a multiplying member join', async () => {
    const scope = buildWorkspaceAccessScope('B', workspace.id)
    const query = new PgDialect().sqlToQuery(scope.accessFilter)
    expect(query.sql).toContain('select "member"."role" from "member"')
    expect(query.sql).toContain("'organization'")
    expect(query.sql).toContain("'user'")
    expect(query.sql).toContain('is not null')
  })
})

it.each([
  [null, null, null],
  ['member', null, null],
  ['member', 'read', 'read'],
  [null, 'write', 'write'],
  [null, 'admin', 'admin'],
  ['admin', 'read', 'admin'],
  ['owner', null, 'admin'],
] as const)(
  'resolves retained owner with role %s and grant %s to %s',
  async (role, grant, expected) => {
    const queue = () => {
      results.push([team], role ? [{ role }] : [])
      if (role !== 'admin' && role !== 'owner')
        results.push(grant ? [{ permissionType: grant }] : [])
    }
    queue()
    expect(await getUserEntityPermissions('A', 'workspace', team.id)).toBe(expected)
    queue()
    expect(await hasWorkspaceAdminAccess('A', team.id)).toBe(expected === 'admin')
    queue()
    expect(await checkWorkspaceAccess(team.id, 'A')).toEqual({
      workspace: team,
      exists: true,
      hasAccess: !!expected,
      canWrite: expected === 'write' || expected === 'admin',
    })
  }
)

it('does not read grants for missing workspaces', async () => {
  expect(await getUserEntityPermissions('A', 'workspace', 'missing')).toBeNull()
  expect(select).toHaveBeenCalledOnce()
  expect(await checkWorkspaceAccess('missing', 'A')).toEqual({
    workspace: null,
    exists: false,
    hasAccess: false,
    canWrite: false,
  })
  await expect(assertActiveWorkspaceAccess('missing', 'A')).rejects.toThrow(
    'Active workspace access denied'
  )
  results.push([personal])
  expect(await getWorkspaceById(personal.id)).toBe(personal)
})

it.each(['workflow', 'organization', 'custom_entity'])(
  'keeps highest grant for %s',
  async (entity) => {
    results.push([{ permissionType: 'read' }, { permissionType: 'write' }])
    expect(await getUserEntityPermissions('A', entity, 'item')).toBe('write')
  }
)

it.each(["a' OR 1=1", '', 'x'.repeat(10000), '🏢'])(
  'binds user identifiers as parameters (case %#)',
  async (userId) => {
    const { sql, params } = new PgDialect().sqlToQuery(
      buildWorkspaceAccessScope(userId, workspace.id).permissionType
    )
    expect(params).toContain(userId)
    if (userId) expect(sql).not.toContain(userId)
  }
)

it('uses the same admin rule to discover manageable workspaces', async () => {
  const db = drizzle.mock()
  select.mockImplementation((fields) => db.select(fields))
  const { sql, params } = getManageableWorkspaces('A').toSQL()
  expect(sql).toContain(`"workspace"."billing_owner_type" = 'user'`)
  expect(sql).toContain("in ('owner', 'admin')")
  expect(sql).toContain('else "permissions"."permission_type" end =')
  expect(params).toContain('admin')
})

it('lists authority source from deduplicated workspace candidates without a global ON TRUE join', async () => {
  const store = drizzle.mock()
  let compiled: { sql: string; params: unknown[] } | undefined
  const rows = [
    {
      userId: 'owner',
      email: 'owner@example.test',
      name: 'Owner',
      permissionType: 'admin',
      permissionSource: 'organization',
    },
    {
      userId: 'member',
      email: 'member@example.test',
      name: 'Member',
      permissionType: 'write',
      permissionSource: 'workspace',
    },
  ]
  select.mockImplementation((fields: any) => {
    const builder = store.select(fields)
    if (fields?.permissionType) {
      const from = builder.from.bind(builder)
      builder.from = ((table: any) => {
        const query = from(table)
        query.execute = async () => {
          compiled = query.toSQL()
          return rows as any
        }
        return query
      }) as typeof builder.from
    }
    return builder
  })
  expect(await getUsersWithPermissions('ws')).toEqual(rows)
  expect(compiled!.sql).not.toMatch(/on true/i)
  expect(compiled!.sql.match(/ union /g)).toHaveLength(2)
  expect(compiled!.sql).not.toContain('union all')
  expect(compiled!.sql).toContain('"workspace_member_candidates"')
  expect(compiled!.sql).toContain('"user"."id" = "workspace_member_candidates"."owner_id"')
  expect(compiled!.sql).toContain('"permissions"."entity_id" =')
  expect(compiled!.sql).toContain('"member"."role" in')
  expect(compiled!.sql).toContain(
    '"workspace"."billing_owner_organization_id" = "member"."organization_id"'
  )
  expect(compiled!.sql).toContain('else "permissions"."permission_type" end is not null')
  expect(compiled!.sql).toContain("then 'organization' else 'workspace' end")
  expect(compiled!.sql).toContain(
    'when "workspace"."billing_owner_type" = \'user\' and "workspace"."owner_id" = "user"."id" then \'admin\''
  )
  expect(compiled!.params).toEqual(
    expect.arrayContaining(['ws', 'user', 'workspace', 'organization', 'owner', 'admin'])
  )
})
