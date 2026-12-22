import { describe, expect, it } from 'vitest'
import { getOrganizationAccessState } from './access'

describe('getOrganizationAccessState', () => {
  it.each([
    [false, false, false],
    [false, true, true],
    [true, false, true],
    [true, true, true],
  ])(
    'gates creation and entry with billing %s and existing membership %s',
    (billingEnabled, hasOrganization, canOpenTeamSettings) => {
      expect(
        getOrganizationAccessState({ billingEnabled, hasOrganization, isOrganizationAdmin: false })
      ).toMatchObject({ canCreateOrganization: billingEnabled, canOpenTeamSettings })
    }
  )

  it('gates SSO by organization admin role, and only uses tier access when billing is enabled', () => {
    expect(
      getOrganizationAccessState({
        billingEnabled: true,
        hasOrganization: true,
        isOrganizationAdmin: true,
        organizationTier: {
          ownerType: 'organization',
          canConfigureSso: true,
        },
      }).canConfigureSso
    ).toBe(true)

    expect(
      getOrganizationAccessState({
        billingEnabled: true,
        hasOrganization: true,
        isOrganizationAdmin: true,
        organizationTier: {
          ownerType: 'organization',
          canConfigureSso: false,
        },
      }).canConfigureSso
    ).toBe(false)

    expect(
      getOrganizationAccessState({
        billingEnabled: false,
        hasOrganization: true,
        isOrganizationAdmin: true,
      }).canConfigureSso
    ).toBe(true)

    expect(
      getOrganizationAccessState({
        billingEnabled: false,
        hasOrganization: true,
        isOrganizationAdmin: false,
      }).canConfigureSso
    ).toBe(false)
  })
})
