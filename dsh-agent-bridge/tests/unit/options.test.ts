import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { Context } from '@deepseek-ai/cordis'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller'
import { buildSelections, resolveDraftState } from '../../src/aap/selections.js'
import { carriedEffort, configOptions, findModel, modelValue, switchValue } from '../../src/acp/options.js'
import { DshHost } from '../../src/host/dsh-host.js'
import { silentLog } from '../../src/host/log.js'
import { launcherScript } from '../../src/launcher.js'
import { endpointProof, parseRecord, validProof } from '../../src/endpoint.js'
import { homeSocket, pipeEndpoint, RPC_SERVICE } from '../../src/paths.js'

const catalog = {
  default: { provider: 'deepseek', model: 'v4' },
  routableProviders: ['deepseek', 'gateway'],
  failures: [],
  groups: [
    { id: 'deepseek', name: 'DeepSeek', models: [
      { id: 'v4', name: 'V4', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }], defaultEffort: 'low' } },
      { id: 'v4-lite', name: 'V4 Lite', reasoning: { efforts: [{ id: 'high', name: '高' }] } },
    ] },
    { id: 'gateway', name: '网关', models: [{ id: 'org/model', name: 'Org Model' }] },
    { id: 'offline', name: '离线', models: [{ id: 'm', name: 'M' }] },
  ],
} as unknown as ModelCatalog

/** Every value a select option offers, groups flattened. */
function values(option: SessionConfigOption | undefined): string[] {
  if (option?.type !== 'select') return []
  return option.options.flatMap(item => 'group' in item ? item.options.map(entry => entry.value) : [item.value])
}

