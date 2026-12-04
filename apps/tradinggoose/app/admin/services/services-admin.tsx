'use client'

import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  Check,
  ChevronDown,
  ChevronRight,
  KeyRound,
  Loader2,
  Pencil,
  Trash2,
  X,
} from 'lucide-react'
import { type Messages, useLocale, useMessages } from 'next-intl'
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Input,
  Switch,
} from '@/components/ui'
import type {
  AdminSystemService,
  AdminSystemServiceCredential,
  AdminSystemServicesSnapshot,
} from '@/lib/admin/system-services/types'
import { AdminInlineSecretField } from '@/app/admin/admin-inline-secret-field'
import { ADMIN_META_BADGE_CLASSNAME, ADMIN_STATUS_BADGE_CLASSNAME } from '@/app/admin/badge-styles'
import { AdminPageShell } from '@/app/admin/page-shell'
import { SearchInput } from '@/app/workspace/[workspaceId]/knowledge/components'
import {
  adminServicesKeys,
  type SaveAdminServiceInput,
  saveAdminService,
  useAdminServicesSnapshot,
} from '@/hooks/queries/admin-services'
import type { LocaleCode } from '@/i18n/utils'
import { formatTemplate } from '@/i18n/utils'
import { useModelRegistry } from '@/stores/model-registry'

const EMPTY_SNAPSHOT: AdminSystemServicesSnapshot = {
  services: [],
}

type ServiceSectionSummary = {
  preview: string
  missing: string | null
  status: 'ready' | 'review'
}

type AdminServicesCopy = Messages['admin']['services']

const SERVICE_SECTION_STATUS_BADGE_CLASSNAME = {
  ready: 'bg-emerald-500/15 text-emerald-500 border-emerald-500/20',
  review: 'bg-destructive/15 text-destructive border-destructive/20',
} as const

type EditingSetting = {
  serviceId: string
  key: string
  value: string
}

type SaveServiceAction = SaveAdminServiceInput & { controlId: string }

