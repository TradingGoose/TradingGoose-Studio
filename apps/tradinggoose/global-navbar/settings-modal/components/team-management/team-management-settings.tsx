'use client'

import { TeamManagement } from './team-management'

interface TeamManagementSettingsProps {
  isActive: boolean
}

export function TeamManagementSettings({ isActive }: TeamManagementSettingsProps) {
  return isActive ? <TeamManagement /> : null
}
