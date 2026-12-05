/**
 * Exercise the installed Telegram IM connector UI and IM bundle locale patches in Beta and Next.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const REPO = resolve(import.meta.dirname, '..')
const plain = value => JSON.parse(JSON.stringify(value))

function loadTypeScript() {
  try {
    return createRequire(resolve(REPO, 'dsh-plugin-desktop-beta/package.json'))('typescript')
  } catch (error) {
    if (error?.code === 'MODULE_NOT_FOUND' && String(error.message).includes("'typescript'")) return undefined
    throw error
  }
}

const ts = loadTypeScript()
const skip = ts === undefined && 'typescript is not installed; run `corepack yarn install`'

function only(file, predicate, description) {
  const matches = []
  const visit = node => {
    if (predicate(node)) matches.push(node)
    ts.forEachChild(node, visit)
  }
  visit(file)
  assert.equal(matches.length, 1, `Expected one ${description}`)
  return matches[0].getText(file)
}

function functionDeclaration(file, name) {
  return only(file, node => ts.isFunctionDeclaration(node) && node.name?.text === name, `${name} function`)
}

function constDeclaration(file, name) {
  return only(
    file,
    node => ts.isVariableStatement(node)
      && node.declarationList.declarations.length === 1
      && ts.isIdentifier(node.declarationList.declarations[0].name)
      && node.declarationList.declarations[0].name.text === name,
    `const ${name}`,
  )
}

/** Tiny synchronous React hook driver so we can render and interact with extracted client dialog functions. */
function makeHookRuntime() {
  const states = []
  const refs = []
  let stateIdx = 0
  let refIdx = 0
  let idSeq = 0
  const react = {
    useId: () => `id-${String(++idSeq)}`,
    useState: initial => {
      const i = stateIdx++
      if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial
      const setter = next => { states[i] = typeof next === 'function' ? next(states[i]) : next }
      return [states[i], setter]
    },
    useRef: initial => {
      const i = refIdx++
      if (!(i in refs)) refs[i] = { current: initial }
      return refs[i]
    },
    useCallback: fn => fn,
    useEffect: () => {},
  }
  const makeNode = (type, props) => ({ type, props })
  const react_jsx_runtime = { jsx: makeNode, jsxs: makeNode, Fragment: 'Fragment' }
  const render = fn => {
    stateIdx = 0
    refIdx = 0
    idSeq = 0
    return fn()
  }
  return { react, react_jsx_runtime, render }
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit)
    return
  }
  visit(node)
  if (node.props && typeof node.props === 'object') {
    for (const key of ['children', 'footer', 'icon']) {
      if (key in node.props) walk(node.props[key], visit)
    }
    if (Array.isArray(node.props.cards)) {
      for (const card of node.props.cards) walk(card.icon, visit)
    }
  }
}

function findAll(root, predicate) {
  const out = []
  walk(root, node => { if (predicate(node)) out.push(node) })
  return out
}

