import { db } from '@tradinggoose/db'
import { workspace } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { NextResponse } from 'next/server'
import {
  type OrganizationTransaction,
  withOrganizationAdmission,
} from '@/lib/organization/admission'
import type { WorkspaceRecord } from '@/lib/permissions/utils'
import { runYjsDrainFencedTransaction } from '@/lib/yjs/server/snapshot-bridge'

// Membership changes can skip the drain for retained writers. Take team admission first.
export function withWorkspaceAccessMutation<T>(
  initial: WorkspaceRecord,
  mode: 'grant' | 'drain',
  mutate: (tx: OrganizationTransaction, current: WorkspaceRecord) => Promise<T>,
  beforeDrain?: (tx?: OrganizationTransaction) => Promise<NextResponse | undefined>
) {
  const organizationId = initial.billingOwnerOrganizationId
  const write = async (tx: OrganizationTransaction) => {
    const [current] = await tx
      .select()
      .from(workspace)
      .where(eq(workspace.id, initial.id))
      // Grant provisioning also inserts dashboard layouts referencing this workspace.
      .for('no key update')
    if (!current)
      return NextResponse.json({ error: 'Workspace not found or access denied' }, { status: 404 })
    if (
      current.billingOwnerType !== initial.billingOwnerType ||
      current.billingOwnerOrganizationId !== organizationId ||
      current.billingOwnerUserId !== initial.billingOwnerUserId ||
      current.ownerId !== initial.ownerId
    )
      return NextResponse.json({ error: 'Workspace ownership changed' }, { status: 409 })
    return mutate(tx, current)
  }
  const run = async (tx?: OrganizationTransaction) => {
    if (mode === 'drain') {
      const rejection = await beforeDrain?.(tx)
      if (rejection) return rejection
      return runYjsDrainFencedTransaction({ workspaceIds: [initial.id] }, write, tx)
    }
    return tx ? write(tx) : db.transaction(write)
  }
  return organizationId ? withOrganizationAdmission({ organizationId }, run) : run()
}