export function AdminServices() {
  const locale = useLocale() as LocaleCode
  const copy = useMessages().admin.services
  const servicesQuery = useAdminServicesSnapshot()
  const queryClient = useQueryClient()
  const writeLockRef = useRef(false)
  const saveServiceMutation = useMutation({
    mutationFn: ({ controlId: _controlId, ...input }: SaveServiceAction) => saveAdminService(input),
  })
  const [searchTerm, setSearchTerm] = useState('')
  const [draft, setDraft] = useState<AdminSystemServicesSnapshot | null>(null)
  const [expandedServices, setExpandedServices] = useState<Record<string, boolean>>({})
  const [editingSetting, setEditingSetting] = useState<EditingSetting | null>(null)

  useEffect(() => {
    if (!servicesQuery.data || editingSetting || saveServiceMutation.isPending) {
      return
    }

    setDraft(cloneSnapshot(servicesQuery.data))
  }, [editingSetting, saveServiceMutation.isPending, servicesQuery.data])

  const snapshot = draft ?? EMPTY_SNAPSHOT
  const pendingControlId = saveServiceMutation.isPending
    ? saveServiceMutation.variables?.controlId
    : undefined
  const normalizedSearchTerm = searchTerm.trim().toLowerCase()
  const filteredServiceViews = snapshot.services
    .map((service) => {
      if (!matchesServiceSearch(service, normalizedSearchTerm)) {
        return null
      }

      return {
        service,
        summary: getServiceSectionSummary(service, copy),
        isConfigured: isServiceConfigured(service),
      }
    })
    .filter((serviceView) => serviceView !== null)

  const configuredCount = snapshot.services.filter((service) => isServiceConfigured(service)).length
  const reviewCount = Math.max(snapshot.services.length - configuredCount, 0)
  const headerStats = [
    { label: copy.headerStats.services, value: String(snapshot.services.length) },
    { label: copy.headerStats.configured, value: String(configuredCount) },
    { label: copy.headerStats.review, value: String(reviewCount) },
  ]

  const headerLeft = (
    <div className='flex w-full flex-1 items-center gap-3'>
      <div className='hidden items-center gap-2 sm:flex'>
        <KeyRound className='h-[18px] w-[18px] text-muted-foreground' />
        <span className='font-medium text-sm'>{copy.title}</span>
      </div>
      <div className='flex w-full max-w-xl flex-1'>
        <SearchInput
          value={searchTerm}
          onChange={setSearchTerm}
          placeholder={copy.searchPlaceholder}
          clearLabel={copy.clearSearch}
          className='w-full'
        />
      </div>
    </div>
  )

  const headerCenter = (
    <div className='hidden items-center gap-3 rounded-md border bg-muted/20 px-3 py-1.5 xl:flex'>
      {headerStats.map((stat) => (
        <div key={stat.label} className='flex items-baseline gap-1 whitespace-nowrap'>
          <span className='text-[11px] text-muted-foreground'>{stat.label}</span>
          <span className='font-medium text-[11px] text-foreground'>{stat.value}</span>
        </div>
      ))}
    </div>
  )

  return (
    <AdminPageShell left={headerLeft} center={headerCenter}>
      <div className='mx-auto flex w-full max-w-6xl flex-col gap-4'>
        {servicesQuery.isError ? (
          <Alert variant='destructive'>
            <AlertDescription>{getErrorMessage(servicesQuery.error, copy.error)}</AlertDescription>
          </Alert>
        ) : null}

        {saveServiceMutation.isError ? (
          <Alert variant='destructive'>
            <AlertDescription>
              {getErrorMessage(saveServiceMutation.error, copy.error)}
            </AlertDescription>
          </Alert>
        ) : null}

        {!draft && servicesQuery.isPending ? (
          <div
            role='status'
            aria-live='polite'
            aria-atomic='true'
            className='flex min-h-[280px] items-center justify-center rounded-lg border bg-background'
          >
            <p className='text-muted-foreground text-sm'>{copy.loading}</p>
          </div>
        ) : null}

        {draft ? (
          <div>
            {filteredServiceViews.length === 0 ? (
              <div className='flex min-h-[240px] items-center justify-center rounded-lg border border-dashed bg-muted/20 px-6 py-10 text-center text-muted-foreground text-sm'>
                {copy.emptyState}
              </div>
            ) : (
              <div className='overflow-hidden rounded-lg border border-border bg-background'>
                {filteredServiceViews.map(({ service, summary, isConfigured }) => {
                  const isOpen =
                    normalizedSearchTerm.length > 0 ? true : Boolean(expandedServices[service.id])
                  const isSaving =
                    saveServiceMutation.isPending &&
                    saveServiceMutation.variables?.serviceId === service.id

                  return (
                    <section
                      key={service.id}
                      aria-busy={isSaving || undefined}
                      className='border-border/60 border-b last:border-b-0'
                    >
                      <Collapsible
                        open={isOpen}
                        onOpenChange={(open) =>
                          setExpandedServices((current) => ({
                            ...current,
                            [service.id]: open,
                          }))
                        }
                      >
                        <CollapsibleTrigger
                          render={
                            <Button
                              type='button'
                              variant='ghost'
                              className='flex h-auto w-full items-start justify-between gap-4 rounded-none px-4 py-4 text-left hover:bg-muted/30 sm:px-5'
                            />
                          }
                        >
                          <div className='min-w-0 flex-1 space-y-1'>
                            <div className='flex flex-wrap items-center gap-2'>
                              <h3 className='font-medium text-sm'>{service.displayName}</h3>
                              <Badge
                                variant='outline'
                                className={
                                  isSaving
                                    ? ADMIN_META_BADGE_CLASSNAME
                                    : `${ADMIN_STATUS_BADGE_CLASSNAME} ${SERVICE_SECTION_STATUS_BADGE_CLASSNAME[summary.status]}`
                                }
                              >
                                {isSaving ? (
                                  <>
                                    <Loader2
                                      aria-hidden='true'
                                      className='size-3.5 animate-spin motion-reduce:animate-none'
                                    />
                                    {formatTemplate(copy.status.saving, {
                                      name: service.displayName,
                                    })}
                                  </>
                                ) : summary.status === 'ready' ? (
                                  copy.status.ready
                                ) : (
                                  copy.status.review
                                )}
                              </Badge>
                            </div>
                            <p className='max-w-3xl text-muted-foreground text-xs leading-relaxed'>
                              {summary.preview}
                            </p>
                            {summary.missing ? (
                              <p className='max-w-3xl text-[11px] text-muted-foreground/80 leading-relaxed'>
                                {summary.missing}
                              </p>
                            ) : null}
                          </div>
                          <div className='flex items-center pt-0.5'>
                            {isOpen ? (
                              <ChevronDown className='h-4 w-4 text-muted-foreground' />
                            ) : (
                              <ChevronRight className='h-4 w-4 text-muted-foreground' />
                            )}
                          </div>
                        </CollapsibleTrigger>

                        <CollapsibleContent className='border-border/60 border-t bg-muted/10 px-4 py-4 sm:px-5'>
                          <div className='space-y-4'>
                            <div className='space-y-4 rounded-md border border-border/60 bg-background px-4 py-4'>
                              <div className='space-y-1'>
                                <p className='font-medium text-sm'>{copy.credentials.title}</p>
                                <p className='text-muted-foreground text-xs leading-relaxed'>
                                  {copy.credentials.description}
                                </p>
                              </div>

                              {service.credentials.length === 0 ? (
                                <p className='text-muted-foreground text-sm'>
                                  {copy.credentials.none}
                                </p>
                              ) : (
                                <div className='grid gap-3 md:grid-cols-2'>
                                  {service.credentials.map((credential) => {
                                    const isFilled = credential.hasValue

                                    return (
                                      <AdminInlineSecretField
                                        key={`${service.id}:${credential.key}`}
                                        id={`system-service-credential-${service.id}-${credential.key}`}
                                        label={credential.label}
                                        description={
                                          credential.required
                                            ? credential.description
                                            : `${credential.description} ${copy.badges.optional}.`
                                        }
                                        hasValue={isFilled}
                                        required={credential.required}
                                        statusClassName={ADMIN_STATUS_BADGE_CLASSNAME}
                                        disabled={saveServiceMutation.isPending}
                                        placeholder={
                                          credential.hasValue
                                            ? formatTemplate(copy.placeholders.replaceValue, {
                                                label: credential.label.toLowerCase(),
                                              })
                                            : formatTemplate(copy.placeholders.enterValue, {
                                                label: credential.label.toLowerCase(),
                                              })
                                        }
                                        onSave={(value) =>
                                          persistCredentialPatch(
                                            service.id,
                                            credential,
                                            {
                                              value,
                                              hasValue: true,
                                            },
                                            `credential:${service.id}:${credential.key}:save`
                                          )
                                        }
                                        onClear={() =>
                                          persistCredentialPatch(
                                            service.id,
                                            credential,
                                            {
                                              value: '',
                                              hasValue: false,
                                            },
                                            `credential:${service.id}:${credential.key}:clear`
                                          )
                                        }
                                      />
                                    )
                                  })}
                                </div>
                              )}
                            </div>

                            <div className='space-y-4 rounded-md border border-border/60 bg-background px-4 py-4'>
                              <div className='space-y-1'>
                                <p className='font-medium text-sm'>{copy.settings.title}</p>
                                <p className='text-muted-foreground text-xs leading-relaxed'>
                                  {copy.settings.description}
                                </p>
                              </div>

                              {service.settings.length === 0 ? (
                                <p className='text-muted-foreground text-sm'>
                                  {copy.settings.none}
                                </p>
                              ) : (
                                <div className='grid gap-3 md:grid-cols-2'>
                                  {service.settings.map((setting) => {
                                    const controlPrefix = `setting:${service.id}:${setting.key}`
                                    const isToggleSaving =
                                      pendingControlId === `${controlPrefix}:toggle`
                                    const isClearSaving =
                                      pendingControlId === `${controlPrefix}:clear`
                                    const isTextSaving =
                                      pendingControlId === `${controlPrefix}:save`
                                    const hasEffectiveValue =
                                      setting.hasValue || setting.defaultValue.trim().length > 0
                                    const badgeLabel = setting.hasValue
                                      ? copy.badges.stored
                                      : setting.defaultValue.trim().length > 0
                                        ? copy.badges.default
                                        : copy.badges.optional

                                    return (
                                      <div
                                        key={`${service.id}:${setting.key}`}
                                        className='rounded-md border border-border/60 bg-muted/20 p-3'
                                      >
                                        <div className='mb-3 flex flex-wrap items-center justify-between gap-2'>
                                          <div className='min-w-0 space-y-1'>
                                            <div className='font-medium text-sm'>
                                              {setting.label}
                                            </div>
                                            <div className='text-muted-foreground text-xs leading-relaxed'>
                                              {setting.description}
                                            </div>
                                          </div>
                                          <Badge
                                            variant={hasEffectiveValue ? 'outline' : 'secondary'}
                                            className={
                                              hasEffectiveValue
                                                ? ADMIN_META_BADGE_CLASSNAME
                                                : ADMIN_STATUS_BADGE_CLASSNAME
                                            }
                                          >
                                            {badgeLabel}
                                          </Badge>
                                        </div>

                                        {setting.type === 'boolean' ? (
                                          <div className='flex items-center justify-between gap-3 rounded-md border border-border/60 bg-background px-3 py-2'>
                                            <div className='text-muted-foreground text-xs'>
                                              {setting.hasValue
                                                ? formatTemplate(copy.settings.storedValue, {
                                                    value:
                                                      setting.value === 'true'
                                                        ? copy.settings.enabled
                                                        : copy.settings.disabled,
                                                  })
                                                : setting.defaultValue
                                                  ? formatTemplate(copy.settings.defaultValue, {
                                                      value:
                                                        setting.defaultValue === 'true'
                                                          ? copy.settings.enabled
                                                          : copy.settings.disabled,
                                                    })
                                                  : copy.settings.notConfigured}
                                            </div>
                                            <div className='flex items-center gap-2'>
                                              {isToggleSaving ? (
                                                <Loader2
                                                  aria-hidden='true'
                                                  className='size-4 animate-spin motion-reduce:animate-none'
                                                />
                                              ) : null}
                                              <Switch
                                                aria-label={setting.label}
                                                aria-busy={isToggleSaving || undefined}
                                                checked={resolveBooleanSettingValue(setting)}
                                                disabled={saveServiceMutation.isPending}
                                                onCheckedChange={(checked) =>
                                                  void persistSettingPatch(
                                                    service.id,
                                                    setting.key,
                                                    {
                                                      value: checked ? 'true' : 'false',
                                                      hasValue: true,
                                                    },
                                                    `${controlPrefix}:toggle`
                                                  )
                                                }
                                              />
                                              <Button
                                                type='button'
                                                variant='outline'
                                                size='icon'
                                                disabled={
                                                  saveServiceMutation.isPending || !setting.hasValue
                                                }
                                                aria-busy={isClearSaving || undefined}
                                                onClick={() =>
                                                  void persistSettingPatch(
                                                    service.id,
                                                    setting.key,
                                                    {
                                                      value: '',
                                                      hasValue: false,
                                                    },
                                                    `${controlPrefix}:clear`
                                                  )
                                                }
                                              >
                                                {isClearSaving ? (
                                                  <Loader2
                                                    aria-hidden='true'
                                                    className='size-4 animate-spin motion-reduce:animate-none'
                                                  />
                                                ) : (
                                                  <Trash2 className='h-4 w-4' />
                                                )}
                                                <span className='sr-only'>
                                                  {formatTemplate(copy.actions.clearField, {
                                                    label: setting.label,
                                                  })}
                                                </span>
                                              </Button>
                                            </div>
                                          </div>
                                        ) : (
                                          <TextSettingField
                                            isEditing={
                                              editingSetting?.serviceId === service.id &&
                                              editingSetting.key === setting.key
                                            }
                                            isSaving={saveServiceMutation.isPending}
                                            busyAction={
                                              isTextSaving
                                                ? 'save'
                                                : isClearSaving
                                                  ? 'clear'
                                                  : undefined
                                            }
                                            setting={setting}
                                            editingValue={
                                              editingSetting?.serviceId === service.id &&
                                              editingSetting.key === setting.key
                                                ? editingSetting.value
                                                : ''
                                            }
                                            onStartEditing={() =>
                                              startEditingSetting({
                                                serviceId: service.id,
                                                key: setting.key,
                                                value: setting.hasValue ? setting.value : '',
                                              })
                                            }
                                            onChange={(value) =>
                                              setEditingSetting((current) =>
                                                current &&
                                                current.serviceId === service.id &&
                                                current.key === setting.key
                                                  ? {
                                                      ...current,
                                                      value,
                                                    }
                                                  : current
                                              )
                                            }
                                            onSave={() =>
                                              void persistSettingEdit(service.id, setting.key)
                                            }
                                            onCancel={cancelEditingSetting}
                                            onClear={() =>
                                              void persistSettingPatch(
                                                service.id,
                                                setting.key,
                                                {
                                                  value: '',
                                                  hasValue: false,
                                                },
                                                `${controlPrefix}:clear`
                                              )
                                            }
                                            copy={copy}
                                          />
                                        )}
                                      </div>
                                    )
                                  })}
                                </div>
                              )}
                            </div>

                            <div className='flex items-center justify-between gap-3 border-border/60 border-t pt-2'>
                              <p className='text-muted-foreground text-xs'>
                                {isConfigured ? copy.footer.ready : copy.footer.review}
                              </p>
                            </div>
                          </div>
                        </CollapsibleContent>
                      </Collapsible>
                    </section>
                  )
                })}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </AdminPageShell>
  )

  function startEditingSetting(nextSetting: EditingSetting) {
    setEditingSetting(nextSetting)
  }

  function cancelEditingSetting() {
    setEditingSetting(null)
  }

  async function persistServiceSnapshot(
    serviceId: string,
    nextSnapshot: AdminSystemServicesSnapshot,
    controlId: string
  ): Promise<boolean> {
    if (writeLockRef.current) {
      return false
    }

    const service = nextSnapshot.services.find((candidate) => candidate.id === serviceId)
    if (!service) {
      return false
    }

    const baseline =
      queryClient.getQueryData<AdminSystemServicesSnapshot>(adminServicesKeys.snapshot()) ??
      servicesQuery.data
    writeLockRef.current = true

    try {
      const serverSnapshot = await saveServiceMutation.mutateAsync({
        serviceId,
        controlId,
        credentials: service.credentials.map((credential) => ({
          key: credential.key,
          value: credential.value,
          hasValue: credential.hasValue,
        })),
        settings: service.settings.map((setting) => ({
          key: setting.key,
          value: setting.value,
          hasValue: setting.hasValue,
        })),
      })

      queryClient.setQueryData(adminServicesKeys.snapshot(), serverSnapshot)
      setDraft(cloneSnapshot(serverSnapshot))
      return true
    } catch {
      setDraft(baseline ? cloneSnapshot(baseline) : null)
      return false
    } finally {
      writeLockRef.current = false
    }
  }

  async function persistCredentialPatch(
    serviceId: string,
    credential: AdminSystemServiceCredential,
    patch: { value: string; hasValue: boolean },
    controlId: string
  ) {
    const nextSnapshot = updateCredentialDraft(draft, serviceId, credential.key, patch)
    if (!nextSnapshot) {
      return false
    }

    const saved = await persistServiceSnapshot(serviceId, nextSnapshot, controlId)
    if (saved && credential.hasValue !== patch.hasValue) {
      await useModelRegistry.getState().load(serviceId)
    }
    return saved
  }

  function persistSettingPatch(
    serviceId: string,
    key: string,
    patch: { value: string; hasValue: boolean },
    controlId: string
  ): Promise<boolean> {
    const nextSnapshot = updateSettingDraft(draft, serviceId, key, patch)
    if (!nextSnapshot) {
      return Promise.resolve(false)
    }

    return persistServiceSnapshot(serviceId, nextSnapshot, controlId)
  }

  async function persistSettingEdit(serviceId: string, key: string) {
    if (!editingSetting || editingSetting.serviceId !== serviceId || editingSetting.key !== key) {
      return
    }

    const nextValue = editingSetting.value.trim()
    if (!nextValue) {
      return
    }

    const saved = await persistSettingPatch(
      serviceId,
      key,
      {
        value: editingSetting.value,
        hasValue: true,
      },
      `setting:${serviceId}:${key}:save`
    )
    if (saved) {
      cancelEditingSetting()
    }
  }
}

type TextSettingFieldProps = {
  copy: AdminServicesCopy
  isEditing: boolean
  isSaving: boolean
  busyAction?: 'save' | 'clear'
  setting: AdminSystemService['settings'][number]
  editingValue: string
  onStartEditing: () => void
  onChange: (value: string) => void
  onSave: () => void
  onCancel: () => void
  onClear: () => void
}

function TextSettingField({
  copy,
  isEditing,
  isSaving,
  busyAction,
  setting,
  editingValue,
  onStartEditing,
  onChange,
  onSave,
  onCancel,
  onClear,
}: TextSettingFieldProps) {
  if (isEditing) {
    return (
      <div className='flex items-center gap-2'>
        <Button
          type='button'
          variant='ghost'
          size='icon'
          className='h-8 w-8 text-muted-foreground'
          disabled={isSaving || !editingValue.trim()}
          aria-busy={busyAction === 'save' || undefined}
          onClick={onSave}
        >
          {busyAction === 'save' ? (
            <Loader2
              aria-hidden='true'
              className='size-4 animate-spin motion-reduce:animate-none'
            />
          ) : (
            <Check className='h-4 w-4' />
          )}
          <span className='sr-only'>
            {formatTemplate(copy.actions.saveField, { label: setting.label })}
          </span>
        </Button>
        <div className='flex min-w-0 flex-1 items-center gap-2 rounded-md bg-background px-2 py-2'>
          <Input
            type={setting.type === 'number' ? 'number' : setting.type}
            aria-label={setting.label}
            className='h-4 border-0 bg-transparent px-1 shadow-none focus-visible:ring-0 focus-visible:ring-offset-0'
            value={editingValue}
            placeholder={
              setting.hasValue
                ? formatTemplate(copy.placeholders.replaceValue, {
                    label: setting.label.toLowerCase(),
                  })
                : setting.defaultValue
                  ? formatTemplate(copy.settings.defaultValue, { value: setting.defaultValue })
                  : formatTemplate(copy.placeholders.enterValue, {
                      label: setting.label.toLowerCase(),
                    })
            }
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                onSave()
              }

              if (event.key === 'Escape') {
                event.preventDefault()
                onCancel()
              }
            }}
            autoComplete='off'
          />
        </div>
        <Button
          type='button'
          variant='ghost'
          size='icon'
          className='h-8 w-8 text-muted-foreground'
          disabled={isSaving}
          onClick={onCancel}
        >
          <X className='h-4 w-4' />
          <span className='sr-only'>
            {formatTemplate(copy.actions.cancelEditingField, { label: setting.label })}
          </span>
        </Button>
      </div>
    )
  }

  return (
    <div className='flex items-center gap-2'>
      <div className='min-w-0 flex-1 rounded-md bg-background px-3 py-2'>
        <code className='block truncate font-mono text-xs'>
          {getSettingDisplayValue(setting, copy.settings.notSet)}
        </code>
      </div>
      <Button
        type='button'
        variant='ghost'
        size='icon'
        className='h-8 w-8 text-muted-foreground'
        disabled={isSaving}
        onClick={onStartEditing}
      >
        <Pencil className='h-4 w-4' />
        <span className='sr-only'>
          {formatTemplate(copy.actions.editField, { label: setting.label })}
        </span>
      </Button>
      <Button
        type='button'
        variant='outline'
        size='icon'
        disabled={isSaving || !setting.hasValue}
        aria-busy={busyAction === 'clear' || undefined}
        onClick={onClear}
      >
        {busyAction === 'clear' ? (
          <Loader2 aria-hidden='true' className='size-4 animate-spin motion-reduce:animate-none' />
        ) : (
          <Trash2 className='h-4 w-4' />
        )}
        <span className='sr-only'>
          {formatTemplate(copy.actions.clearField, { label: setting.label })}
        </span>
      </Button>
    </div>
  )
}

function cloneSnapshot(snapshot: AdminSystemServicesSnapshot): AdminSystemServicesSnapshot {
  return {
    services: snapshot.services.map((service) => ({
      ...service,
      credentials: service.credentials.map((credential) => ({ ...credential })),
      settings: service.settings.map((setting) => ({ ...setting })),
    })),
  }
}

function updateCredentialDraft(
  snapshot: AdminSystemServicesSnapshot | null,
  serviceId: string,
  key: string,
  patch: { value: string; hasValue: boolean }
) {
  if (!snapshot) {
    return snapshot
  }

  return {
    services: snapshot.services.map((service) =>
      service.id !== serviceId
        ? service
        : {
            ...service,
            credentials: service.credentials.map((credential) =>
              credential.key !== key ? credential : { ...credential, ...patch }
            ),
          }
    ),
  }
}

function updateSettingDraft(
  snapshot: AdminSystemServicesSnapshot | null,
  serviceId: string,
  key: string,
  patch: { value: string; hasValue: boolean }
) {
  if (!snapshot) {
    return snapshot
  }

  return {
    services: snapshot.services.map((service) =>
      service.id !== serviceId
        ? service
        : {
            ...service,
            settings: service.settings.map((setting) =>
              setting.key !== key ? setting : { ...setting, ...patch }
            ),
          }
    ),
  }
}

function isServiceConfigured(service: AdminSystemService) {
  const credentialsReady = service.credentials.every(
    (credential) => !credential.required || credential.hasValue
  )
  const settingsReady = service.settings.every(
    (setting) => !setting.required || setting.hasValue || setting.defaultValue.trim().length > 0
  )

  return credentialsReady && settingsReady
}

function getServiceSectionSummary(
  service: AdminSystemService,
  copy: AdminServicesCopy
): ServiceSectionSummary {
  const requiredCredentials = service.credentials.filter((credential) => credential.required)
  const requiredSettings = service.settings.filter((setting) => setting.required)
  const configuredCredentialCount = requiredCredentials.filter(
    (credential) => credential.hasValue
  ).length
  const configuredSettingCount = requiredSettings.filter(
    (setting) => setting.hasValue || setting.defaultValue.trim().length > 0
  ).length
  const missingLabels = [
    ...requiredCredentials
      .filter((credential) => !credential.hasValue)
      .map((credential) => credential.label),
    ...requiredSettings
      .filter((setting) => !setting.hasValue && setting.defaultValue.trim().length === 0)
      .map((setting) => setting.label),
  ]

  return {
    preview: joinSummaryParts([
      service.description,
      requiredCredentials.length > 0
        ? formatTemplate(copy.summary.requiredCredentialsSet, {
            configured: configuredCredentialCount,
            total: requiredCredentials.length,
          })
        : copy.summary.noRequiredCredentials,
      requiredSettings.length > 0
        ? formatTemplate(copy.summary.requiredSettingsResolved, {
            configured: configuredSettingCount,
            total: requiredSettings.length,
          })
        : copy.summary.noRequiredSettings,
    ]),
    missing:
      missingLabels.length > 0
        ? formatTemplate(copy.summary.missing, { labels: missingLabels.join(', ') })
        : null,
    status: missingLabels.length === 0 ? 'ready' : 'review',
  }
}

function joinSummaryParts(parts: Array<string | null>) {
  return parts.filter((part): part is string => Boolean(part)).join(' • ')
}

function getSettingDisplayValue(
  setting: AdminSystemService['settings'][number],
  notSetLabel: string
) {
  if (setting.hasValue && setting.value.trim()) {
    return setting.value
  }

  if (setting.defaultValue.trim()) {
    return setting.defaultValue
  }

  return notSetLabel
}

function resolveBooleanSettingValue(setting: AdminSystemService['settings'][number]) {
  return (setting.hasValue ? setting.value : setting.defaultValue) === 'true'
}

function matchesServiceSearch(service: AdminSystemService, searchTerm: string) {
  if (!searchTerm) {
    return true
  }

  return [
    service.id,
    service.displayName,
    service.description,
    ...service.credentials.flatMap((credential) => [
      credential.key,
      credential.label,
      credential.description,
    ]),
    ...service.settings.flatMap((setting) => [
      setting.key,
      setting.label,
      setting.description,
      setting.defaultValue,
      setting.type,
    ]),
  ]
    .join(' ')
    .toLowerCase()
    .includes(searchTerm)
}

function getErrorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback
}
