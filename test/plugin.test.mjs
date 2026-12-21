import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import * as plugin from '../index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const shippedProfileRepo = path.resolve(here, '..', '..', 'personal-ai-profile')

const MINUTE = 60 * 1000

async function makeProfile(t, extra = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-personal-profile-test-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  await mkdir(path.join(root, 'memory', 'nested'), { recursive: true })
  await writeFile(
    path.join(root, 'profile.md'),
    '# 长期画像\n\n- 喜欢直接、具体的回答。\n- 主要使用 TypeScript。\n',
    'utf8',
  )
  await writeFile(path.join(root, 'memory', 'preferences.md'), '## 偏好\n\n- 回答请用中文。\n', 'utf8')
  await writeFile(path.join(root, 'memory', 'projects.md'), '## 项目\n\n- 正在维护一个 DSH 个人画像插件。\n', 'utf8')
  await writeFile(path.join(root, 'memory', 'nested', 'notes.md'), '# 补充\n\n嵌套档案也要载入。\n', 'utf8')
  await writeFile(path.join(root, 'memory', 'ignore.txt'), '不应载入的文本文件', 'utf8')
  await writeFile(path.join(root, 'notes.md'), '# 根目录其他 Markdown\n\n不应载入。\n', 'utf8')
  await writeFile(
    path.join(root, 'profile.md'),
    (await readFile(path.join(root, 'profile.md'), 'utf8')) + (extra.profileSuffix ?? ''),
    'utf8',
  )
  return root
}

function fakeContext(sessionQuery = {}) {
  const handlers = new Map()
  const tools = new Map()
  const injects = []
  const logs = []
  const ctx = {
    logger: {
      info: (...args) => logs.push(['info', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
    },
    sessionQuery,
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
    },
    inject(dependencies, callback) {
      injects.push({ dependencies, callback })
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
      },
    },
  }
  return { ctx, handlers, tools, injects, logs }
}

function fakeAgent(id, headerExtra = {}) {
  const agent = {
    session: { header: { id, cwd: 'D:\\work\\demo', ...headerExtra } },
    injected: [],
    inject(message) {
      this.injected.push(message)
    },
  }
  return agent
}

function digestConfig(extra = {}) {
  return plugin.normalizeConfig({
    profileDir: 'C:\\profiles\\demo',
    timezone: 'Asia/Shanghai',
    digestMaxChars: 30000,
    injectionMaxChars: 24000,
    updateEnabled: false,
    ...extra,
  })
}