for (const workspace of ['dsh-plugin-desktop-beta', 'dsh-desktop-next']) {
  test(`${workspace}: dsh-im-bundle locales advertise Telegram`, () => {
    const req = createRequire(resolve(REPO, workspace, 'package.json'))
    const bundleDir = dirname(req.resolve('@deepseek-ai/dsh-im-bundle/package.json'))
    for (const lang of ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']) {
      const meta = JSON.parse(readFileSync(join(bundleDir, 'locale', `${lang}.json`), 'utf8')).meta
      assert.match(meta.description, /Telegram/u, `${lang} IM bundle description must mention Telegram`)
    }
  })

  test(`${workspace}: patched IM connector client supports native Telegram dialogs and copy`, { skip }, async () => {
    const req = createRequire(resolve(REPO, workspace, 'package.json'))
    const manifestPath = req.resolve('@deepseek-ai/dsh-client-ui-im-connector/package.json')
    const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const clientEntry = join(dirname(manifestPath), pkg.exports['./client'].default)
    const source = readFileSync(clientEntry, 'utf8')
    const file = ts.createSourceFile(clientEntry, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)

    const localeNames = ['en', 'zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt']
    const requiredKeys = [
      'platformTelegram', 'issueTelegramMtproto', 'telegramBotToken', 'telegramBotTokenPlaceholder',
      'telegramApiId', 'telegramApiIdPlaceholder', 'telegramApiHash', 'telegramApiHashOptional',
      'telegramAllowedUsers', 'telegramAllowedUsersPlaceholder', 'telegramCredentialsHint',
      'telegramInvalidToken', 'telegramInvalidApiId', 'telegramTokenMismatch',
    ]

    const runtime = makeHookRuntime()
    const primitives = {
      IconPaperPlaneOutlineRegular: function IconPaperPlaneOutlineRegular() { return null },
      SegmentedControl: function SegmentedControl() { return null },
      Checkbox: function Checkbox() { return null },
      Tag: function Tag() { return null },
    }
    const stub = name => Object.assign(function StubComponent() { return null }, { displayName: name })
    const DialogFrame = stub('DialogFrame')
    const SecondaryButton = stub('SecondaryButton')
    const PrimaryButton = stub('PrimaryButton')
    const TextField = stub('TextField')
    const ChoiceCards = stub('ChoiceCards')
    const DispatchFields = stub('DispatchFields')
    const Failure = stub('Failure')
    const Readiness = stub('Readiness')
    const ScanBody = stub('ScanBody')
    const LarkMark = stub('LarkMark')
    const QqMark = stub('QqMark')

    const extracted = [
      ...localeNames.map(lang => constDeclaration(file, lang)),
      functionDeclaration(file, 'platformName'),
      functionDeclaration(file, 'botPlatformName'),
      functionDeclaration(file, 'issueText'),
      functionDeclaration(file, 'TelegramMark'),
      functionDeclaration(file, 'parseTelegramToken'),
      functionDeclaration(file, 'parseTelegramApiId'),
      functionDeclaration(file, 'parseTelegramUsers'),
      functionDeclaration(file, 'PlatformMark'),
      functionDeclaration(file, 'botOptions'),
      functionDeclaration(file, 'AddBotDialog'),
      functionDeclaration(file, 'accessOf'),
      functionDeclaration(file, 'accessCards'),
      functionDeclaration(file, 'EditBotDialog'),
      functionDeclaration(file, 'SecretDialog'),
    ].join('\n')

    const api = runInNewContext(`(() => {
      const react = __react;
      const react_jsx_runtime = __jsx;
      const _deepseek_ai_dsh_client_ui_primitives_client = __primitives;
      const Dialog_module_css_default = { field: 'field', label: 'label', section: 'section', sectionTitle: 'sectionTitle', hint: 'hint', botCard: 'botCard', botTitle: 'botTitle', platformTag: 'platformTag', botMeta: 'botMeta' };
      const DialogFrame = __DialogFrame;
      const SecondaryButton = __SecondaryButton;
      const PrimaryButton = __PrimaryButton;
      const TextField = __TextField;
      const ChoiceCards = __ChoiceCards;
      const DispatchFields = __DispatchFields;
      const Failure = __Failure;
      const Readiness = __Readiness;
      const ScanBody = __ScanBody;
      const LarkMark = __LarkMark;
      const QqMark = __QqMark;
      const dispatchDraft = value => value ?? {};
      const dispatchOf = value => value && value.cwd ? value : undefined;
      const dispatchProblem = () => undefined;
      const accessKind = bot => bot.access.users.length > 0 ? 'limited' : 'anyone';
      const provisionReason = () => undefined;
      const useReadinessCheck = () => [{ kind: 'ready' }, () => {}];
      ${extracted}
      return {
        locales: { ${localeNames.join(', ')} },
        platformName, botPlatformName, issueText, TelegramMark,
        parseTelegramToken, parseTelegramApiId, parseTelegramUsers,
        PlatformMark, AddBotDialog, EditBotDialog, SecretDialog,
      };
    })()`, {
      __react: runtime.react,
      __jsx: runtime.react_jsx_runtime,
      __primitives: primitives,
      __DialogFrame: DialogFrame,
      __SecondaryButton: SecondaryButton,
      __PrimaryButton: PrimaryButton,
      __TextField: TextField,
      __ChoiceCards: ChoiceCards,
      __DispatchFields: DispatchFields,
      __Failure: Failure,
      __Readiness: Readiness,
      __ScanBody: ScanBody,
      __LarkMark: LarkMark,
      __QqMark: QqMark,
    })

    // 1. All 8 locale dictionaries define every Telegram key.
    for (const lang of localeNames) {
      for (const key of requiredKeys) {
        assert.equal(typeof api.locales[lang][key], 'string', `${lang}.${key} must be a string`)
        assert.ok(api.locales[lang][key].length > 0, `${lang}.${key} must be non-empty`)
      }
    }

    const t = (key, params) => {
      let text = api.locales.zh[key] ?? key
      if (params) {
        for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
      }
      return text
    }

    assert.equal(api.platformName('telegram', t), 'Telegram')
    assert.equal(api.issueText({ code: 'telegram-mtproto', message: 'raw' }, t), api.locales.zh.issueTelegramMtproto)
    const mark = api.PlatformMark({ platform: 'telegram', size: 24 })
    assert.equal(mark.type, api.TelegramMark)
    const svg = api.TelegramMark({ size: 24 })
    assert.equal(svg.type, 'svg')
    assert.equal(svg.props.children[0].props.fill, '#229ED9')

    assert.deepEqual(plain(api.parseTelegramToken(' 123456:AAH-token_9 ')), { botId: '123456', token: '123456:AAH-token_9' })
    assert.equal(api.parseTelegramToken('not-valid'), undefined)
    assert.equal(api.parseTelegramApiId(' 42000 '), 42000)
    assert.equal(api.parseTelegramApiId('0'), undefined)
    assert.equal(api.parseTelegramApiId('abc'), undefined)
    assert.deepEqual(plain(api.parseTelegramUsers('111, 222，333  111;444')), ['111', '222', '333', '444'])

    // 2. AddBotDialog: Telegram skips QR step and submits parsed credentials + options + users.
    const addRuntime = makeHookRuntime()
    const createdCalls = []
    const provisionCalls = []
    const actions = {
      create: async reqPayload => {
        createdCalls.push(reqPayload)
        return {
          id: 'bot-tg-1', platform: reqPayload.platform, label: reqPayload.label, appId: reqPayload.appId,
          enabled: true, options: reqPayload.options, access: reqPayload.access, state: { kind: 'starting' },
          createdAt: 1, updatedAt: 1,
        }
      },
      provision: reqPayload => { provisionCalls.push(reqPayload); return { done: Promise.resolve({}), cancel() {} } },
      check: async () => ({ kind: 'ready' }),
      dispatchChoices: async () => ({ presets: [], providers: [] }),
    }
    const AddBot = runInNewContext(`(() => {
      const react = __react;
      const react_jsx_runtime = __jsx;
      const _deepseek_ai_dsh_client_ui_primitives_client = __primitives;
      const Dialog_module_css_default = { field: 'field', label: 'label', section: 'section', sectionTitle: 'sectionTitle', hint: 'hint', botCard: 'botCard', botTitle: 'botTitle', platformTag: 'platformTag', botMeta: 'botMeta' };
      const DialogFrame = __DialogFrame;
      const SecondaryButton = __SecondaryButton;
      const PrimaryButton = __PrimaryButton;
      const TextField = __TextField;
      const ChoiceCards = __ChoiceCards;
      const DispatchFields = __DispatchFields;
      const Failure = __Failure;
      const Readiness = __Readiness;
      const ScanBody = __ScanBody;
      const LarkMark = __LarkMark;
      const QqMark = __QqMark;
      const dispatchDraft = () => ({});
      const dispatchOf = () => undefined;
      const dispatchProblem = () => undefined;
      const provisionReason = () => undefined;
      const useReadinessCheck = () => [{ kind: 'ready' }, () => {}];
      ${[
        functionDeclaration(file, 'platformName'),
        functionDeclaration(file, 'botPlatformName'),
        functionDeclaration(file, 'TelegramMark'),
        functionDeclaration(file, 'parseTelegramToken'),
        functionDeclaration(file, 'parseTelegramApiId'),
        functionDeclaration(file, 'parseTelegramUsers'),
        functionDeclaration(file, 'PlatformMark'),
        functionDeclaration(file, 'botOptions'),
        functionDeclaration(file, 'AddBotDialog'),
      ].join('\n')}
      return AddBotDialog;
    })()`, {
      __react: addRuntime.react,
      __jsx: addRuntime.react_jsx_runtime,
      __primitives: primitives,
      __DialogFrame: DialogFrame,
      __SecondaryButton: SecondaryButton,
      __PrimaryButton: PrimaryButton,
      __TextField: TextField,
      __ChoiceCards: ChoiceCards,
      __DispatchFields: DispatchFields,
      __Failure: Failure,
      __Readiness: Readiness,
      __ScanBody: ScanBody,
      __LarkMark: LarkMark,
      __QqMark: QqMark,
    })

    const renderAdd = () => addRuntime.render(() => AddBot({ t, actions, platforms: ['lark', 'qq', 'telegram'], workspaces: [], onClose: () => {} }))
    let tree = renderAdd()
    const platformChoice = findAll(tree, n => n.type === ChoiceCards)[0]
    assert.deepEqual(platformChoice.props.cards.map(c => c.value), ['lark', 'qq', 'telegram'])
    platformChoice.props.onChange('telegram')
    findAll(tree, n => n.type === PrimaryButton)[0].props.onClick()

    tree = renderAdd()
    // Telegram basics step hides QR method section and shows `next` instead of `showQr`.
    assert.equal(findAll(tree, n => n.type === 'section').length, 0)
    const basicsPrimary = findAll(tree, n => n.type === PrimaryButton)[0]
    assert.equal(basicsPrimary.props.children, t('next'))
    findAll(tree, n => n.type === TextField)[0].props.onChange('My TG')
    tree = renderAdd()
    findAll(tree, n => n.type === PrimaryButton)[0].props.onClick()
    assert.equal(provisionCalls.length, 0)

    tree = renderAdd()
    const fields = findAll(tree, n => n.type === TextField)
    assert.deepEqual(fields.map(f => f.props.label), [
      t('telegramBotToken'), t('telegramApiId'), t('telegramApiHash'), t('telegramAllowedUsers'),
    ])
    fields[0].props.onChange('bad-token')
    fields[1].props.onChange('not-num')
    tree = renderAdd()
    const badFields = findAll(tree, n => n.type === TextField)
    assert.equal(badFields[0].props.problem, t('telegramInvalidToken'))
    assert.equal(badFields[1].props.problem, t('telegramInvalidApiId'))
    assert.equal(findAll(tree, n => n.type === PrimaryButton)[0].props.disabled, true)

    badFields[0].props.onChange('123456:AAH_valid-token')
    badFields[1].props.onChange('42000')
    badFields[2].props.onChange('0123456789abcdef0123456789abcdef')
    badFields[3].props.onChange('1001, 2002')
    tree = renderAdd()
    const submitBtn = findAll(tree, n => n.type === PrimaryButton)[0]
    assert.equal(submitBtn.props.disabled, false)
    submitBtn.props.onClick()
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(plain(createdCalls), [{
      platform: 'telegram',
      label: 'My TG',
      appId: '123456',
      secret: JSON.stringify({ apiHash: '0123456789abcdef0123456789abcdef', token: '123456:AAH_valid-token' }),
      options: { apiId: 42000 },
      access: { users: ['1001', '2002'], chats: [], writable: true },
    }])

    // 3. SecretDialog: Telegram validates matching botId and accepts optional apiHash.
    const secRuntime = makeHookRuntime()
    const secretCalls = []
    const SecretDlg = runInNewContext(`(() => {
      const react = __react;
      const react_jsx_runtime = __jsx;
      const DialogFrame = __DialogFrame;
      const SecondaryButton = __SecondaryButton;
      const PrimaryButton = __PrimaryButton;
      const TextField = __TextField;
      ${[
        functionDeclaration(file, 'parseTelegramToken'),
        functionDeclaration(file, 'SecretDialog'),
      ].join('\n')}
      return SecretDialog;
    })()`, {
      __react: secRuntime.react,
      __jsx: secRuntime.react_jsx_runtime,
      __DialogFrame: DialogFrame,
      __SecondaryButton: SecondaryButton,
      __PrimaryButton: PrimaryButton,
      __TextField: TextField,
    })
    const tgBot = {
      id: 'bot-tg-1', platform: 'telegram', label: 'My TG', appId: '123456',
      options: { apiId: 42000 }, access: { users: ['1001'], chats: ['-10099'], writable: true },
    }
    const renderSec = () => secRuntime.render(() => SecretDlg({
      t, bot: tgBot, onClose: () => {},
      replaceSecret: async (id, secret) => { secretCalls.push({ id, secret }); return true },
    }))
    let secTree = renderSec()
    let secFields = findAll(secTree, n => n.type === TextField)
    assert.deepEqual(secFields.map(f => f.props.label), [t('telegramBotToken'), t('telegramApiHashOptional')])
    secFields[0].props.onChange('999999:wrong_bot')
    secTree = renderSec()
    secFields = findAll(secTree, n => n.type === TextField)
    assert.equal(secFields[0].props.problem, t('telegramTokenMismatch', { appId: '123456' }))
    assert.equal(findAll(secTree, n => n.type === PrimaryButton)[0].props.disabled, true)

    secFields[0].props.onChange('123456:AAH_rotated')
    secTree = renderSec()
    findAll(secTree, n => n.type === PrimaryButton)[0].props.onClick()
    await Promise.resolve()
    assert.deepEqual(secretCalls, [{ id: 'bot-tg-1', secret: '123456:AAH_rotated' }])

    // 4. EditBotDialog: Telegram edits apiId and allowed users while preserving chats.
    const editRuntime = makeHookRuntime()
    const editCalls = []
    const EditDlg = runInNewContext(`(() => {
      const react = __react;
      const react_jsx_runtime = __jsx;
      const Dialog_module_css_default = { section: 'section', sectionTitle: 'sectionTitle' };
      const DialogFrame = __DialogFrame;
      const SecondaryButton = __SecondaryButton;
      const PrimaryButton = __PrimaryButton;
      const TextField = __TextField;
      const ChoiceCards = __ChoiceCards;
      const DispatchFields = __DispatchFields;
      const dispatchDraft = () => ({});
      const dispatchOf = () => undefined;
      const dispatchProblem = () => undefined;
      const accessKind = () => 'limited';
      ${[
        functionDeclaration(file, 'parseTelegramApiId'),
        functionDeclaration(file, 'parseTelegramUsers'),
        functionDeclaration(file, 'accessOf'),
        functionDeclaration(file, 'accessCards'),
        functionDeclaration(file, 'EditBotDialog'),
      ].join('\n')}
      return EditBotDialog;
    })()`, {
      __react: editRuntime.react,
      __jsx: editRuntime.react_jsx_runtime,
      __DialogFrame: DialogFrame,
      __SecondaryButton: SecondaryButton,
      __PrimaryButton: PrimaryButton,
      __TextField: TextField,
      __ChoiceCards: ChoiceCards,
      __DispatchFields: DispatchFields,
    })
    const renderEdit = () => editRuntime.render(() => EditDlg({
      t, bot: tgBot, onClose: () => {},
      save: async (id, patch) => { editCalls.push({ id, patch }); return true },
      loadChoices: async () => ({ presets: [], providers: [] }),
      workspaces: [],
    }))
    let editTree = renderEdit()
    let editFields = findAll(editTree, n => n.type === TextField)
    assert.deepEqual(editFields.map(f => f.props.label), [t('name'), t('telegramApiId'), t('telegramAllowedUsers')])
    assert.equal(findAll(editTree, n => n.type === ChoiceCards).length, 0)
    // Saving without changing apiId omits `options` so the adapter does not restart unnecessarily.
    editFields[2].props.onChange('1001, 3003')
    editTree = renderEdit()
    findAll(editTree, n => n.type === PrimaryButton)[0].props.onClick()
    await Promise.resolve()
    assert.deepEqual(plain(editCalls), [{
      id: 'bot-tg-1',
      patch: {
        label: 'My TG',
        access: { users: ['1001', '3003'], chats: ['-10099'], writable: true },
      },
    }])
    // Changing apiId includes updated `options`.
    editFields = findAll(renderEdit(), n => n.type === TextField)
    editFields[1].props.onChange('43000')
    editTree = renderEdit()
    findAll(editTree, n => n.type === PrimaryButton)[0].props.onClick()
    await Promise.resolve()
    assert.deepEqual(plain(editCalls[1]), {
      id: 'bot-tg-1',
      patch: {
        label: 'My TG',
        access: { users: ['1001', '3003'], chats: ['-10099'], writable: true },
        options: { apiId: 43000 },
      },
    })
  })
}
