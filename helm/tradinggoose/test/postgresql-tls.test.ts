import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { expect, test } from 'bun:test'

const chart = resolve(import.meta.dir, '..')
const trust = 'postgresql-client-ca'

function render(example: string, ...overrides: string[]) {
  const output = execFileSync(
    'helm',
    [
      'template',
      'studio',
      chart,
      '-f',
      resolve(chart, `examples/values-${example}.yaml`),
      '-f',
      resolve(chart, 'test/values-lint.yaml'),
      ...overrides.flatMap((value) => ['--set-string', value]),
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  )
  return Bun.YAML.parse(output)
}

test.each([
  ['production', 'verify-full', trust],
  ['aws', 'verify-full', trust],
  ['azure', 'verify-full', trust],
  ['gcp', 'verify-full', trust],
  ['development', 'disable', '', 'databaseCAConfigMap=unused'],
  ['external-db', 'verify-full', ''],
  ['external-db', 'require', '', 'externalDatabase.sslMode=require'],
  ['external-db', 'verify-full', 'managed-db-ca', 'databaseCAConfigMap=managed-db-ca'],
  ['external-db', 'disable', '', 'externalDatabase.sslMode=disable', 'databaseCAConfigMap=unused'],
])(
  '%s with %s and "%s" gives every database client the requested trust',
  (example, mode, bundle, ...overrides) => {
    const manifests = render(example, ...overrides)
    const cert = manifests.find((item) => item.kind === 'Certificate')
    if (bundle === trust) {
      expect(cert.spec.issuerRef.name).toBe('postgresql-ca-issuer')
      expect(cert.spec.isCA).toBe(false)
    } else {
      expect(cert).toBeUndefined()
    }
    const clients = []
    const urls = new Set<string>()
    for (const resource of manifests.filter((item) => item.kind === 'Deployment')) {
      const pod = resource.spec.template.spec
      for (const container of [...(pod.initContainers ?? []), ...pod.containers]) {
        if (!['migrations', 'app', 'realtime'].includes(container.name)) continue
        clients.push(container.name)
        const url = new URL(container.env.find((v) => v.name === 'DATABASE_URL').value)
        urls.add(url.href)
        expect(url.searchParams.get('sslmode')).toBe(mode)
        const external = example === 'external-db'
        expect(url.password).toBe(external ? '$(EXTERNAL_DB_PASSWORD)' : '$(POSTGRES_PASSWORD)')
        expect(container.envFrom).toContainEqual({
          secretRef: {
            name: `studio-tradinggoose-${external ? 'external-db' : 'postgresql'}-secret`,
          },
        })
        if (cert) expect(cert.spec.dnsNames).toContain(url.hostname)
        const volume = pod.volumes?.find((v) => v.configMap?.name === bundle)
        const file = url.searchParams.get('sslrootcert')
        if (bundle) {
          expect(volume).toBeDefined()
          expect(volume.configMap.items).toEqual([{ key: 'ca.crt', path: 'ca.crt' }])
          expect(volume.configMap.optional).not.toBe(true)
          const mount = container.volumeMounts.find((v) => v.name === volume.name)
          expect(mount.readOnly).toBe(true)
          expect(mount.subPath).toBeUndefined()
          expect(file).toBe(`${mount.mountPath}/ca.crt`)
          if (container.name === 'migrations') expect(container.volumeMounts).toHaveLength(1)
          if (example === 'gcp' && container.name !== 'migrations') {
            expect(container.volumeMounts.some((v) => v.name === 'google-cloud-key')).toBe(true)
            expect(
              pod.volumes.some((v) => v.secret?.secretName === 'google-service-account-key')
            ).toBe(true)
          }
          if (cert)
            expect(pod.volumes.some((v) => v.secret?.secretName === cert.spec.secretName)).toBe(
              false
            )
        } else {
          expect(file).toBeNull()
          expect(pod.volumes?.some((v) => v.name === 'postgresql-client-ca') ?? false).toBe(false)
        }
      }
    }
    expect(clients.sort()).toEqual(['app', 'migrations', 'realtime'])
    expect(urls.size).toBe(1)
  }
)

test('internal TLS requires its issuer and client trust bundle, and rotates the leaf private key when requested', () => {
  expect(() => render('production', 'databaseCAConfigMap=')).toThrow(/databaseCAConfigMap/)
  expect(() => render('production', 'postgresql.tls.issuerRef.name=')).toThrow(/issuerRef.name/)
  const cert = render('production', 'postgresql.tls.rotationPolicy=Always').find(
    (item) => item.kind === 'Certificate'
  )
  expect(cert.spec.privateKey.rotationPolicy).toBe('Always')
  expect(cert.spec.rotationPolicy).toBeUndefined()
})