test('model options group routable providers and use the official dsh-acp model values', () => {
  const options = configOptions({ catalog, model: { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' } })
  const model = options.find(option => option.id === 'model')
  assert.equal(model?.type === 'select' && model.currentValue, '["deepseek","v4"]', 'JSON.stringify([provider, model]), as the official dsh-acp sends')
  assert.deepEqual(model?.type === 'select' && model.options.map(group => 'group' in group ? group.group : ''), ['deepseek', 'gateway'], 'unroutable providers are hidden')
  const effort = options.find(option => option.id === 'reasoning_effort')
  assert.equal(effort?.category, 'thought_level')
  assert.equal(effort?.type === 'select' && effort.currentValue, 'high')
  const lite = configOptions({ catalog, model: { provider: 'deepseek', model: 'v4-lite' } }).find(option => option.id === 'reasoning_effort')
  assert.deepEqual(lite?.type === 'select' && lite.options.map(item => 'value' in item ? item.value : ''), ['default', 'high'], 'no declared default adds one')
  assert.equal(lite?.type === 'select' && lite.currentValue, 'default')
  const gateway = configOptions({ catalog, model: { provider: 'gateway', model: 'org/model' } })
  assert.equal(gateway.some(option => option.id === 'reasoning_effort'), false, 'models without efforts have no effort option')
  assert.ok(values(gateway.find(option => option.id === 'model')).includes('["gateway","org/model"]'), 'a slash in a model ID stays unambiguous')
  const unknown = configOptions({ catalog, model: { provider: 'other', model: 'x' } }).find(option => option.id === 'model')
  assert.ok(values(unknown).includes('["other","x"]'), 'the current model stays selectable')
})

test('permission, preset, plan and team options', () => {
  const options = configOptions({
    permission: { choices: [{ id: 'workspace-write', name: '工作区可写' }], current: 'workspace-write' },
    preset: { choices: [{ id: 'standard', name: '标准' }, { id: 'minimal', name: '极简' }], current: 'minimal' },
    plan: { active: true, booleanOptions: false },
    team: { active: false, booleanOptions: false },
  })
  assert.deepEqual(options.map(option => [option.id, option.category ?? null]),
    [['permission', 'mode'], ['agent_preset', null], ['plan_mode', null], ['agent_team', null]])
  const plan = options.find(option => option.id === 'plan_mode')
  assert.equal(plan?.type === 'select' && plan.currentValue, 'on', 'clients without boolean options get a select')
  const team = options.find(option => option.id === 'agent_team')
  assert.equal(team?.type === 'select' && team.currentValue, 'off')
  assert.match(team?.description ?? '', /缓存/u, 'the switch warns about cache reuse, as DSH Desktop asks before disabling it')
  const boolean = configOptions({ plan: { active: false, booleanOptions: true } })[0]
  assert.deepEqual(boolean && { type: boolean.type, value: boolean.currentValue }, { type: 'boolean', value: false })
  assert.equal(switchValue('on'), true)
  assert.equal(switchValue(false), false)
  assert.equal(switchValue('maybe'), undefined)
})

test('model values and effort carry-over', () => {
  assert.equal(modelValue({ provider: 'gateway', model: 'org/model' }), '["gateway","org/model"]')
  assert.deepEqual(findModel(catalog, '["gateway","org/model"]')?.entry.id, 'org/model')
  assert.deepEqual(findModel(catalog, 'gateway/org/model')?.entry.id, 'org/model', 'the earlier provider/model form is still accepted')
  assert.equal(findModel(catalog, 'deepseek/missing'), undefined)
  assert.equal(findModel(catalog, '/v4'), undefined)
  for (const value of ['["deepseek"]', '["deepseek","v4","x"]', '[1,2]', '["","v4"]', '[not json']) assert.equal(findModel(catalog, value), undefined, value)
  const v4 = findModel(catalog, 'deepseek/v4')!.entry
  assert.equal(carriedEffort(v4, 'high'), 'high')
  assert.equal(carriedEffort(v4, 'max'), 'low', 'an unsupported effort falls back to the default')
})

test('launchers quote paths and set Electron node mode only when needed', () => {
  const posix = launcherScript({ runtime: "/Applications/DSH it's.app/Contents/MacOS/DSH", electron: true, script: '/p/lib/stdio.js' }, 'darwin')
  assert.match(posix, /^#!\/bin\/sh\n/u)
  assert.match(posix, /ELECTRON_RUN_AS_NODE=1 exec '\/Applications\/DSH it'\\''s\.app\/Contents\/MacOS\/DSH' '\/p\/lib\/stdio\.js' "\$@"/u)
  assert.doesNotMatch(launcherScript({ runtime: '/usr/bin/node', electron: false, script: '/s.js' }, 'linux'), /ELECTRON/u)
  const windows = launcherScript({ runtime: 'C:\\Program Files\\DSH\\DSH.exe', electron: true, script: 'C:\\Users\\a%b\\stdio.js' }, 'win32')
  assert.match(windows, /\r\nset ELECTRON_RUN_AS_NODE=1\r\n/u)
  assert.match(windows, /"C:\\Program Files\\DSH\\DSH\.exe" "C:\\Users\\a%%b\\stdio\.js" %\*/u)
})

test('endpoint records are validated and endpoints fit platform limits', () => {
  const record = { version: 1, protocol: 'meshcall', service: RPC_SERVICE, instanceId: 'abc', pid: 42, startedAt: '2026-11-17T00:00:00.000Z',
    endpoint: { unixPath: '/h/s.sock' }, token: 't'.repeat(43), bridgeVersion: '1.0.0' }
  assert.equal(parseRecord(JSON.stringify(record))?.instanceId, 'abc')
  assert.equal(parseRecord(JSON.stringify({ ...record, token: 'short' })), undefined)
  assert.equal(parseRecord(JSON.stringify({ ...record, service: 'other' })), undefined)
  assert.equal(parseRecord(JSON.stringify({ ...record, pid: -1 })), undefined)
  assert.equal(parseRecord('not json'), undefined)
  const launcher = { runtime: '/Applications/D.app/Contents/MacOS/D', electron: true, script: '/p/lib/stdio.js' }
  assert.deepEqual(parseRecord(JSON.stringify({ ...record, launcher }))?.launcher, launcher, 'a record says what its launcher runs')
  const malformed = parseRecord(JSON.stringify({ ...record, launcher: { runtime: '/x', electron: 'yes', script: '/p/lib/stdio.js' } }))
  assert.equal(malformed?.instanceId, 'abc', 'a malformed optional field does not cost the record')
  assert.equal(malformed !== undefined && 'launcher' in malformed, false)
  const id = '0123456789abcdef-0123-4567-89ab-cdef01234567'
  assert.equal(homeSocket('/home/me/.agents-anywhere/dsh-acp', id), '/home/me/.agents-anywhere/dsh-acp/sockets/0123456789abcdef.sock')
  assert.equal(homeSocket(`/home/${'x'.repeat(120)}`, id), undefined, 'a path past sockaddr_un moves to a fresh temporary directory')
  assert.deepEqual(pipeEndpoint(id), { pipe: '\\\\.\\pipe\\agents-anywhere-dsh-acp-0123456789abcdef' })
})

test('an endpoint proves it holds the token without seeing it sent', () => {
  const proof = endpointProof('token-a'.repeat(8), 'nonce-123456789012')
  assert.equal(validProof('token-a'.repeat(8), 'nonce-123456789012', proof), true)
  assert.equal(validProof('token-b'.repeat(8), 'nonce-123456789012', proof), false, 'another token')
  assert.equal(validProof('token-a'.repeat(8), 'nonce-other-12345678', proof), false, 'a replayed answer')
  assert.equal(validProof('token-a'.repeat(8), 'nonce-123456789012', 42), false)
})

test('DeepSeek routes hide off reasoning effort unless it is the default or already active', () => {
  const dsCatalog = {
    default: { provider: 'deepseek-account', model: 'deepseek-reasoner' },
    routableProviders: ['deepseek-account', 'deepseek-official', 'third-party'],
    failures: [],
    groups: [
      {
        id: 'deepseek-account',
        name: 'DeepSeek Account',
        models: [
          {
            id: 'deepseek-reasoner',
            name: 'DeepSeek Reasoner',
            reasoning: {
              defaultEffort: 'high',
              efforts: [
                { id: 'off', name: 'Off' },
                { id: 'low', name: 'Low' },
                { id: 'high', name: 'High' },
                { id: 'max', name: 'Max' },
              ],
            },
          },
          {
            id: 'deepseek-chat-only',
            name: 'DeepSeek Chat Only',
            reasoning: {
              defaultEffort: 'off',
              efforts: [{ id: 'off', name: 'Off' }],
            },
          },
        ],
      },
      {
        id: 'deepseek-official',
        name: 'DeepSeek Official',
        models: [
          {
            id: 'deepseek-v4',
            name: 'DeepSeek V4',
            reasoning: {
              defaultEffort: 'high',
              efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }],
            },
          },
        ],
      },
      {
        id: 'third-party',
        name: 'Third Party',
        models: [
          {
            id: 'custom',
            name: 'Custom',
            reasoning: {
              defaultEffort: 'high',
              efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }],
            },
          },
        ],
      },
    ],
  } as unknown as ModelCatalog

  // ACP & AAP hide `off` for deepseek-account and deepseek-official when defaultEffort !== 'off'
  const acpAccount = configOptions({ catalog: dsCatalog, model: { provider: 'deepseek-account', model: 'deepseek-reasoner' } })
  assert.deepEqual(values(acpAccount.find(o => o.id === 'reasoning_effort')), ['low', 'high', 'max'])

  const aapOfficial = buildSelections({ catalog: dsCatalog, model: { provider: 'deepseek-official', model: 'deepseek-v4' } })
  assert.deepEqual(aapOfficial.find(s => s.id === 'reasoning_effort')?.options?.map(o => o.value), ['high'])

  // Keeps `off` when it is the model's defaultEffort (thinking-disabled route)
  const aapOffDefault = buildSelections({ catalog: dsCatalog, model: { provider: 'deepseek-account', model: 'deepseek-chat-only' } })
  assert.deepEqual(aapOffDefault.find(s => s.id === 'reasoning_effort')?.options?.map(o => o.value), ['off'])

  // Preserves `off` with its label if the session already has `off` active
  const aapAlreadyOff = buildSelections({ catalog: dsCatalog, model: { provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'off' } })
  const alreadyOffOptions = aapAlreadyOff.find(s => s.id === 'reasoning_effort')?.options ?? []
  assert.deepEqual(alreadyOffOptions.map(o => o.value), ['low', 'high', 'max', 'off'])
  assert.equal(alreadyOffOptions.find(o => o.value === 'off')?.label, 'Off')

  // Other providers still offer `off`
  const aapThirdParty = buildSelections({ catalog: dsCatalog, model: { provider: 'third-party', model: 'custom' } })
  assert.deepEqual(aapThirdParty.find(s => s.id === 'reasoning_effort')?.options?.map(o => o.value), ['off', 'high'])

  // Switching from `off` into a DeepSeek route falls back to defaultEffort instead of carrying `off`
  const reasoner = findModel(dsCatalog, '["deepseek-account","deepseek-reasoner"]')!
  assert.equal(carriedEffort(reasoner.entry, 'off', reasoner.provider), 'high')
  const drafted = resolveDraftState(
    { catalog: dsCatalog, model: { provider: 'third-party', model: 'custom', reasoningEffort: 'off' } },
    { model: '["deepseek-account","deepseek-reasoner"]' },
  )
  assert.equal(drafted.model?.reasoningEffort, 'high')
})

test('DshHost.catalog does not cache undefined before modelController mounts', async () => {
  let mounted: { catalog(): Promise<ModelCatalog> } | undefined
  let calls = 0
  const fakeCtx = {
    on: () => () => undefined,
    sessionController: {},
    get: (name: string) => name === 'modelController' ? mounted : undefined,
  } as unknown as Context

  const host = new DshHost(fakeCtx, silentLog)
  assert.equal(await host.catalog(), undefined, 'missing modelController returns undefined without pinning cache')

  mounted = {
    async catalog() {
      calls += 1
      return catalog
    },
  }
  assert.equal(await host.catalog(), catalog, 'subsequent call picks up newly mounted modelController immediately')
  assert.equal(await host.catalog(), catalog, 'valid catalog stays cached within TTL')
  assert.equal(calls, 1)
})