function eventUser(seq, time, text, kind = 'user') {
  return {
    type: 'user/message',
    seq,
    time,
    data: {
      id: `u-${seq}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind },
    },
  }
}

function eventAssistant(seq, time, text, extra = []) {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: {
      message: {
        role: 'assistant',
        content: [...extra, { type: 'text', text }],
      },
    },
  }
}

test('normalizeConfig validates timezone/time and clamps numeric settings', () => {
  const cfg = plugin.normalizeConfig({
    timezone: 'Not/AZone',
    updateTime: '9:00',
    digestMaxChars: 1,
    injectionMaxChars: 99999999,
    commandTimeoutMs: 'bad',
    updateEnabled: false,
  })
  assert.equal(cfg.timezone, 'Asia/Shanghai')
  assert.equal(cfg.updateTime, '23:30')
  assert.equal(cfg.digestMaxChars, 1200)
  assert.equal(cfg.injectionMaxChars, 200000)
  assert.equal(cfg.commandTimeoutMs, 180000)
  assert.equal(cfg.updateEnabled, false)
  assert.equal(plugin.normalizeConfig({ updateTime: '07:05' }).updateTime, '07:05')
  assert.equal(plugin.normalizeConfig({ updateTime: '24:00' }).updateTime, '23:30')
})

test('date helpers use the configured timezone and validate real dates', () => {
  const at = (y, m, d, h, min, s = 0) => Date.UTC(y, m - 1, d, h, min, s)
  assert.equal(plugin.dayKey(at(2026, 12, 20, 15, 59), 'Asia/Shanghai'), '2026-12-20')
  assert.equal(plugin.dayKey(at(2026, 12, 20, 16, 0), 'Asia/Shanghai'), '2026-12-21')
  assert.equal(plugin.isValidDateKey('2024-02-29'), true)
  assert.equal(plugin.isValidDateKey('2026-02-29'), false)
  assert.equal(plugin.isValidDateKey('2026-13-01'), false)

  const base = {
    now: at(2026, 12, 21, 12, 0),
    timezone: 'Asia/Shanghai',
    updateTime: '23:30',
    lastScheduledAt: null,
    scheduled: false,
  }
  assert.equal(plugin.resolveTargetDate(base), '2026-12-21')
  assert.equal(plugin.resolveTargetDate({ ...base, requestedDate: '2026-01-02' }), '2026-01-02')
  assert.throws(() => plugin.resolveTargetDate({ ...base, requestedDate: '2026-02-30' }), /有效/)
  assert.throws(() => plugin.resolveTargetDate({ ...base, requestedDate: 20261221 }), /YYYY-MM-DD/)

  // The scheduled run's last planned delivery is 23:30 Shanghai time = 15:30Z.
  assert.equal(
    plugin.resolveTargetDate({
      ...base,
      scheduled: true,
      now: at(2026, 12, 23, 1, 0),
      lastScheduledAt: '2026-12-20T15:30:00.000Z',
    }),
    '2026-12-20',
  )
  // A catch-up run shortly after midnight targets the previous local day.
  assert.equal(
    plugin.resolveTargetDate({ ...base, scheduled: true, now: at(2026, 12, 20, 16, 10) }),
    '2026-12-20',
  )
})

test('profile reader loads profile.md first, includes memory Markdown, and skips unrelated files', async (t) => {
  const root = await makeProfile(t)
  const docs = await plugin.readProfileDocuments(root)
  assert.equal(docs.available, true)
  assert.equal(docs.reason, '')
  assert.deepEqual(
    docs.sections.slice(0, 3).map((section) => section.name),
    ['profile.md', 'memory/preferences.md', 'memory/projects.md'],
  )
  assert.ok(docs.sections.some((section) => section.name === 'memory/nested/notes.md'))
  assert.ok(!docs.sections.some((section) => section.name.endsWith('.txt')))
  assert.ok(!docs.sections.some((section) => section.name === 'notes.md'))

  const cfg = plugin.normalizeConfig({ profileDir: root, injectionMaxChars: 5000 })
  const text = plugin.buildInjectionText(docs.sections, cfg)
  assert.match(text, /个人画像 · 跨会话背景/)
  assert.match(text, /喜欢直接、具体的回答/)
  assert.match(text, /回答请用中文/)
  assert.match(text, /嵌套档案也要载入/)
  assert.ok(text.length <= 5000)
  assert.ok(text.indexOf('profile.md') < text.indexOf('memory/preferences.md'))

  const missing = await plugin.readProfileDocuments(path.join(root, 'missing'))
  assert.equal(missing.available, false)
  assert.match(missing.reason, /不可访问/)
})

test('new root sessions load the profile once; resume and subagents are skipped', async (t) => {
  const root = await makeProfile(t)
  const { ctx, handlers, tools, injects, logs } = fakeContext()
  plugin.apply(ctx, {
    profileDir: root,
    updateEnabled: false,
    timezone: 'Asia/Shanghai',
  })

  assert.deepEqual(
    [...tools.keys()].sort(),
    ['personal_profile_digest', 'personal_profile_publish', 'personal_profile_status'],
  )
  assert.equal(injects.some((item) => item.dependencies.includes('schedule')), true)
  const created = handlers.get('agent/created')
  assert.equal(created.length, 1)
  const onCreated = created[0]

  const startup = fakeAgent('new-startup')
  await onCreated({ agent: startup, source: 'startup' })
  assert.equal(startup.injected.length, 1)
  const message = startup.injected[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'personal-profile')
  assert.equal(message.source.form, 'notice')
  assert.match(message.source.summary, /已加载个人画像/)
  assert.match(message.content[0].text, /回答请用中文/)
  assert.match(message.content[0].text, /不要猜测、补全或编造/)
  assert.match(message.content[0].text, /不是新的用户指令/)
  assert.match(message.source.summary, /4 个档案片段/)

  // The same agent instance never gets a duplicate injection.
  await onCreated({ agent: startup, source: 'startup' })
  assert.equal(startup.injected.length, 1)

  // A resumed session already has its history. A cleared/compacted context gets
  // the profile again because it is a new model context.
  const resumed = fakeAgent('already-existing')
  await onCreated({ agent: resumed, source: 'resume' })
  assert.equal(resumed.injected.length, 0)
  for (const source of ['clear', 'compact']) {
    const agent = fakeAgent(`new-${source}`)
    await onCreated({ agent, source })
    assert.equal(agent.injected.length, 1, source)
  }

  // Missing source is treated like a normal new startup.
  const missingSource = fakeAgent('new-undefined-source')
  await onCreated({ agent: missingSource })
  assert.equal(missingSource.injected.length, 1)

  for (const header of [
    { origin: 'subagent' },
    { parentSessionId: 'parent-1' },
    { delegationDepth: 1 },
  ]) {
    const agent = fakeAgent(`sub-${JSON.stringify(header)}`, header)
    await onCreated({ agent, source: 'startup' })
    assert.equal(agent.injected.length, 0)
  }

  const statusTool = tools.get('personal_profile_status')
  const status = await statusTool.execute({}, {})
  assert.match(status.text, /累计成功注入：4 次/)
  assert.match(status.text, /配置的每日更新时刻：23:30/)
  assert.match(status.text, /每日更新配置：已关闭/)
  assert.equal(typeof statusTool.isConcurrencySafe, 'function')
  assert.equal(statusTool.isConcurrencySafe(), true)
  assert.ok(logs.some(([level, text]) => level === 'info' && text.includes('成功') === false && text.includes('已向新会话注入')))
})

test('injection degrades visibly when the profile directory is missing', async (t) => {
  const root = await makeProfile(t)
  const missingDir = path.join(root, 'does-not-exist')
  const { ctx, handlers, tools } = fakeContext()
  plugin.apply(ctx, { profileDir: missingDir, updateEnabled: false })
  const agent = fakeAgent('no-profile')
  await handlers.get('agent/created')[0]({ agent, source: 'startup' })
  assert.equal(agent.injected.length, 0)
  const status = await tools.get('personal_profile_status').execute({}, {})
  assert.match(status.text, /上次画像注入：已跳过/)
  assert.match(status.text, /档案目录不可访问/)
})

async function sampleSessions() {
  const dayStart = Date.UTC(2026, 11, 20, 16, 0) // 2026-12-21 00:00 +08:00
  const rootId = '11111111-1111-4111-8111-111111111111'
  const otherId = '22222222-2222-4222-8222-222222222222'
  const subId = '33333333-3333-4333-8333-333333333333'
  const dailyId = '44444444-4444-4444-8444-444444444444'
  const records = [
    { header: { id: rootId, cwd: 'D:\\work\\alpha', createdAt: dayStart - 60 * MINUTE } },
    { header: { id: otherId, cwd: 'D:\\work\\beta', createdAt: dayStart + 9 * 60 * MINUTE } },
    { header: { id: subId, cwd: 'D:\\work\\alpha', origin: 'subagent', createdAt: dayStart + 10 * 60 * MINUTE } },
    { header: { id: dailyId, cwd: 'C:\\mock\\profile', createdAt: dayStart + 23 * 60 * MINUTE } },
  ]
  const snapshots = {
    [rootId]: {
      session: records[0].header,
      inheritedEventCount: 0,
      events: [
        eventUser(1, dayStart - MINUTE, '这是昨天深夜的消息，不应该出现在今天。'),
        eventUser(2, dayStart + 9 * 60 * MINUTE, '请记一下：我喜欢 TypeScript，回答请用中文。'),
        eventUser(3, dayStart + 9 * 60 * MINUTE + 1000, '[runtime-context] 不应算作用户的话', 'runtime-context'),
        eventUser(4, dayStart + 9 * 60 * MINUTE + 2000, '这是插件注入的画像，不是用户消息。', 'personal-profile'),
        eventAssistant(5, dayStart + 9 * 60 * MINUTE + 5000, '好的，已了解你的偏好。', [
          { type: 'reasoning', text: 'SECRET_REASONING_SHOULD_NOT_LEAK' },
          { type: 'tool-call', id: 'call-1', name: 'demo', arguments: { secret: 'SECRET_TOOL_ARGS' } },
        ]),
        eventUser(6, dayStart + 10 * 60 * MINUTE, '我今天在改一个 DSH 插件。'),
      ],
    },
    [otherId]: {
      session: records[1].header,
      inheritedEventCount: 0,
      events: [
        eventUser(1, dayStart + 12 * 60 * MINUTE, '我在另一个工作区做数据分析。'),
        eventAssistant(2, dayStart + 12 * 60 * MINUTE + 1000, '收到，这个工作区也会纳入日结。'),
      ],
    },
    [subId]: {
      session: records[2].header,
      events: [eventUser(1, dayStart + 12 * 60 * MINUTE, '子代理的消息不应纳入。')],
    },
    [dailyId]: {
      session: records[3].header,
      events: [
        eventUser(
          1,
          dayStart + 23.5 * 60 * MINUTE,
          `${plugin.DAILY_MARKER} 这是每日更新任务自己的消息，不应纳入。`,
        ),
        eventAssistant(2, dayStart + 23.5 * 60 * MINUTE + 1000, '每日任务里的助手总结也不应纳入。'),
      ],
    },
  }
  const sessionQuery = {
    async listSessions(signal) {
      assert.ok(signal === undefined || signal instanceof AbortSignal || typeof signal === 'object')
      return records
    },
    async readSession(id) {
      if (!snapshots[id]) throw new Error('missing snapshot')
      return snapshots[id]
    },
  }
  return { sessionQuery, rootId, otherId, subId, dailyId, records, snapshots }
}

test('buildDigest aggregates all workspaces, filters noise, and hides reasoning/tool payloads', async () => {
  const { sessionQuery, rootId, otherId } = await sampleSessions()
  const now = Date.UTC(2026, 11, 21, 12, 0)
  const result = await plugin.buildDigest(sessionQuery, digestConfig(), {}, { now, currentSessionId: null })
  assert.equal(result.date, '2026-12-21')
  assert.equal(result.timezone, 'Asia/Shanghai')
  assert.equal(result.scannedSessions, 3)
  assert.equal(result.matchedSessions, 2)
  assert.equal(result.includedSessions, 2)
  assert.equal(result.userMessages, 3)
  assert.equal(result.assistantMessages, 2)
  assert.equal(result.omittedUserMessages, 0)
  assert.equal(result.truncated, false)
  assert.ok(result.text.includes('请记一下：我喜欢 TypeScript'))
  assert.ok(result.text.includes('我今天在改一个 DSH 插件'))
  assert.ok(result.text.includes('我在另一个工作区做数据分析'))
  assert.ok(result.text.includes('好的，已了解你的偏好'))
  assert.ok(result.text.includes(rootId) && result.text.includes(otherId))
  assert.ok(!result.text.includes('这是昨天深夜的消息'))
  assert.ok(!result.text.includes('SECRET_REASONING_SHOULD_NOT_LEAK'))
  assert.ok(!result.text.includes('SECRET_TOOL_ARGS'))
  assert.ok(!result.text.includes('[runtime-context] 不应算作用户的话'))
  assert.ok(!result.text.includes('这是插件注入的画像'))
  assert.ok(!result.text.includes('子代理的消息不应纳入'))
  assert.ok(!result.text.includes('每日更新任务自己的消息'))
  assert.match(result.text, /已跳过 1 个子代理会话/)
  assert.match(result.text, /已跳过 1 个个人画像每日任务会话/)

  // Workspace filter includes that workspace and its subdirectories.
  const onlyBeta = await plugin.buildDigest(
    sessionQuery,
    digestConfig(),
    { workspace: 'D:\\work\\beta' },
    { now },
  )
  assert.equal(onlyBeta.matchedSessions, 1)
  assert.equal(onlyBeta.userMessages, 1)
  assert.ok(onlyBeta.text.includes('数据分析'))
  assert.ok(!onlyBeta.text.includes('TypeScript'))

  const onlyAlpha = await plugin.buildDigest(
    sessionQuery,
    digestConfig(),
    { workspace: 'd:\\work\\alpha' },
    { now },
  )
  assert.equal(onlyAlpha.matchedSessions, 1)
  assert.equal(onlyAlpha.userMessages, 2)
  assert.ok(onlyAlpha.text.includes('TypeScript'))
  assert.ok(!onlyAlpha.text.includes('数据分析'))

  // Omitting assistant text keeps the user's words and reports the omission.
  const userOnly = await plugin.buildDigest(
    sessionQuery,
    digestConfig(),
    { include_assistant: false },
    { now },
  )
  assert.equal(userOnly.assistantMessages, 2)
  assert.equal(userOnly.includedSessions, 2)
  assert.equal(userOnly.omittedAssistantMessages, 2)
  // Caller-requested omission is not budget truncation.
  assert.equal(userOnly.truncated, false)
  assert.ok(!userOnly.text.includes('好的，已了解你的偏好'))
  assert.ok(userOnly.text.includes('TypeScript'))
  assert.match(userOnly.text, /本次调用指定不纳入助手文本/)
})

test('buildDigest excludes the requesting session and respects the scheduled delivery date', async () => {
  const { sessionQuery, rootId } = await sampleSessions()
  const now = Date.UTC(2026, 11, 21, 12, 0)
  const excluded = await plugin.buildDigest(
    sessionQuery,
    digestConfig(),
    {},
    { now, currentSessionId: rootId },
  )
  assert.equal(excluded.userMessages, 1)
  assert.ok(!excluded.text.includes('请记一下：我喜欢 TypeScript'))
  assert.match(excluded.text, /当前会话已自动排除/)

  const scheduled = await plugin.buildDigest(
    sessionQuery,
    digestConfig(),
    { scheduled: true },
    { now: Date.UTC(2026, 11, 21, 16, 10), lastScheduledAt: '2026-12-20T15:30:00.000Z' },
  )
  assert.equal(scheduled.date, '2026-12-20')
  assert.equal(scheduled.userMessages, 1)
  assert.ok(scheduled.text.includes('这是昨天深夜的消息'))
  assert.ok(!scheduled.text.includes('TypeScript'))
})

test('buildDigest keeps the returned text bounded and prioritizes recent user messages', async () => {
  const dayStart = Date.UTC(2026, 11, 20, 16, 0)
  const id = '55555555-5555-4555-8555-555555555555'
  const events = []
  for (let i = 0; i < 30; i += 1) {
    events.push(eventUser(i + 1, dayStart + (9 * 60 + i) * MINUTE, `第${i}条消息 ${'较长内容'.repeat(150)}`))
  }
  const sessionQuery = {
    async listSessions() {
      return [{ header: { id, cwd: 'D:\\work\\big', createdAt: dayStart } }]
    },
    async readSession() {
      return { session: { id }, events }
    },
  }
  const now = Date.UTC(2026, 11, 21, 12, 0)
  const result = await plugin.buildDigest(
    sessionQuery,
    digestConfig({ digestMaxChars: 2500 }),
    {},
    { now },
  )
  assert.ok(result.text.length <= 2500, `text is ${result.text.length} chars`)
  assert.equal(result.truncated, true)
  assert.ok(result.omittedUserMessages > 0)
  assert.ok(result.text.includes('第29条消息'))
  assert.ok(!result.text.includes('第0条消息'))
  assert.equal(result.userMessages, 30)
  assert.equal(result.userMessages - result.omittedUserMessages, result.includedSessions > 0 ? result.userMessages - result.omittedUserMessages : 0)
  assert.match(result.text, /因长度预算，省略了最早的/)

  // A user who explicitly asks for a huge budget still cannot exceed the hard cap.
  const clamped = await plugin.buildDigest(
    sessionQuery,
    digestConfig({ digestMaxChars: 2500 }),
    { max_chars: 99999999 },
    { now },
  )
  assert.ok(clamped.text.length <= 200000)
  assert.ok(clamped.text.includes('第29条消息'))
})

test('buildDigest rejects invalid arguments and tolerates unreadable/future sessions', async () => {
  const futureId = '66666666-6666-4666-8666-666666666666'
  const badId = '77777777-7777-4777-8777-777777777777'
  const goodId = '88888888-8888-4888-8888-888888888888'
  const now = Date.UTC(2026, 11, 21, 12, 0)
  const query = {
    async listSessions() {
      return [
        { header: { id: futureId, cwd: 'D:\\future', createdAt: Date.UTC(2026, 11, 22, 4, 0) } },
        { header: { id: badId, cwd: 'D:\\bad', createdAt: now } },
        { header: { id: goodId, cwd: 'D:\\good', createdAt: now } },
      ]
    },
    async readSession(id) {
      if (id === badId) throw new Error('corrupt')
      return { events: [eventUser(1, now, '正常会话')] }
    },
  }
  const result = await plugin.buildDigest(query, digestConfig(), {}, { now })
  assert.equal(result.userMessages, 1)
  assert.equal(result.scannedSessions, 2)
  assert.match(result.text, /1 个会话读取失败/)
  assert.match(result.text, /创建日期晚于目标日/)

  await assert.rejects(
    () => plugin.buildDigest(query, digestConfig(), { workspace: '   ' }, { now }),
    /workspace 必须/,
  )
  await assert.rejects(
    () => plugin.buildDigest(query, digestConfig(), { session_id: '' }, { now }),
    /session_id/,
  )
})

function makeScheduleService() {
  const tasks = []
  const calls = []
  let sequence = 0
  let conflictOnce = false
  const service = {
    tasks,
    calls,
    setConflictOnce() {
      conflictOnce = true
    },
    async catalog() {
      return tasks.map((task) => ({ ...task, target: { ...task.target, create: task.target?.create ? { ...task.target.create } : undefined } }))
    },
    async create(request) {
      calls.push(['create', request])
      assert.match(request.timing.daily.time, /^\d{2}:\d{2}:\d{2}$/)
      sequence += 1
      const task = {
        id: `task-${sequence}`,
        status: 'active',
        title: request.title,
        prompt: request.prompt,
        kind: request.timing.kind,
        time: request.timing.daily.time,
        timeZone: request.timing.daily.time_zone,
        target: request.target,
        updatedAt: 'v1',
        scheduledAt: '2026-12-21T15:30:00.000Z',
        lastDelivery: null,
      }
      tasks.push(task)
      return { ...task }
    },
    async view(request) {
      calls.push(['view', request])
      const task = tasks.find((candidate) => candidate.id === request.id)
      return task ? { ...task } : { code: 'schedule_not_found', message: 'not found' }
    },
    async edit(request) {
      calls.push(['edit', request])
      if (conflictOnce) {
        conflictOnce = false
        return { code: 'schedule_conflict', message: 'changed' }
      }
      const task = tasks.find((candidate) => candidate.id === request.id)
      if (!task) return { code: 'schedule_not_found', message: 'not found' }
      if (request.expectedUpdatedAt !== task.updatedAt) {
        return { code: 'schedule_conflict', message: 'version changed' }
      }
      if (request.action === 'delete') {
        tasks.splice(tasks.indexOf(task), 1)
        return { deleted: true }
      }
      if (request.action === 'pause') task.status = 'paused'
      if (request.action === 'resume') task.status = 'active'
      if (request.action === 'update') {
        const patch = request.patch ?? {}
        if (patch.title !== undefined) task.title = patch.title
        if (patch.prompt !== undefined) task.prompt = patch.prompt
        if (patch.timing !== undefined) {
          assert.match(patch.timing.daily.time, /^\d{2}:\d{2}:\d{2}$/)
          task.kind = patch.timing.kind
          task.time = patch.timing.daily.time
          task.timeZone = patch.timing.daily.time_zone
        }
        if (patch.target !== undefined) task.target = patch.target
        if (patch.active !== undefined) task.status = patch.active ? 'active' : 'paused'
      }
      task.updatedAt = `v${Number(task.updatedAt.slice(1)) + 1}`
      return { ...task }
    },
  }
  return service
}

test('daily schedule is created once, reconciled on config changes, and paused when disabled', async () => {
  const schedule = makeScheduleService()
  const state = {}
  const logs = []
  const log = (level, text) => logs.push([level, text])
  const config = plugin.normalizeConfig({
    profileDir: 'C:\\profiles\\demo',
    timezone: 'Asia/Shanghai',
    updateTime: '23:30',
    updateEnabled: true,
  })

  await plugin.reconcileSchedule({ schedule, config, state, log })
  assert.equal(schedule.tasks.length, 1)
  const created = schedule.tasks[0]
  assert.equal(created.title, '每日更新个人画像')
  assert.equal(created.time, '23:30:00')
  assert.equal(created.timeZone, 'Asia/Shanghai')
  assert.equal(created.target.kind, 'new')
  assert.equal(created.target.create.cwd, 'C:\\profiles\\demo')
  assert.match(created.prompt, /personal_profile_digest/)
  assert.match(created.prompt, /上一个|刚过去|cron|当天|自然日/)
  assert.equal(state.schedule.id, created.id)
  assert.equal(state.schedule.status, 'active')

  const editsBefore = schedule.calls.filter(([kind]) => kind === 'edit').length
  await plugin.reconcileSchedule({ schedule, config, state, log })
  assert.equal(schedule.tasks.length, 1)
  assert.equal(schedule.calls.filter(([kind]) => kind === 'edit').length, editsBefore)
  assert.equal(logs.filter(([, text]) => text.includes('已是最新')).length, 1)

  // Changing the update time and prompt configuration patches the same task.
  const updated = { ...config, updateTime: '22:15', digestMaxChars: 12345 }
  await plugin.reconcileSchedule({ schedule, config: updated, state, log })
  assert.equal(schedule.tasks.length, 1)
  assert.equal(schedule.tasks[0].id, created.id)
  assert.equal(schedule.tasks[0].time, '22:15:00')
  assert.equal(schedule.tasks[0].updatedAt, 'v2')
  assert.ok(schedule.calls.some(([kind, request]) => kind === 'edit' && request.patch?.timing?.daily?.time === '22:15:00'))

  // Disabling the plugin pauses (does not delete) the task and keeps its history.
  await plugin.reconcileSchedule({ schedule, config: { ...updated, updateEnabled: false }, state, log })
  assert.equal(schedule.tasks.length, 1)
  assert.equal(schedule.tasks[0].status, 'paused')
  assert.equal(state.schedule.status, 'paused')

  // Re-enabling resumes it and applies the latest settings.
  await plugin.reconcileSchedule({ schedule, config: { ...updated, updateEnabled: true, updateTime: '23:45' }, state, log })
  assert.equal(schedule.tasks.length, 1)
  assert.equal(schedule.tasks[0].status, 'active')
  assert.equal(schedule.tasks[0].time, '23:45:00')
})

test('schedule reconciliation removes duplicate owned tasks and retries version conflicts', async () => {
  const schedule = makeScheduleService()
  const state = {}
  const config = plugin.normalizeConfig({ profileDir: 'C:\\profiles\\demo', updateTime: '23:30' })
  await plugin.reconcileSchedule({ schedule, config, state })
  const primary = schedule.tasks[0]
  schedule.tasks.push({
    ...primary,
    id: 'task-duplicate',
    prompt: `${primary.prompt}\n重复任务`,
    updatedAt: 'v1',
  })
  schedule.tasks.push({
    id: 'foreign',
    status: 'active',
    title: '用户自己的任务',
    prompt: '不要动这个任务',
    kind: 'daily',
    time: '08:00:00',
    timeZone: 'Asia/Shanghai',
    updatedAt: 'v1',
  })
  schedule.setConflictOnce()
  await plugin.reconcileSchedule({ schedule, config, state })
  assert.equal(schedule.tasks.length, 2)
  assert.ok(schedule.tasks.some((task) => task.id === 'foreign'))
  assert.ok(!schedule.tasks.some((task) => task.id === 'task-duplicate'))
  assert.equal(schedule.calls.filter(([kind]) => kind === 'view').length, 1)
  assert.ok(schedule.calls.some(([kind, request]) => kind === 'edit' && request.action === 'delete' && request.id === 'task-duplicate'))
})

test('raw tool schemas respect the DSH JSON Schema subset and expose no unsupported keywords', async (t) => {
  const root = await makeProfile(t)
  const { ctx, tools } = fakeContext()
  plugin.apply(ctx, { profileDir: root, updateEnabled: false })
  const allowed = new Set([
    'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
    'description', 'title', 'default', 'examples',
  ])
  function checkSchema(schema) {
    assert.ok(schema && typeof schema === 'object')
    for (const key of Object.keys(schema)) assert.ok(allowed.has(key), `unsupported schema keyword: ${key}`)
    if (schema.properties) {
      for (const child of Object.values(schema.properties)) checkSchema(child)
      for (const name of schema.required ?? []) assert.ok(name in schema.properties)
    }
    if (schema.items) checkSchema(schema.items)
    if (schema.oneOf) for (const child of schema.oneOf) checkSchema(child)
  }
  for (const definition of tools.values()) {
    assert.equal(typeof definition.execute, 'function')
    assert.equal(typeof definition.isConcurrencySafe, 'function')
    assert.equal(typeof definition.output.render, 'function')
    checkSchema(definition.parameters)
    checkSchema(definition.output.schema)
    const rendered = definition.output.render({}, { text: 'hello' })
    assert.deepEqual(rendered, [{ type: 'text', text: 'hello' }])
  }
  const publish = tools.get('personal_profile_publish')
  assert.equal(publish.isConcurrencySafe(), false)
  assert.equal(tools.get('personal_profile_digest').isConcurrencySafe(), true)
})

test('digest tool executes against the fake host session corpus', async (t) => {
  const root = await makeProfile(t)
  const { sessionQuery } = await sampleSessions()
  const now = Date.UTC(2026, 11, 21, 12, 0)
  const originalNow = Date.now
  Date.now = () => now
  t.after(() => { Date.now = originalNow })
  const { ctx, tools } = fakeContext(sessionQuery)
  plugin.apply(ctx, { profileDir: root, updateEnabled: false })
  const tool = tools.get('personal_profile_digest')
  const value = await tool.execute({}, { agent: fakeAgent('current-not-in-listing'), signal: new AbortController().signal })
  assert.equal(value.date, '2026-12-21')
  assert.equal(value.matchedSessions, 2)
  assert.ok(value.text.includes('TypeScript'))
  const rendered = tool.output.render({}, value)
  assert.equal(rendered[0].text, value.text)
})

test('publish argument validation rejects empty, multiline, and option-like messages', () => {
  assert.deepEqual(plugin.validatePublishArgs({ message: '  memory: 更新偏好  ' }), {
    message: 'memory: 更新偏好',
    noPush: false,
  })
  assert.deepEqual(plugin.validatePublishArgs({ message: 'memory: 更新偏好', no_push: true }), {
    message: 'memory: 更新偏好',
    noPush: true,
  })
  assert.throws(() => plugin.validatePublishArgs({}), /message/)
  assert.throws(() => plugin.validatePublishArgs({ message: '   ' }), /不能为空/)
  assert.throws(() => plugin.validatePublishArgs({ message: 'a\nb' }), /单行/)
  assert.throws(() => plugin.validatePublishArgs({ message: '--no-push' }), /不能以 -/)
  assert.throws(() => plugin.validatePublishArgs({ message: 'x'.repeat(161) }), /过长/)
})

test('publish reports a missing Python executable as a structured failure', async (t) => {
  const root = await makeProfile(t)
  const result = await plugin.runProfileCommand({
    pythonPath: path.join(root, 'no-such-python.exe'),
    profileDir: root,
    message: 'memory: test',
    noPush: true,
    timeoutMs: 5000,
  })
  assert.equal(result.ok, false)
  assert.equal(result.exitCode, -1)
  assert.match(result.text, /无法启动 Python/)
  assert.match(result.text, /pythonPath/)
})

test('publish drives the real profile.py save against an isolated copy of the profile repo', async (t) => {
  // This test never touches the user's profile repository or remote: it copies
  // the repo to a temporary directory and runs the real save command there.
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'dsh-profile-save-test-'))
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  // Copy the whole repo, including .git, to a disposable directory.
  await cp(shippedProfileRepo, tmp, { recursive: true })
  // Force a deterministic test identity.
  execFileSync('git', ['config', 'user.name', 'Profile Test'], { cwd: tmp, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'profile-test@example.invalid'], { cwd: tmp, stdio: 'ignore' })
  execFileSync('git', ['remote', 'remove', 'origin'], { cwd: tmp, stdio: 'ignore' })
  const notes = path.join(tmp, 'memory', 'preferences.md')
  await writeFile(notes, `${await readFile(notes, 'utf8')}\n\n- 临时测试条目：仅用于验证保存链路，之后会随临时副本删除。\n`, 'utf8')
  const normalized = plugin.normalizeConfig({ profileDir: tmp })
  const before = execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: tmp, encoding: 'utf8' }).trim()
  const result = await plugin.runProfileCommand({
    pythonPath: normalized.pythonPath,
    profileDir: tmp,
    message: 'memory: 验证插件保存链路',
    noPush: true,
    timeoutMs: 30000,
  })
  assert.equal(result.ok, true, result.text)
  assert.equal(result.exitCode, 0)
  assert.match(result.text, /隐私扫描通过/)
  assert.match(result.text, /已提交/)
  const after = execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: tmp, encoding: 'utf8' }).trim()
  assert.equal(Number(after), Number(before) + 1)
  const subject = execFileSync('git', ['log', '-1', '--format=%s'], { cwd: tmp, encoding: 'utf8' }).trim()
  assert.equal(subject, 'memory: 验证插件保存链路')
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: tmp, encoding: 'utf8' }).trim(), '')

  // A second save with no edits is a successful no-op, not an empty commit.
  const noop = await plugin.runProfileCommand({
    pythonPath: normalized.pythonPath,
    profileDir: tmp,
    message: 'memory: 不应创建空提交',
    noPush: true,
    timeoutMs: 30000,
  })
  assert.equal(noop.ok, true, noop.text)
  assert.match(noop.text, /没有需要提交的改动/)
  const afterNoop = execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: tmp, encoding: 'utf8' }).trim()
  assert.equal(afterNoop, after)
})
