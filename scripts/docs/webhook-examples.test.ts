import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'

type Language = 'javascript' | 'python'
type Delivery = { rawBody: string; headers: Record<string, string> }
type MockStore = { receipts: string[][]; effects: number }
const secret = 'test-webhook-secret'
const event = {
  id: 'evt_original',
  type: 'workflow.execution.completed',
  data: { workflowId: 'workflow-1', executionId: 'execution-1' },
}
const deliveryHeaders = {
  'idempotency-key': 'delivery-1',
  'tradinggoose-delivery-id': 'delivery-1',
}

function example(locale: string, language: Language) {
  const doc = readFileSync(
    join(import.meta.dir, `../../apps/docs/content/docs/${locale}/execution/api.mdx`),
    'utf8'
  )
  const snippets = [...doc.matchAll(/^ {4}```(javascript|python)\n([\s\S]*?)^ {4}```/gm)]
  const snippet = snippets.find(
    (match) => match[1] === language && match[2].includes('Invalid signature')
  )?.[2]
  if (!snippet) throw new Error(`Missing ${locale} ${language} webhook example`)
  return snippet.replace(/^ {4}/gm, '').trim()
}

function delivery(
  body: unknown = event,
  headers: Record<string, string> = deliveryHeaders
): Delivery {
  const rawBody = typeof body === 'string' ? body : JSON.stringify(body)
  const signature = createHmac('sha256', secret).update(`123.${rawBody}`).digest('hex')
  return {
    rawBody,
    headers: { 'tradinggoose-signature': `t=123,v1=${signature}`, ...headers },
  }
}

async function run(
  language: Language,
  deliveries: Delivery[],
  store: MockStore = { receipts: [], effects: 0 }
) {
  const snippet = example('en', language)
  const code =
    language === 'javascript'
      ? `
      import { readFileSync } from 'node:fs';
      import { registerHooks } from 'node:module';
      const { deliveries, store } = JSON.parse(readFileSync(0, 'utf8'));
      let handler, database;
      class DatabaseSync {
        isTransaction = false;
        initialized = false;
        constructor() { database = this; }
        exec(sql) {
          sql = sql.replace(/\\s+/g, ' ').trim();
          if (sql.startsWith('CREATE TABLE')) {
            if (!sql.includes('delivery_id TEXT PRIMARY KEY') ||
                !sql.includes('UNIQUE (event_type, workflow_id, execution_id)')) throw Error('Missing receipt constraints');
            this.initialized = true;
          } else if (sql === 'BEGIN IMMEDIATE') {
            this.pending = structuredClone(store);
            this.isTransaction = true;
          } else if (sql === 'COMMIT') {
            if (!this.isTransaction) throw Error('Missing transaction');
            Object.assign(store, this.pending);
            this.isTransaction = false;
          } else if (sql === 'ROLLBACK') {
            this.isTransaction = false;
          } else if (sql === 'INSERT INTO effects DEFAULT VALUES') {
            if (!this.isTransaction) throw Error('Effect outside transaction');
            this.pending.effects++;
          } else throw Error('Unexpected SQL: ' + sql);
        }
        prepare(sql) {
          if (!this.initialized) throw Error('Missing receipt table');
          sql = sql.replace(/\\s+/g, ' ').trim();
          if (!sql.includes('INSERT INTO webhook_receipts (delivery_id, event_type, workflow_id, execution_id)') ||
              !sql.includes('ON CONFLICT DO NOTHING')) throw Error('Unexpected receipt claim');
          return { run: (...values) => {
            if (!this.isTransaction || values.length !== 4) throw Error('Invalid receipt transaction');
            if (this.pending.receipts.some(row => row[0] === values[0] || row.slice(1).every((value, index) => value === values[index + 1]))) return { changes: 0 };
            this.pending.receipts.push(values);
            return { changes: 1 };
          } };
        }
      }
      const express = Object.assign(() => ({ post: (_path, _parser, callback) => { handler = callback; } }), { raw: () => null });
      globalThis.webhookFixture = { DatabaseSync, express };
      const mocks = {
        'node:sqlite': 'export const DatabaseSync = globalThis.webhookFixture.DatabaseSync;',
        express: 'export default globalThis.webhookFixture.express;'
      };
      registerHooks({ resolve(specifier, context, nextResolve) {
        return Object.hasOwn(mocks, specifier)
          ? { url: 'data:text/javascript,' + encodeURIComponent(mocks[specifier]), shortCircuit: true }
          : nextResolve(specifier, context);
      } });
      await import('data:text/javascript,' + encodeURIComponent(${JSON.stringify(
        snippet.replace(
          '// Apply your database side effects here using db, inside this transaction.',
          `db.exec('INSERT INTO effects DEFAULT VALUES');
        if (req.headers['test-fail']) throw new Error('Injected effect failure');`
        )
      )}));
      const statuses = deliveries.map(({ rawBody, headers }) => {
        const res = { code: 200, status(code) { this.code = code; return this; }, send() {}, sendStatus(code) { this.code = code; } };
        handler({ headers, body: Buffer.from(rawBody) }, res);
        if (database.isTransaction) throw Error('Unsettled transaction');
        return res.code;
      });
      console.log(JSON.stringify({ statuses, receipts: store.receipts.length, effects: store.effects, store }));
    `
      : `
import copy, json, sys, types
from unittest.mock import patch
payload = json.load(sys.stdin)
store = payload['store']
class Connection:
    active = False
    initialized = False
    def execute(self, sql, values=()):
        sql = ' '.join(sql.split())
        if sql.startswith('CREATE TABLE'):
            assert 'delivery_id TEXT PRIMARY KEY' in sql
            assert 'UNIQUE (event_type, workflow_id, execution_id)' in sql
            Connection.initialized = True
        elif sql == 'BEGIN IMMEDIATE':
            assert Connection.initialized, 'Missing receipt table'
            self.pending = copy.deepcopy(store)
            self.active = True
        elif sql.startswith('INSERT INTO webhook_receipts'):
            assert self.active and len(values) == 4
            assert '(delivery_id, event_type, workflow_id, execution_id)' in sql
            assert 'ON CONFLICT DO NOTHING' in sql
            duplicate = any(row[0] == values[0] or row[1:] == list(values[1:]) for row in self.pending['receipts'])
            if not duplicate: self.pending['receipts'].append(list(values))
            return types.SimpleNamespace(rowcount=0 if duplicate else 1)
        elif sql == 'INSERT INTO effects DEFAULT VALUES':
            assert self.active
            self.pending['effects'] += 1
        else:
            raise AssertionError('Unexpected SQL: ' + sql)
    def __enter__(self):
        return self
    def __exit__(self, error_type, error, traceback):
        if self.active and not error_type:
            store.clear()
            store.update(self.pending)
        self.active = False
    def close(self):
        assert not self.active, 'Unsettled transaction'
sqlite = types.ModuleType('sqlite3')
sqlite.connect = lambda *args, **kwargs: Connection()
flask = types.ModuleType('flask')
flask.request = types.SimpleNamespace()
class Flask:
    def __init__(self, name):
        self.logger = types.SimpleNamespace(exception=lambda message: None)
    def route(self, *args, **kwargs):
        return lambda handler: handler
flask.Flask = Flask
class Headers(dict):
    def get(self, key, default=None):
        return super().get(key.lower(), default)
with patch.dict(sys.modules, {'sqlite3': sqlite, 'flask': flask}):
    exec(${JSON.stringify(
      snippet.replace(
        '# Apply your database side effects here using db, inside this transaction.',
        `db.execute('INSERT INTO effects DEFAULT VALUES')
            if request.headers.get('test-fail'): raise RuntimeError('Injected effect failure')`
      )
    )}, globals())
statuses = []
for item in payload['deliveries']:
    flask.request.headers = Headers(item['headers'])
    flask.request.get_data = lambda as_text: item['rawBody']
    flask.request.get_json = lambda: json.loads(item['rawBody'])
    statuses.append(webhook()[1])
print(json.dumps(dict(statuses=statuses, receipts=len(store['receipts']), effects=store['effects'], store=store)))
`
  const process = Bun.spawn(
    language === 'javascript'
      ? ['node', '--input-type=module', '-e', code]
      : ['python3', '-c', code],
    {
      env: { ...Bun.env, WEBHOOK_SECRET: secret },
      stdin: new Blob([JSON.stringify({ deliveries, store })]),
      stdout: 'pipe',
      stderr: 'pipe',
    }
  )
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ])
  if (exitCode !== 0) throw new Error(`${language} example failed: ${stderr}`)
  const { store: saved, ...result } = JSON.parse(stdout)
  Object.assign(store, saved)
  return result as { statuses: number[]; receipts: number; effects: number }
}

describe.each(['javascript', 'python'] as const)('%s webhook documentation example', (language) => {
  it.each(['es', 'zh'])('keeps the %s handler identical to English', (locale) => {
    expect(example(locale, language)).toBe(example('en', language))
  })

  it('rejects invalid authentication, delivery headers, and signed event identities', async () => {
    const requests = [
      delivery(event, { ...deliveryHeaders, 'tradinggoose-signature': 'invalid' }),
      delivery(event, {}),
      delivery(event, { ...deliveryHeaders, 'idempotency-key': 'different' }),
      delivery(event, { 'idempotency-key': ' ' }),
      delivery(null),
      delivery({ ...event, type: 'different' }),
      delivery({ ...event, data: { executionId: 'execution-1' } }),
      delivery({ ...event, data: { workflowId: 'workflow-1', executionId: 123 } }),
    ]
    expect(await run(language, requests)).toEqual({
      statuses: [401, 400, 400, 400, 400, 400, 400, 400],
      receipts: 0,
      effects: 0,
    })
  })

  it('deduplicates retries, regenerated payload IDs, and substituted unsigned delivery headers', async () => {
    const requests = [
      delivery(),
      delivery(),
      delivery({ ...event, id: 'evt_regenerated' }),
      delivery(event, {
        'idempotency-key': 'substituted',
        'tradinggoose-delivery-id': 'substituted',
      }),
    ]
    expect(await run(language, requests)).toEqual({
      statuses: [200, 200, 200, 200],
      receipts: 1,
      effects: 1,
    })
  })

  it('accepts either delivery header and still processes distinct executions', async () => {
    const nextEvent = { ...event, data: { ...event.data, executionId: 'execution-2' } }
    expect(
      await run(language, [
        delivery(event, { 'idempotency-key': 'delivery-1' }),
        delivery(event, { 'tradinggoose-delivery-id': 'delivery-1' }),
        delivery(nextEvent, { 'tradinggoose-delivery-id': 'delivery-2' }),
      ])
    ).toEqual({ statuses: [200, 200, 200], receipts: 2, effects: 2 })
  })

  it('rolls back failed effects and reuses supplied mock receipts in fresh receivers', async () => {
    const store: MockStore = { receipts: [], effects: 0 }
    expect(
      await run(language, [delivery(event, { ...deliveryHeaders, 'test-fail': '1' })], store)
    ).toEqual({ statuses: [500], receipts: 0, effects: 0 })
    expect(await run(language, [delivery()], store)).toEqual({
      statuses: [200],
      receipts: 1,
      effects: 1,
    })
    expect(await run(language, [delivery()], store)).toEqual({
      statuses: [200],
      receipts: 1,
      effects: 1,
    })
  })
})
