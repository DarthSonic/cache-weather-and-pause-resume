import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, PromptSubmitInput } from 'claude-code'

import { langOf, strings } from '../hooks/i18n'
import { runSpan } from '../hooks/pause'
import {
  PAUSE_TOOL,
  formatMinutes,
  inFlight,
  isPauseCommand,
  isPersonOrigin,
  isResume,
  pauseRequest,
  pausedMachineNote,
  pausedPersonNote,
  pausingNote,
  pauseToolDescription,
  resumeContext,
  resumeText,
} from '../hooks/pause'

// The button tests read German words: the language is pinned, never the locale of the machine they run on.
const DE = { options: { language: 'de' } }
const EN = { options: { language: 'en' } }
// Keep-warm is on in a new session unless the option says off.
const DE_COLD = { options: { language: 'de', keepWarm: 'off' } }
const PAUSED_PERSON_NOTE = pausedPersonNote('de')
const PAUSED_MACHINE_NOTE = pausedMachineNote('de')
const PAUSING_NOTE = pausingNote('de')

const BAND = {
  plugin: 'cache-weather-and-pause-resume',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

const OWN = { kind: 'plugin', name: 'cache-weather-and-pause-resume', asUser: true }

// What stands for the engine beneath the plugin: prompts are recorded and enter as given.
function engine(on: On): PromptSubmitInput[] {
  const prompts: PromptSubmitInput[] = []
  on('prompt.submit', ($, e) => {
    prompts.push(e)
    return { text: e.text, context: e.context }
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('classic.Stop', () => ({}))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))
  return prompts
}

// The shutdown button asks when first (0.11.0); Claude answers „as soon as possible“ through the tool, whose answer
// holds what the button used to hand over. The answer joins the recorded prompts, where the checks look for it.
const SCHEDULE = 'mcp__cache-weather-and-pause-resume__schedule_shutdown'
async function shutdownSoon(
  $: Engine,
  ui: { press(query: { key: string }): Promise<unknown> },
  prompts?: PromptSubmitInput[],
): Promise<string> {
  await ui.press({ key: 'shutdown' })
  if (prompts !== undefined) expect(prompts.at(-1)?.text).toContain('schedule_shutdown')
  const answer = (await $.tool.call({ tool: SCHEDULE, when: 'now' } as never)) as { result?: string }
  const text = answer.result ?? ''
  prompts?.push({ text } as PromptSubmitInput)
  return text
}

const typed = (text: string): PromptSubmitInput => ({ text, wait: false, origin: { kind: 'composer' } })
const stop = (status?: string, session_id = 'sess-1') => ({
  stop_hook_active: false,
  session_id,
  background_tasks: status === undefined ? [] : [{ id: 'b1', type: 'shell', status, description: 'Suite' }],
})

// The user's disk as the engine reaches it: a map of files, under a home folder the environment names. The home is
// spelled as on Windows; where that is no absolute path (Linux, macOS) the engine puts the working directory in front,
// so the hooks look a path up from the home on, with forward slashes (the mod's own spelling under the home).
const HOME = 'C:\\Users\\test'
const STATE = 'C:/Users/test/.claude/cache-weather-and-pause-resume/state.json'
const fromHome = (path: string): string => {
  const at = path.indexOf(HOME)
  return (at >= 0 ? path.slice(at) : path).replaceAll('\\', '/')
}
function disk(on: On, seed: Record<string, string> = {}, env: Record<string, string> = {}): Record<string, string> {
  const files: Record<string, string> = { ...seed }
  mock.env(on, { USERPROFILE: HOME, ...env })
  on('fs.exists', ($, e) => ({ value: fromHome(e.path) in files }))
  on('fs.read', ($, e) => {
    const text = files[fromHome(e.path)]
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: text }
  })
  on('fs.write', ($, e) => {
    files[fromHome(e.path)] = e.text
    return { value: undefined }
  })
  // A folder lists what the map holds beneath it: the next path segment, a file where nothing follows.
  on('fs.list', ($, e) => {
    const prefix = `${fromHome(e.path)}/`
    const seen = new Map<string, 'file' | 'dir'>()
    for (const path of Object.keys(files)) {
      if (!path.startsWith(prefix)) continue
      const rest = path.slice(prefix.length).split('/')
      const name = rest[0] ?? ''
      seen.set(name, rest.length > 1 ? 'dir' : seen.get(name) ?? 'file')
    }
    if (seen.size === 0) throw new Error(`ENOENT: ${e.path}`)
    return { value: [...seen].map(([name, kind]) => ({ name, kind, size: 0, mtimeMs: 0, isLink: false })) }
  })
  on('classic.SessionStart', () => ({}))
  return files
}

const PROJECTS = 'C:/Users/test/.claude/projects'

describe('the pause words', () => {
  test('resume and pause are read off whole messages, in either language', async () => {
    for (const text of ['weitermachen', 'Weitermachen!', ' weiter ', 'fortsetzen', 'weitermachen, aber erst die Tests']) {
      expect(isResume(text)).toBe(true)
    }
    for (const text of ['continue', 'Resume.', 'go on', 'continue, but run the tests first']) expect(isResume(text)).toBe(true)
    for (const text of ['weiter so, aber pausiere', 'mach das weiter oben', 'pausieren', 'pause']) expect(isResume(text)).toBe(false)
    for (const text of ['pausieren', 'Pause', 'bitte pausieren.', 'pausiere die Sitzung', 'please pause', 'pause now']) {
      expect(isPauseCommand(text)).toBe(true)
    }
    for (const text of ['pausiere die Läufe nicht', 'mach eine Pause im Code', 'weitermachen', 'pause the music in the test']) {
      expect(isPauseCommand(text)).toBe(false)
    }
  })

  test('the request names the threshold and the four steps', async () => {
    const text = pauseRequest(5, 'de')
    expect(text).toContain('länger als 5 Minuten')
    expect(text).toContain('Restlaufzeit')
    expect(text).toContain('neu starten')
    expect(text).toContain('Sichere den aktuellen Stand')
    expect(text).toContain('„weitermachen“')
    expect(pauseRequest(90, 'de')).toContain('länger als 1 h 30 min')
    expect(resumeContext(12, 'de')).toContain('12 Minuten')
    expect(resumeContext(null, 'de')).not.toContain('dauerte')

    const english = pauseRequest(5, 'en')
    expect(english).toContain('longer than 5 minutes')
    expect(english).toContain('remaining time')
    expect(english).toContain('Save the current state')
    expect(english).toContain('"continue"')
    expect(english).not.toMatch(/[äöüß]/)
    expect(resumeContext(12, 'en')).toContain('12 minutes')
    expect(resumeText('de')).toBe('weitermachen')
    expect(resumeText('en')).toBe('continue')
    expect(isResume(resumeText('en'))).toBe(true)
  })

  test('the tool tells Claude when to report a pause and when the work goes on, and the texts name it', async () => {
    const text = pauseToolDescription(5)
    expect(text).toContain('state "paused"')
    expect(text).toContain('state "running"')
    expect(text).toContain('in any words or language')
    expect(text).toContain('longer than 5 minutes')
    expect(pauseRequest(5, 'de')).toContain('pause_state mit state „paused“')
    expect(pauseRequest(5, 'en')).toContain('pause_state with state "paused"')
    expect(pausedPersonNote('de')).toContain('pause_state mit state „running“')
    expect(pausingNote('en')).toContain('pause_state with state "paused"')
  })

  test('the language is read off the option and locales', async () => {
    expect(langOf('de-DE')).toBe('de')
    expect(langOf('de_DE.UTF-8')).toBe('de')
    expect(langOf('German')).toBe('de')
    expect(langOf('deutsch')).toBe('de')
    expect(langOf('en-US')).toBe('en')
    expect(langOf('japanese')).toBe('en')
    expect(langOf('')).toBeNull()
    expect(langOf('auto')).toBeNull()
    expect(langOf(undefined)).toBeNull()
  })

  test('tasks, times and origins', async () => {
    expect(inFlight(undefined)).toBe(0)
    expect(inFlight([{ status: 'running' }, { status: 'pending' }, { status: 'completed' }])).toBe(2)
    expect(formatMinutes(1, 'de')).toBe('1 Minute')
    expect(formatMinutes(1, 'en')).toBe('1 minute')
    expect(strings('de').tasksLeft(2)).toBe(' · 2 Tasks laufen noch')
    expect(strings('en').tasksLeft(1)).toBe(' · 1 task still running')
    expect(isPersonOrigin({ kind: 'composer' })).toBe(true)
    expect(isPersonOrigin({ kind: 'sdk' })).toBe(true)
    expect(isPersonOrigin({ kind: 'task-notification' })).toBe(false)
    expect(isPersonOrigin({ kind: 'scheduled-trigger' })).toBe(false)
    expect(isPersonOrigin({ kind: 'plugin', name: 'cache-weather-and-pause-resume' })).toBe(true)
    expect(isPersonOrigin({ kind: 'plugin', name: 'other' })).toBe(false)
  })
})

describe('the pause button', () => {
  test('pauses an idle session, waits for its tasks, then turns into „Weiter“', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 1_000_000 })
    const session = mock.session(on)
    const prompts = engine(on)

    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...BAND, surface })
      expect(await ui.find({ key: 'pause' })).toBeDefined()
      expect(await ui.find({ key: 'resume' })).toBeUndefined()

      const before = prompts.length
      await ui.press({ key: 'pause' })
      const asked = prompts[before]
      expect(asked?.text).toContain('⏸ Pause-Knopf: Der Mensch bittet dich, die Sitzung zu pausieren.')
      expect(asked?.origin).toEqual(OWN)
      expect(await ui.find({ key: 'pause' })).toBeUndefined()
      expect(await ui.find({ type: 'Text', text: /Pause wird vorbereitet/ })).toBeDefined()
      // „Weiter“ stands ready to call the pause off (0.9.3).
      expect((await ui.find({ key: 'pause-cancel' }))?.props.label).toBe(surface === 'terminal' ? 'Weiter' : '▶︎ Weiter')
      expect(await ui.find({ key: 'compact' })).toBeDefined()

      // Claude stops while a run is still in flight: still pausing, the band counts it.
      await $.classic.Stop(stop('running'))
      expect(await ui.find({ type: 'Text', text: /1 Task läuft noch/ })).toBeDefined()
      expect(await ui.find({ key: 'resume' })).toBeUndefined()

      // Nothing in flight any more: paused.
      await $.classic.Stop(stop())
      expect(await ui.find({ key: 'resume' })).toBeDefined()
      // How long it has been paused stands in the status row (0.9.3), never as „0 min“.
      expect(await ui.find({ type: 'Text', text: /^Pausiert seit < 1 min$/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /Pause wird vorbereitet/ })).toBeUndefined()

      // A question in the pause carries the note; the session stays paused.
      await $.prompt.submit(typed('Wie weit war die Suite?'))
      expect(prompts.at(-1)?.context).toEqual([PAUSED_PERSON_NOTE])
      await $.prompt.submit({ text: 'Task b2 finished', wait: false, origin: { kind: 'task-notification' } })
      expect(prompts.at(-1)?.context).toEqual([PAUSED_MACHINE_NOTE])
      expect(await ui.find({ key: 'resume' })).toBeDefined()

      // „Weiter“: the note goes ahead as a row of its own, then „weitermachen“ as the person's prompt.
      await ui.press({ key: 'resume' })
      expect(prompts.at(-1)?.text).toBe('weitermachen')
      expect(prompts.at(-1)?.origin).toEqual(OWN)
      expect(JSON.stringify(session.appended().at(-1)?.message.content)).toContain('Die Pause ist beendet')
      expect(await ui.find({ key: 'pause' })).toBeDefined()
      await ui.unmount()
    }
  })

  test('in the desktop app each button is its icon with its word; a terminal shows the word', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 1_000_000 })
    mock.session(on)
    const prompts = engine(on)
    const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
    for (const [key, label] of [['sessions', 'Sitzungen'], ['compact', 'Compact'], ['pause', 'Pause'], ['shutdown', 'Shutdown']]) {
      expect((await terminal.find({ key }))?.props.label).toBe(label)
    }
    await terminal.unmount()
    const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
    for (const [key, label] of [['sessions', '⧉ Sitzungen'], ['compact', '⇲ Compact'], ['pause', '⏸︎ Pause'], ['shutdown', '⏻ Shutdown']]) {
      expect((await desktop.find({ key }))?.props.label).toBe(label)
    }
    // Shutdown is not ready yet here: dimmed.
    expect((await desktop.find({ key: 'shutdown' }))?.props.dimColor).toBe(true)
    // Nothing waits hidden for the pointer any more (2026-11-09): a word shown on hover pushed the buttons aside.
    expect(await desktop.find({ key: 'hint-pause-words' })).toBeUndefined()
    expect(await desktop.find({ key: 'hint-pause-group' })).toBeUndefined()
    await desktop.press({ key: 'pause' })
    expect(prompts.at(-1)?.text).toContain('⏸ Pause-Knopf: Der Mensch bittet dich, die Sitzung zu pausieren.')
    expect((await desktop.find({ key: 'pause-cancel' }))?.props.label).toBe('▶︎ Weiter')
    await desktop.unmount()
  })

  test('an approval open at the press is named and asked for; from the press on, new approvals wait for the resume', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 1_000_000 })
    mock.session(on)
    const prompts = engine(on)
    on('classic.PermissionRequest', () => ({}))
    on('classic.Notification', () => ({}))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    const prompt = (tool: string, extra: Record<string, unknown> = {}) =>
      $.classic.PermissionRequest({ session_id: 's1', tool_name: tool, tool_input: {}, ...extra } as never) as Promise<{ decision?: { behavior: string; message?: string } }>
    // Running: a permission prompt goes to the person.
    expect((await prompt('Bash')).decision).toBeUndefined()
    // A permission prompt is on screen as Pause is pressed: a mod cannot cancel it, so the band asks the person to
    // answer it (0.10.2).
    await $.classic.Notification({ notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' } as never)
    await ui.press({ key: 'pause' })
    expect(prompts.at(-1)?.text).toContain('Schritte, die eine Freigabe des Menschen bräuchten, führst du nicht mehr aus')
    expect(await ui.find({ type: 'Text', text: /^Eine Freigabe ist offen, und der Mod kann sie nicht abbrechen: Bitte beantworte sie/ })).toBeDefined()
    // From the press on, a new approval waits for the resume.
    const held = await prompt('Bash')
    expect(held.decision?.behavior).toBe('deny')
    expect(held.decision?.message).toContain('wiederhole ihn nach „weitermachen“')
    // The mod's own tools and questions to the person go their own ways; a subagent's approval waits too (0.11.0), so
    // its prompt keeps no turn from ending.
    expect((await prompt('AskUserQuestion')).decision).toBeUndefined()
    expect((await prompt('mcp__cache-weather-and-pause-resume__pause_state')).decision).toBeUndefined()
    expect((await prompt('Bash', { agent_id: 'a1' })).decision?.behavior).toBe('deny')
    // Paused: the hint goes with the turn, and approvals still wait.
    await $.classic.Stop(stop())
    expect(await ui.find({ key: 'resume' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Eine Freigabe ist offen/ })).toBeUndefined()
    expect((await prompt('Bash')).decision?.behavior).toBe('deny')
    // Resumed: the person answers again.
    await ui.press({ key: 'resume' })
    expect((await prompt('Bash')).decision).toBeUndefined()
    await ui.unmount()
  })

  test('a held prompt is turned away at once, in any mode, before the chain beneath answers', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 1_000_000 })
    mock.session(on)
    engine(on)
    // What beneath answers only once the person has, in the desktop app: a held prompt must not wait for it.
    let asksBeneath = 0
    on('classic.PermissionRequest', () => { asksBeneath++; return {} })
    on('classic.Notification', () => ({}))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    const prompt = () => $.classic.PermissionRequest({ session_id: 's1', tool_name: 'Bash', tool_input: {}, permission_mode: 'auto' } as never) as Promise<{ decision?: { behavior: string; message?: string } }>
    expect((await prompt()).decision).toBeUndefined()
    expect(asksBeneath).toBe(1)
    await ui.press({ key: 'pause' })
    // Turned away with what to do instead; the chain beneath is not asked.
    const held = await prompt()
    expect(held.decision?.behavior).toBe('deny')
    expect(held.decision?.message).toContain('wiederhole ihn nach „weitermachen“')
    expect(asksBeneath).toBe(1)
    await ui.unmount()
  })

  // Local test (2026-11-25): with no task list, the background run in its place; Claude's own words estimate its part.
  test('a run’s span is read off its description: a length, an end, or both', () => {
    const seen = new Date(2026, 10, 25, 10, 47, 0, 0).getTime()
    const at = (h: number, m: number, day = 25) => new Date(2026, 10, day, h, m, 0, 0).getTime()
    expect(runSpan('S4 H1 und H2, zwei Laeufe 12 Welten, ca. 44 min, fertig ca. 11:31', seen)).toEqual({ start: at(10, 47), end: at(11, 31) })
    expect(runSpan('Full suite on SDK 10 (~45 min, fertig ~10:57)', at(10, 20))).toEqual({ start: at(10, 12), end: at(10, 57) })
    expect(runSpan('Suite, ca. 2 h', seen)).toEqual({ start: seen, end: seen + 2 * 3_600_000 })
    expect(runSpan('Volle Suite, fertig gegen 01:53', at(23, 40, 24))).toEqual({ start: at(23, 40, 24), end: at(1, 53) })
    expect(runSpan('Sleep for the pause-mod test', seen)).toBeNull()
  })

  test('with no task list the task row shows the background run, its part estimated from its description', { options: { language: 'de', taskProgress: 'on' } }, async ($, on) => {
    mock.store(on)
    const start = new Date(2026, 10, 25, 10, 0, 0, 0).getTime()
    const clock = mock.clock(on, { now: start })
    const files = disk(on)
    const prompts = engine(on)
    on('tool.call', { tool: 'Bash' }, () => ({ result: 'started', text: 'Command running in background with ID: b9.' }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'r1' })
    const run = (description: string) => ({ ...stop(undefined, 'r1'), background_tasks: [{ id: 'b1', type: 'shell', status: 'running', description }] })
    // Without words for its span: since when it runs, and a "!" that has Claude ask where a rule for estimates goes.
    await $.classic.Stop(run('Sleep for the test'))
    await clock.advance(3 * 60_000)
    expect(await ui.find({ type: 'Text', text: /^⧗ Sleep for the test · seit 3 min$/ })).toBeDefined()
    expect(await ui.find({ key: 'task-estimate' })).toBeDefined()
    // A background subagent's words are short: no "!" for it (live, 2026-11-25).
    await $.classic.Stop({ ...stop(undefined, 'r1'), background_tasks: [{ id: 'a1', type: 'subagent', status: 'running', description: 'Review as code-reviewer' }] })
    expect(await ui.find({ type: 'Text', text: /^⧗ Review as code-reviewer · seit < 1 min$/ })).toBeDefined()
    expect(await ui.find({ key: 'task-estimate' })).toBeUndefined()
    await $.classic.Stop(run('Sleep for the test'))
    await ui.press({ key: 'task-estimate' })
    const asked = JSON.stringify(prompts.at(-1))
    expect(asked).toContain('AskUserQuestion')
    expect(asked).toContain('~/.claude/CLAUDE.md')
    expect(asked).toContain('Fertig-Uhrzeit, z. B. „Testsuite (ca. 20 min, fertig ca. 14:35)“')
    // Asked once here: the "!" stands no more, also after a restart (the state file keeps the folder).
    expect(await ui.find({ key: 'task-estimate' })).toBeUndefined()
    expect(Object.keys(JSON.parse(files[STATE] ?? '{}').estimateRuleAsked ?? {}).length).toBe(1)
    // With words for its span: a bar of the part done by its own estimate.
    await $.classic.Stop(run('Suite, ca. 40 min, fertig ca. 10:43'))
    await clock.advance(10 * 60_000)
    expect(await ui.find({ type: 'Text', text: /^▰▱▱▱▱ ~25 % · Suite, ca\. 40 min, fertig ca\. 10:43$/ })).toBeDefined()
    // Its notice that it ended (handed on as a prompt): the row says so at once, for ten seconds.
    const notice = (words: string, status: string) =>
      `<task-notification>
<task-id>b1</task-id>
<status>${status}</status>
<summary>Background command "${words}" ${status} (exit code 0)</summary>
</task-notification>`
    await $.prompt.submit({ text: notice('Suite, ca. 40 min, fertig ca. 10:43', 'completed'), wait: false, origin: { kind: 'task-notification' } })
    expect(await ui.find({ type: 'Text', text: /^▰▰▰▰▰ 100 % · Suite, ca\. 40 min, fertig ca\. 10:43$/ })).toBeDefined()
    await clock.advance(1_000)
    await $.classic.Stop(run('Sleep for the test'))
    // A notice that wakes an idle session may come as the host's own turn: the notice in its text counts.
    await $.prompt.submit({ text: notice('Sleep for the test', 'completed'), wait: false, origin: { kind: 'sdk' } })
    expect(await ui.find({ type: 'Text', text: /^✓ Sleep for the test · fertig$/ })).toBeDefined()
    await clock.advance(1_000)
    await $.classic.Stop(run('Build'))
    await $.prompt.submit({ text: notice('Build', 'failed'), wait: false, origin: { kind: 'task-notification' } })
    expect(await ui.find({ type: 'Text', text: /^✗ Build · abgebrochen$/ })).toBeDefined()
    // A new run sent to the background shows at once, over the one that ended, not only at the next stop.
    await $.tool.call({ tool: 'Bash', command: 'sleep 10', description: 'Kurzer Lauf', run_in_background: true } as never)
    expect(await ui.find({ type: 'Text', text: /^⧗ Kurzer Lauf · seit < 1 min$/ })).toBeDefined()
    await $.prompt.submit({ text: notice('Kurzer Lauf', 'completed'), wait: false, origin: { kind: 'task-notification' } })
    expect(await ui.find({ type: 'Text', text: /^✓ Kurzer Lauf · fertig$/ })).toBeDefined()
    // Ten seconds on, the end goes (a redraw is asked for: the band otherwise redraws once a minute).
    await clock.advance(9_000)
    expect(await ui.find({ type: 'Text', text: /^✓ Kurzer Lauf · fertig$/ })).toBeDefined()
    await clock.advance(2_000)
    expect(await ui.find({ type: 'Text', text: /Lauf/ })).toBeUndefined()
    // Three sent to the background at once (live, 2026-11-25: two were lost): all counted; as one ends, the next takes
    // its place, whether its span is known or not, and the last one's end shows.
    await Promise.all(
      ['Lauf A1', 'Lauf A2', 'Lauf A3'].map(description =>
        $.tool.call({ tool: 'Bash', command: 'sleep 1', description, run_in_background: true } as never),
      ),
    )
    expect(await ui.find({ type: 'Text', text: /^⧗ Lauf A1 · seit < 1 min · \+2 weitere Läufe$/ })).toBeDefined()
    await $.prompt.submit({ text: notice('Lauf A1', 'completed'), wait: false, origin: { kind: 'task-notification' } })
    expect(await ui.find({ type: 'Text', text: /^⧗ Lauf A2 · seit < 1 min · \+1 weiterer Lauf$/ })).toBeDefined()
    await $.prompt.submit({ text: notice('Lauf A2', 'completed'), wait: false, origin: { kind: 'task-notification' } })
    expect(await ui.find({ type: 'Text', text: /^⧗ Lauf A3 · seit < 1 min$/ })).toBeDefined()
    await $.prompt.submit({ text: notice('Lauf A3', 'completed'), wait: false, origin: { kind: 'task-notification' } })
    expect(await ui.find({ type: 'Text', text: /^✓ Lauf A3 · fertig$/ })).toBeDefined()
    await ui.unmount()
  })

  test('where a run with an estimate was seen, the folder has the rule: no "!" there, also in a later session', { options: { language: 'de', taskProgress: 'on' } }, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: new Date(2026, 10, 25, 17, 48, 0, 0).getTime() })
    const files = disk(on)
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'r2' })
    const run = (description: string) => ({ ...stop(undefined, 'r2'), background_tasks: [{ id: 'b1', type: 'shell', status: 'running', description }] })
    await $.classic.Stop(run('Digest of the career board (~4 min, fertig ~17:52)'))
    await clock.advance(60_000)
    expect(Object.keys(JSON.parse(files[STATE] ?? '{}').estimateSeen ?? {}).length).toBe(1)
    await $.classic.Stop(run('Some run without words for its span'))
    expect(await ui.find({ type: 'Text', text: /^⧗ Some run without words for its span/ })).toBeDefined()
    expect(await ui.find({ key: 'task-estimate' })).toBeUndefined()
    await ui.unmount()
  })

  // The desktop app's own plan tool (live, 2026-11-25): its items are the task list there.
  test('the desktop app’s plan is read as the task list', { options: { language: 'de', taskProgress: 'on' } }, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 9_000_000 })
    disk(on)
    engine(on)
    on('tool.call', { tool: 'mcp__ccd_turn__update_plan' }, () => ({ result: 'ok', text: 'Plan updated.' }))
    on('turn.complete', () => ({ text: '' }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'p1' })
    await $.turn.start({ text: 'weiter', turnId: 't1' })
    const items = [
      { content: 'S5 auswerten', status: 'completed' },
      { content: 'Ergebnis per Dialog vorlegen', status: 'in_progress' },
      { content: 'S6 Ratifizierung', status: 'pending' },
      { content: 'Gate 2, Merge', status: 'pending' },
    ]
    await $.tool.call({ tool: 'mcp__ccd_turn__update_plan', items, scope: 'continuation' } as never)
    expect(await ui.find({ type: 'Text', text: /^▰▱▱▱▱ 1\/4 erledigt · Ergebnis per Dialog vorlegen · seit < 1 min$/ })).toBeDefined()
    // Changed in place (live, 2026-11-26): ticked and begun by number, or moved on by one.
    await $.tool.call({ tool: 'mcp__ccd_turn__update_plan', done: [2], start: 3 } as never)
    expect(await ui.find({ type: 'Text', text: /^▰▰▰▱▱ 2\/4 erledigt · S6 Ratifizierung · seit < 1 min$/ })).toBeDefined()
    await $.tool.call({ tool: 'mcp__ccd_turn__update_plan', advance: true } as never)
    expect(await ui.find({ type: 'Text', text: /^▰▰▰▰▱ 3\/4 erledigt · Gate 2, Merge · seit < 1 min$/ })).toBeDefined()
    await $.tool.call({ tool: 'mcp__ccd_turn__update_plan', items } as never)
    // A background run beside it: a row of its own under the plan; once it ended, the plan stays as Claude keeps it.
    await $.classic.Stop({ ...stop(undefined, 'p1'), background_tasks: [{ id: 'b1', type: 'shell', status: 'running', description: 'Wächter (~2 min)' }] })
    expect(await ui.find({ type: 'Text', text: /^▱▱▱▱▱ ~0 % · Wächter \(~2 min\)$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /1\/4 erledigt/ })).toBeDefined()
    // The turn ends: the desktop app closes its plan then, every item ticked (live, 2026-11-30), and so does the row,
    // for ten seconds; a turn that a notice wakes does not bring the old plan back.
    await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'Erledigt.' } as never)
    expect(await ui.find({ type: 'Text', text: /4\/4 erledigt/ })).toBeDefined()
    await clock.advance(11_000)
    expect(await ui.find({ type: 'Text', text: /erledigt/ })).toBeUndefined()
    await $.turn.start({ text: 'weiter', turnId: 't2' })
    expect(await ui.find({ type: 'Text', text: /erledigt/ })).toBeUndefined()
    // A plan of the new turn shows again; emptied by Claude, its row goes.
    await $.tool.call({ tool: 'mcp__ccd_turn__update_plan', items } as never)
    expect(await ui.find({ type: 'Text', text: /1\/4 erledigt/ })).toBeDefined()
    await $.tool.call({ tool: 'mcp__ccd_turn__update_plan', items: [] } as never)
    expect(await ui.find({ type: 'Text', text: /erledigt/ })).toBeUndefined()
    await ui.unmount()
  })

  // Live in the Traumfabrik (2026-11-30): a background subagent's notice that it ended came queued beside its own
  // message, and the run stood in the row until the next stop. Its loop's end settles it.
  test('a background subagent leaves the run row as its loop ends', { options: { language: 'de', taskProgress: 'on' } }, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 9_000_000 })
    disk(on)
    engine(on)
    let status = 'running'
    // A call on $ is answered beneath as { value }.
    on('agent.list', () => ({ value: [{ id: 'a1', description: 'R2 code review of S6', type: 'general-purpose', status }] }) as never)
    on('turn.complete', () => ({ text: '' }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 's6' })
    await $.classic.Stop({
      ...stop(undefined, 's6'),
      background_tasks: [
        { id: 'a1', type: 'subagent', status: 'running', description: 'R2 code review of S6' },
        { id: 'b1', type: 'shell', status: 'running', description: 'Knob register test' },
      ],
    })
    expect(await ui.find({ type: 'Text', text: /^⧗ R2 code review of S6 · seit < 1 min · \+1 weiterer Lauf$/ })).toBeDefined()
    // Another subagent's loop, or a teammate's turn, ends: the run stays.
    await $.turn.complete({ turnId: 'x1', agentId: 'a9', reason: 'answer', answer: 'Fertig.' } as never)
    expect(await ui.find({ type: 'Text', text: /R2 code review of S6/ })).toBeDefined()
    // Its own loop ends: the run goes, and the next in flight takes its place.
    status = 'completed'
    await $.turn.complete({ turnId: 'r2', agentId: 'a1', reason: 'answer', answer: 'Fertig.' } as never)
    expect(await ui.find({ type: 'Text', text: /R2 code review of S6/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /^⧗ Knob register test · seit < 1 min$/ })).toBeDefined()
    await ui.unmount()
  })

  // Local test (2026-11-25, option taskProgress): Claude's task list as a row under the bar.
  for (const isOn of [true, false]) {
    test(`the task row ${isOn ? 'shows done of total, the task at work and since when' : 'stays off with the option off'}`, { options: { language: 'de', taskProgress: isOn ? 'on' : 'off' } }, async ($, on) => {
      mock.store(on)
      const clock = mock.clock(on, { now: 9_000_000 })
      disk(on)
      engine(on)
      let ids = 0
      on('tool.call', { tool: 'TaskCreate' }, ($, e) => ({ result: { task: { id: String(++ids), subject: (e as { subject: string }).subject } }, text: 'created' }))
      on('tool.call', { tool: 'TaskUpdate' }, ($, e) => ({ result: { success: true, taskId: (e as { taskId: string }).taskId, updatedFields: ['status'] }, text: 'updated' }))
      const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
      await $.classic.SessionStart({ source: 'startup', session_id: 't1' })
      await $.turn.start({ text: 'baue das Feature', turnId: 't1' })
      const row = () => ui.find({ type: 'Text', text: /erledigt/ })
      // The texts hold no sign a pattern reads specially.
      const shows = (text: string) => ui.find({ type: 'Text', text: new RegExp(`^${text}$`) })
      for (const subject of ['Tests schreiben', 'Doku', 'Release']) {
        await $.tool.call({ tool: 'TaskCreate', subject, description: subject, activeForm: `${subject} läuft` } as never)
      }
      await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'in_progress' } as never)
      await clock.advance(4 * 60_000)
      if (!isOn) {
        expect(await row()).toBeUndefined()
        await ui.unmount()
        return
      }
      expect(await shows('▱▱▱▱▱ 0/3 erledigt · Tests schreiben läuft · seit 4 min')).toBeDefined()
      await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'completed' } as never)
      await clock.advance(60_000)
      expect(await shows('▰▰▱▱▱ 1/3 erledigt · als Nächstes: Doku')).toBeDefined()
      await $.tool.call({ tool: 'TaskUpdate', taskId: '3', status: 'deleted' } as never)
      await $.tool.call({ tool: 'TaskUpdate', taskId: '2', status: 'completed' } as never)
      expect(await shows('▰▰▰▰▰ 2/2 erledigt')).toBeDefined()
      // Done: it stands ten seconds, then goes.
      await clock.advance(11_000)
      expect(await row()).toBeUndefined()
      await ui.unmount()
    })
  }

  // Claude Code 2.1.330: the person can collapse the band, and then nothing of it is on screen. The person's choice:
  // the pause (and a shutdown under way or planned) shows in the status line meanwhile, and leaves it once expanded.
  test('a collapsed band says the pause in the status line, and takes it back once expanded', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 9_000_000 })
    disk(on)
    engine(on)
    const statuses: (string | undefined)[] = []
    on('ui.status', ($, e) => {
      statuses.push(e.text)
      return { value: undefined }
    })
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'c1' })
    await $.tool.call({ tool: PAUSE_TOOL, state: 'paused' } as never)
    await clock.advance(60_000)
    expect(statuses).toEqual([])
    await ui.unmount()
    const collapsed = await $.ui.mount({ ...BAND, props: { ...BAND.props, isCollapsed: true }, surface: 'terminal' })
    expect(await collapsed.find({ key: 'resume' })).toBeUndefined()
    await clock.advance(60_000)
    expect(statuses.at(-1)).toBe('Pausiert seit 2 min · Leiste aufklappen für Weiter')
    await collapsed.unmount()
    const expanded = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await expanded.find({ key: 'resume' })).toBeDefined()
    await clock.advance(60_000)
    expect(statuses.at(-1)).toBeUndefined()
    await expanded.unmount()
  })

  test('in a terminal the pause signs are narrow (❚❚, ►), in the desktop app emoji (⏸, ⏳, ▶)', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 1_000_000 })
    mock.session(on)
    engine(on)
    const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await terminal.find({ key: 'pause' }))?.props.label).toBe('Pause')
    await terminal.press({ key: 'pause' })
    expect(await terminal.find({ type: 'Text', text: /^❚❚ Pause wird vorbereitet …$/ })).toBeDefined()
    const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
    expect(await desktop.find({ type: 'Text', text: /^⏳ Pause wird vorbereitet …$/u })).toBeDefined()

    await $.classic.Stop(stop())
    expect((await terminal.find({ key: 'resume' }))?.props.label).toBe('Weiter')
    expect((await desktop.find({ key: 'resume' }))?.props.label).toBe('▶︎ Weiter')
    await terminal.unmount()
    await desktop.unmount()
  })

  test('typed „pausieren“ and „weitermachen“ work like the button', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 5_000_000 })
    const prompts = engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

    await $.prompt.submit(typed('pausieren'))
    expect(prompts.at(-1)?.context?.[0]).toContain('die Sitzung zu pausieren')
    expect(await ui.find({ type: 'Text', text: /Pause wird vorbereitet/ })).toBeDefined()

    await $.prompt.submit(typed('abbrechen, nach der Pause neu starten'))
    expect(prompts.at(-1)?.context).toEqual([PAUSING_NOTE])

    await $.classic.Stop(stop())
    expect(await ui.find({ key: 'resume' })).toBeDefined()

    await $.prompt.submit(typed('Weitermachen'))
    expect(prompts.at(-1)?.context?.[0]).toContain('Die Pause ist beendet')
    expect(await ui.find({ key: 'pause' })).toBeDefined()

    // Running: an ordinary prompt passes untouched, „weitermachen“ too.
    await $.prompt.submit(typed('weitermachen'))
    expect(prompts.at(-1)?.context).toBeUndefined()
    await ui.unmount()
  })

  test('mid-turn the request joins the running turn, and is handed on should the turn end unread', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 9_000_000 })
    const session = mock.session(on)
    const prompts = engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })

    await $.turn.start({ text: 'baue das Feature', turnId: 't1' })
    await ui.press({ key: 'pause' })
    const row = session.appended().at(-1)
    expect(row?.door).toBe('note')
    expect(JSON.stringify(row?.message.content)).toContain('die Sitzung zu pausieren')
    expect(prompts.length).toBe(0)

    // The turn ended before another request: Claude does not stop yet but goes on with the request.
    const stopped = await $.classic.Stop(stop())
    expect(stopped.block).toContain('die Sitzung zu pausieren')
    expect(await ui.find({ key: 'resume' })).toBeUndefined()

    // Claude handled it and stopped: paused.
    const done = await $.classic.Stop({ stop_hook_active: true, background_tasks: [] })
    expect(done.block).toBeUndefined()
    expect(await ui.find({ key: 'resume' })).toBeDefined()
    await ui.unmount()
  })

  test('a subagent’s turn does not count as Claude working: the request goes as a prompt (Claude Code 2.1.299)', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 9_000_000 })
    const session = mock.session(on)
    const prompts = engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })

    await $.turn.start({ text: '', turnId: 'sub-1', agentId: 'agent-1' } as { text: string; turnId: string })
    await ui.press({ key: 'pause' })
    expect(prompts.at(-1)?.text).toContain('die Sitzung zu pausieren')
    expect(session.appended().length).toBe(0)
    await ui.unmount()
  })

  test('mid-turn, a turn interrupted before it read the request hands it to the next prompt whole', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 9_000_000 })
    mock.session(on)
    const prompts = engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

    await $.turn.start({ text: 'baue das Feature', turnId: 't1' })
    await ui.press({ key: 'pause' })
    await $.prompt.submit(typed('und?'))
    expect(prompts.at(-1)?.context?.[0]).toContain('die Sitzung zu pausieren')
    await $.prompt.submit(typed('noch da?'))
    expect(prompts.at(-1)?.context).toEqual([PAUSING_NOTE])
    await ui.unmount()
  })
})

describe('the pause by Claude\'s word', () => {
  test('a pause Claude reports through its tool shows „Weiter“ and is kept; „running“ takes it off', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 9_000_000 })
    const files = disk(on)
    const prompts = engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'w1' })

    // Typed in words the band does not know: Claude pauses, then says so.
    await $.prompt.submit(typed('Lass uns hier Schluss machen für heute, ich muss los.'))
    expect(await ui.find({ key: 'pause' })).toBeDefined()
    const paused = await $.tool.call({ tool: PAUSE_TOOL, state: 'paused' } as never)
    expect(JSON.stringify(paused)).toContain('paused')
    expect(await ui.find({ key: 'resume' })).toBeDefined()
    expect(JSON.parse(files[STATE] ?? '{}').pausedSessions).toEqual({ w1: 9_000_000 })

    // A message in the pause carries the note that names the tool; Claude decides it resumes the work.
    await $.prompt.submit(typed('So, jetzt geht es weiter mit dem Feature.'))
    expect(prompts.at(-1)?.context?.[0]).toContain('pause_state mit state „running“')
    await $.tool.call({ tool: PAUSE_TOOL, state: 'running' } as never)
    expect(await ui.find({ key: 'pause' })).toBeDefined()
    expect(JSON.parse(files[STATE] ?? '{}').pausedSessions).toEqual({})
    await ui.unmount()
  })

  test('a subagent cannot report the pause', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 9_000_000 })
    disk(on)
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await $.tool.call({ tool: PAUSE_TOOL, state: 'paused', agentId: 'agent-1' } as never)
    expect(await ui.find({ key: 'pause' })).toBeDefined()
    await ui.unmount()
  })
})

describe('the shutdown button', () => {
  const PRIVILEGES = 'SeShutdownPrivilege   Herunterfahren des Systems   Deaktiviert'
  // By full path from Windows' own folder (no SystemRoot in the test: the default).
  const WHOAMI = 'C:\\Windows\\System32\\whoami.exe'
  const SHUTDOWN = 'C:\\Windows\\System32\\shutdown.exe'

  // Windows with or without the right to shut down; the commands the mod runs are recorded, none really runs.
  function windows(on: On, privileges = PRIVILEGES): { runs: string[][]; logs: string[] } {
    const runs: string[][] = []
    const logs: string[] = []
    on('process.run', ($, e) => {
      runs.push([...e.argv])
      const stdout = e.argv[0] === WHOAMI ? privileges : ''
      return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    })
    on('ui.log', ($, e) => {
      logs.push(e.text)
      return { value: undefined }
    })
    return { runs, logs }
  }

  test('dimmed where the computer cannot be shut down unattended, and a press says what is missing', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 9_000_000 })
    disk(on, {}, { OS: 'Windows_NT' })
    engine(on)
    const host = windows(on, 'SeChangeNotifyPrivilege   Auslassen der durchsuchenden Überprüfung   Aktiviert')
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'x1' })
    await clock.settle()
    expect((await ui.find({ key: 'shutdown' }))?.props.dimColor).toBe(true)
    await ui.press({ key: 'shutdown' })
    expect(host.logs.at(-1)).toContain('SeShutdownPrivilege')
    expect(await ui.find({ key: 'pause' })).toBeDefined()
    expect(host.runs).toEqual([[WHOAMI, '/priv']])
    await ui.unmount()
  })

  test('pauses first, asks Claude to ask now, counts down 5 minutes, then shuts down', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 9_000_000 })
    disk(on, {}, { OS: 'Windows_NT' })
    const prompts = engine(on)
    const host = windows(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'x2' })
    await clock.settle()
    expect((await ui.find({ key: 'shutdown' }))?.props.dimColor).toBe(false)

    await shutdownSoon($, ui, prompts)
    expect(prompts.at(-1)?.text).toContain('die Sitzung zu pausieren')
    expect(prompts.at(-1)?.text).toContain('⏻ Shutdown-Knopf')
    expect(await ui.find({ type: 'Text', text: /Shutdown wird vorbereitet/ })).toBeDefined()

    await $.classic.Stop(stop(undefined, 'x2'))
    expect(await ui.find({ type: 'Text', text: /^Shutdown in 5:00$/ })).toBeDefined()
    expect(await ui.find({ key: 'shutdown-cancel' })).toBeDefined()
    await clock.advance(235_000)
    expect(await ui.find({ type: 'Text', text: /^Shutdown in 1:05$/ })).toBeDefined()
    await clock.advance(64_000)
    expect(await ui.find({ type: 'Text', text: /^Shutdown in 1 s$/ })).toBeDefined()
    expect(host.runs.some(argv => argv[0] === SHUTDOWN)).toBe(false)
    await clock.advance(1_000)
    expect(host.runs.at(-1)?.slice(0, 3)).toEqual([SHUTDOWN, '/s', '/f'])
    expect(host.logs.at(-1)).toContain('fährt jetzt herunter')
    expect(await ui.find({ type: 'Text', text: /Fährt herunter/ })).toBeDefined()
    await ui.unmount()
  })

  // After a /clear the session can stand without the answer of the check its start made (Claude Code 2.1.317): the
  // module's own flag kept the check from running again, and every press said „wird noch geprüft“ (0.9.0).
  test('a start or a press that finds no answer checks again; a press then goes on', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 9_000_000 })
    disk(on, {}, { OS: 'Windows_NT' })
    const prompts = engine(on)
    const host = windows(on)
    // The next read of the answer finds none, as a session after /clear did.
    let lostReads = 0
    on('state.get', async ($, e, next) => {
      if (lostReads > 0 && e.key === 'shutdownReadiness') {
        lostReads -= 1
        return { value: { value: undefined, version: 0 } }
      }
      return next(e)
    })
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'x5' })
    await clock.settle()
    expect(host.runs).toEqual([[WHOAMI, '/priv']])
    await $.classic.SessionStart({ source: 'compact', session_id: 'x5' })
    await clock.settle()
    expect(host.runs.length).toBe(1)

    lostReads = 1
    await $.classic.SessionStart({ source: 'clear', session_id: 'x6' })
    await clock.settle()
    expect(host.runs.length).toBe(2)
    lostReads = 1
    await shutdownSoon($, ui, prompts)
    expect(host.runs.length).toBe(3)
    expect(prompts.at(-1)?.text).toContain('⏻ Shutdown-Knopf')
    await ui.unmount()
  })

  test('a press after a failed check checks again', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 9_000_000 })
    disk(on, {}, { OS: 'Windows_NT' })
    const prompts = engine(on)
    const runs: string[][] = []
    on('process.run', ($, e) => {
      runs.push([...e.argv])
      if (runs.length === 1) throw new Error('whoami did not start')
      return { value: { exitCode: 0, stdout: PRIVILEGES, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    })
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'x7' })
    await clock.settle()
    expect((await ui.find({ key: 'shutdown' }))?.props.dimColor).toBe(true)
    await shutdownSoon($, ui, prompts)
    expect(runs).toEqual([[WHOAMI, '/priv'], [WHOAMI, '/priv']])
    expect(prompts.at(-1)?.text).toContain('⏻ Shutdown-Knopf')
    expect(await ui.find({ type: 'Text', text: /Shutdown wird vorbereitet/ })).toBeDefined()
    await ui.unmount()
  })

  // Standby and hibernation (0.9.5): the option names the button, and the computer comes back to paused sessions.
  const POWERCFG = 'C:\\Windows\\System32\\powercfg.exe'
  const REG = 'C:\\Windows\\System32\\reg.exe'
  const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  function windowsWith(on: On, answers: Record<string, string>): { runs: string[][]; logs: string[] } {
    const runs: string[][] = []
    const logs: string[] = []
    on('process.run', ($, e) => {
      runs.push([...e.argv])
      const stdout = e.argv[0] === WHOAMI ? PRIVILEGES : (answers[e.argv[0] ?? ''] ?? '')
      return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    })
    on('ui.log', ($, e) => {
      logs.push(e.text)
      return { value: undefined }
    })
    return { runs, logs }
  }

  test('in standby mode the button says Standby, counts down, and the computer comes back to a paused session', { options: { language: 'de', shutdownMode: 'sleep' } }, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 9_000_000 })
    disk(on, {}, { OS: 'Windows_NT' })
    const prompts = engine(on)
    const host = windowsWith(on, { [POWERCFG]: 'Verfügbar:\r\n    Standby (S3)\r\n\r\n' })
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 's1' })
    await clock.settle()
    expect(host.runs).toEqual([[WHOAMI, '/priv'], [POWERCFG, '/a']])
    const button = await ui.find({ key: 'shutdown' })
    expect(button?.props.label).toBe('⏾ Standby')
    expect(button?.props.dimColor).toBe(false)

    await shutdownSoon($, ui, prompts)
    expect(prompts.at(-1)?.text).toContain('⏾ Standby-Knopf')
    expect(prompts.at(-1)?.text).toContain('den Rechner in den Standby schicken')
    expect(await ui.find({ type: 'Text', text: /Standby wird vorbereitet/ })).toBeDefined()
    await $.classic.Stop(stop(undefined, 's1'))
    expect(await ui.find({ type: 'Text', text: /^Standby in 5:00$/ })).toBeDefined()
    await clock.advance(300_000)
    const sleep = host.runs.at(-1) ?? []
    expect(sleep.slice(0, 2)).toEqual([POWERSHELL, '-NoProfile'])
    expect(host.logs.at(-1)).toContain('geht jetzt in den Standby')
    // Awake again: the session is still paused, nothing counts down.
    expect(await ui.find({ key: 'resume' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Standby in|Geht in den Standby/ })).toBeUndefined()
    await ui.unmount()
  })

  test('hibernation turned off in Windows leaves the button dimmed, and a press says how to turn it on', { options: { language: 'de', shutdownMode: 'hibernate' } }, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 9_000_000 })
    disk(on, {}, { OS: 'Windows_NT' })
    engine(on)
    const host = windowsWith(on, { [REG]: '    HibernateEnabled    REG_DWORD    0x0\r\n' })
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'h1' })
    await clock.settle()
    const button = await ui.find({ key: 'shutdown' })
    expect(button?.props.label).toBe('❄︎ Ruhezustand')
    expect(button?.props.dimColor).toBe(true)
    await ui.press({ key: 'shutdown' })
    expect(host.logs.at(-1)).toContain('powercfg /hibernate on')
    expect(await ui.find({ key: 'pause' })).toBeDefined()
    await ui.unmount()
  })

  // The option changed while the session ran (2026-11-09): the answer held was checked for shutting down. The press must
  // check the mode now chosen, not pause on an answer that would have run `shutdown /s /f`.
  test('an answer checked for another mode counts for nothing: the press checks again', { options: { language: 'de', shutdownMode: 'hibernate' } }, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 9_000_000 })
    disk(on, {}, { OS: 'Windows_NT' })
    const prompts = engine(on)
    const host = windowsWith(on, { [REG]: '    HibernateEnabled    REG_DWORD    0x0\r\n' })
    // The next read of the answer finds the one a session held before the option changed: ready to shut down.
    let staleReads = 0
    on('state.get', async ($, e, next) => {
      if (staleReads > 0 && e.key === 'shutdownReadiness') {
        staleReads -= 1
        return { value: { value: { isReady: true, os: 'windows', command: [SHUTDOWN, '/s', '/f'] }, version: 1 } }
      }
      return next(e)
    })
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'm1' })
    await clock.settle()
    const before = prompts.length
    staleReads = 1
    await ui.press({ key: 'shutdown' })
    expect(prompts.length).toBe(before)
    expect(host.logs.at(-1)).toContain('powercfg /hibernate on')
    expect(host.runs.filter(argv => argv[0] === REG).length).toBe(2)
    expect(host.runs.some(argv => argv[0] === SHUTDOWN)).toBe(false)
    expect(await ui.find({ key: 'pause' })).toBeDefined()
    await ui.unmount()
  })

  // The last chance to cancel, through Claude Code's own notification channel (0.9.4); the option turns it off.
  for (const [name, options, expected] of [
    ['the countdown raises one notification', DE, 1],
    ['… and none with the option off', { options: { language: 'de', notifications: 'off' } }, 0],
  ] as const) {
    test(name, options, async ($, on) => {
      mock.store(on)
      const clock = mock.clock(on, { now: 9_000_000 })
      disk(on, {}, { OS: 'Windows_NT' })
      engine(on)
      windows(on)
      const notes: { text: string; title?: string }[] = []
      on('ui.notify', ($, e) => {
        notes.push({ text: e.text, title: e.title })
        return { value: { isSent: true, channel: 'kitty' } }
      })
      const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
      await $.classic.SessionStart({ source: 'startup', session_id: 'n1' })
      await clock.settle()
      await shutdownSoon($, ui)
      expect(notes).toEqual([])
      await $.classic.Stop(stop(undefined, 'n1'))
      await clock.advance(1_000)
      expect(notes.length).toBe(expected)
      if (expected === 1) {
        expect(notes[0]?.title).toBe('Shutdown in 5 min')
        expect(notes[0]?.text).toContain('fährt gleich herunter')
      }
      await ui.press({ key: 'shutdown-cancel' })
      await ui.unmount()
    })
  }

  test('the cancel button stops the countdown; the session stays paused', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 9_000_000 })
    disk(on, {}, { OS: 'Windows_NT' })
    engine(on)
    const host = windows(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'x3' })
    await clock.settle()
    await shutdownSoon($, ui)
    await $.classic.Stop(stop(undefined, 'x3'))
    await ui.press({ key: 'shutdown-cancel' })
    await clock.advance(120_000)
    expect(host.runs.some(argv => argv[0] === SHUTDOWN)).toBe(false)
    expect(await ui.find({ key: 'resume' })).toBeDefined()
    await ui.unmount()
  })

  test('picking the work back up drops the shutdown that was asked for', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 9_000_000 })
    disk(on, {}, { OS: 'Windows_NT' })
    engine(on)
    const host = windows(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'x4' })
    await clock.settle()
    await shutdownSoon($, ui)
    await $.prompt.submit(typed('weitermachen'))
    await $.classic.Stop(stop(undefined, 'x4'))
    await clock.advance(120_000)
    expect(host.runs.some(argv => argv[0] === SHUTDOWN)).toBe(false)
    expect(await ui.find({ key: 'pause' })).toBeDefined()
    await ui.unmount()
  })

  // A shutdown at a time (0.11.0): the button asks when, a plan in the state file holds questions and approvals,
  // reminds a session at work half an hour before, fires at its time (never earlier) and counts down a minute.
  const REQUEST = 'C:/Users/test/.claude/cache-weather-and-pause-resume/request.json'
  const SLOW_DE = { ...DE, timeoutMs: 30_000 }
  const local = (day: number, hours: number, minutes: number) => new Date(2026, 10, day, hours, minutes, 0, 0).getTime()
  const permissionPrompt = ($: Engine) =>
    $.classic.PermissionRequest({ session_id: 'p1', tool_name: 'Bash', tool_input: {} } as never) as Promise<{ decision?: { behavior: string; message?: string } }>

  test('the button asks when; a plan holds questions and approvals, reminds, fires at its time and counts down a minute', SLOW_DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: local(11, 23, 0) })
    const files = disk(on, {}, { OS: 'Windows_NT' })
    const prompts = engine(on)
    const session = mock.session(on)
    const host = windows(on)
    on('classic.PermissionRequest', () => ({}))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'p1' } as never)
    await clock.settle()

    await ui.press({ key: 'shutdown' })
    expect(prompts.at(-1)?.text).toContain('Frag ihn jetzt in einem Dialog (AskUserQuestion), wann')
    expect(await ui.find({ type: 'Text', text: /^Shutdown: Claude fragt, wann …$/ })).toBeDefined()
    // The person answered 01:00: a plan, not a pause.
    const answer = (await $.tool.call({ tool: SCHEDULE, when: 'later', at: '01:00' } as never)) as { result?: string }
    expect(answer.result).toContain('the mod will shut the computer down at 01:00 (in 2 h), not earlier')
    expect(JSON.parse(files[STATE] ?? '{}').shutdownPlan.at).toBe(local(12, 1, 0))
    expect(await ui.find({ type: 'Text', text: /^Shutdown um 01:00 geplant$/ })).toBeDefined()
    expect(await ui.find({ key: 'plan-cancel' })).toBeDefined()
    expect(await ui.find({ key: 'pause' })).toBeDefined()

    // From the plan on: no question, and no permission prompt; what Claude Code settles itself goes on.
    const question = (await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as never)) as { deny?: string }
    expect(question.deny).toContain('Für 01:00 ist ein Shutdown geplant: Stell jetzt keine Frage')
    const held = await permissionPrompt($)
    expect(held.decision?.behavior).toBe('deny')
    expect(held.decision?.message).toContain('hol ihn nach dem Neustart nach')
    await $.classic.Stop(stop(undefined, 'p1'))

    // Half an hour before, a session at work is reminded once; nothing runs before the time.
    await $.turn.start({ text: 'weiter', turnId: 't1' })
    await clock.advance(local(12, 0, 30) - local(11, 23, 0) + 15_000)
    const reminded = session.appended().filter(row => JSON.stringify(row.message.content).includes('Erinnerung: In 30 Minuten, um 01:00'))
    expect(reminded.length).toBe(1)
    await $.classic.Stop(stop(undefined, 'p1'))
    await clock.advance(29 * 60_000)
    expect(host.runs.some(argv => argv[0] === SHUTDOWN)).toBe(false)

    // At 01:00 the idle session pauses, nothing else is at work: a minute's countdown, then the command.
    await clock.advance(60_000)
    // Paused, as the button's pause is: after the restart the session shows „Weiter“.
    expect(typeof JSON.parse(files[STATE] ?? '{}').pausedSessions?.p1).toBe('number')
    expect(await ui.find({ key: 'shutdown-cancel' })).toBeDefined()
    expect(JSON.parse(files[REQUEST] ?? '{}').scheduledFor).toBe(local(12, 1, 0))
    expect(await ui.find({ type: 'Text', text: /^Shutdown in (1:00|\d\d s)$/ })).toBeDefined()
    expect(host.runs.some(argv => argv[0] === SHUTDOWN)).toBe(false)
    await clock.advance(60_000)
    expect(host.runs.at(-1)?.slice(0, 3)).toEqual([SHUTDOWN, '/s', '/f'])
    await ui.unmount()
  })

  test('the cancel button takes the plan off in every session', SLOW_DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: local(11, 23, 0) })
    const files = disk(on, {}, { OS: 'Windows_NT' })
    engine(on)
    windows(on)
    on('ui.toast', () => ({ value: undefined }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'p2' })
    await clock.settle()
    await $.tool.call({ tool: SCHEDULE, when: 'later', inMinutes: 90 } as never)
    expect(await ui.find({ type: 'Text', text: /^Shutdown um 00:30 geplant$/ })).toBeDefined()
    await ui.press({ key: 'plan-cancel' })
    expect(JSON.parse(files[STATE] ?? '{}').shutdownPlan ?? null).toBeNull()
    expect(await ui.find({ type: 'Text', text: /geplant/ })).toBeUndefined()
    expect(await ui.find({ key: 'shutdown' })).toBeDefined()
    await ui.unmount()
  })

  // Live, 0.11.0: a session told of the plan waited for its background run as the cancel was pressed in its own band,
  // heard nothing, and ended its work for a restart that never came.
  test('a session told of a plan hears its cancel with its next turn, also when pressed in its own band', SLOW_DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: local(11, 23, 0) })
    const plan = { id: 'other-1', at: local(12, 2, 30), mode: 'shutdown', by: 'other', byFolder: 'Werkstatt', createdAt: local(11, 22, 57) }
    disk(on, { [STATE]: JSON.stringify({ shutdownPlan: plan }) }, { OS: 'Windows_NT' })
    const session = mock.session(on)
    const prompts = engine(on)
    windows(on)
    on('ui.toast', () => ({ value: undefined }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'p6' })
    const said = (text: string) =>
      [...session.appended().map(row => JSON.stringify(row.message.content)), ...prompts.map(p => JSON.stringify(p))].filter(t => t.includes(text)).length
    // At work: told of the plan once.
    await $.turn.start({ text: 'weiter', turnId: 't1' })
    await clock.advance(16_000)
    expect(said('Geplant (in der Sitzung Werkstatt): Um 02:30')).toBe(1)
    // Its turn ended; the cancel is pressed in its own band: nothing wakes it now.
    await $.classic.Stop(stop(undefined, 'p6'))
    await ui.press({ key: 'plan-cancel' })
    await clock.advance(16_000)
    expect(said('Der geplante Shutdown ist abgebrochen')).toBe(0)
    // Its next turn (a task's notice) hears it, once.
    await $.turn.start({ text: '', turnId: 't2' })
    expect(said('Der geplante Shutdown ist abgebrochen')).toBe(1)
    await clock.advance(16_000)
    await $.turn.start({ text: '', turnId: 't3' })
    expect(said('Der geplante Shutdown ist abgebrochen')).toBe(1)
    await ui.unmount()
  })

  test('from a minute before its time a plan is looked at every second, so it fires on the second', SLOW_DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: local(11, 23, 23) + 7_000 })
    const files = disk(on, {}, { OS: 'Windows_NT' })
    engine(on)
    windows(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'p8' })
    await clock.settle()
    await $.tool.call({ tool: SCHEDULE, when: 'later', inMinutes: 5 } as never)
    // On the next full minute: 23:28:07 → 23:29:00.
    expect(JSON.parse(files[STATE] ?? '{}').shutdownPlan.at).toBe(local(11, 23, 29))
    await clock.advance(local(11, 23, 29) - (local(11, 23, 23) + 7_000) - 1_000)
    expect(files[REQUEST]).toBeUndefined()
    await clock.advance(2_000)
    expect(JSON.parse(files[REQUEST] ?? '{}')).toMatchObject({ kind: 'shutdown', scheduledFor: local(11, 23, 29) })
    await ui.unmount()
  })

  // Live, 0.11.0: the person typed "Shutdown abbrechen" into a session, whose Claude had no way to do it.
  test('Claude cancels a plan on the person’s word, as Cancel in the band does', SLOW_DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: local(11, 23, 0) })
    const files = disk(on, {}, { OS: 'Windows_NT' })
    engine(on)
    windows(on)
    on('ui.toast', () => ({ value: undefined }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'p10' })
    await clock.settle()
    await $.tool.call({ tool: SCHEDULE, when: 'later', inMinutes: 30 } as never)
    await clock.advance(1_000)
    const answer = await $.tool.call({ tool: SCHEDULE, when: 'cancel' } as never)
    expect(JSON.stringify(answer)).toContain('Cancelled: nothing happens at 23:30')
    expect(JSON.parse(files[STATE] ?? '{}').shutdownPlan ?? null).toBeNull()
    expect(await ui.find({ key: 'plan-cancel' })).toBeUndefined()
    expect(JSON.stringify(await $.tool.call({ tool: SCHEDULE, when: 'cancel' } as never))).toContain('Nothing to cancel')
    await ui.unmount()
  })

  test('"in a minute" stays a plan, on the full minute after next', SLOW_DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: local(11, 23, 23) + 30_000 })
    const files = disk(on, {}, { OS: 'Windows_NT' })
    engine(on)
    windows(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'p9' })
    await clock.settle()
    const answer = await $.tool.call({ tool: SCHEDULE, when: 'later', inMinutes: 1 } as never)
    expect(JSON.stringify(answer)).toContain('at 23:25')
    expect(JSON.parse(files[STATE] ?? '{}').shutdownPlan.at).toBe(local(11, 23, 25))
    expect(files[REQUEST]).toBeUndefined()
    await ui.unmount()
  })

  test('a plan whose time passed with no session to fire it lapses', SLOW_DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: local(12, 8, 0) })
    const plan = { id: 'gone-1', at: local(12, 2, 30), mode: 'shutdown', by: 'gone', byFolder: 'Traumfabrik', createdAt: local(11, 22, 57) }
    const files = disk(on, { [STATE]: JSON.stringify({ shutdownPlan: plan }) }, { OS: 'Windows_NT' })
    engine(on)
    const host = windows(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'p3' })
    await clock.advance(16_000)
    expect(JSON.parse(files[STATE] ?? '{}').shutdownPlan ?? null).toBeNull()
    expect(host.logs.some(line => line.includes('Der für 02:30 geplante Shutdown ist verfallen'))).toBe(true)
    expect(host.runs.some(argv => argv[0] === SHUTDOWN)).toBe(false)
    await ui.unmount()
  })

  test('with the planner gone, another session takes the plan over and fires it', SLOW_DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: local(12, 2, 31) })
    const plan = { id: 'gone-2', at: local(12, 2, 30), mode: 'shutdown', by: 'gone', byFolder: 'Traumfabrik', createdAt: local(11, 22, 57) }
    const files = disk(on, { [STATE]: JSON.stringify({ shutdownPlan: plan }) }, { OS: 'Windows_NT' })
    engine(on)
    const host = windows(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'p4' })
    await clock.advance(16_000)
    // Claimed first, fired at the next tick should the claim have held.
    expect(JSON.parse(files[STATE] ?? '{}').shutdownPlan.firedBy).toBe('p4')
    await clock.advance(15_000)
    expect(JSON.parse(files[REQUEST] ?? '{}').state).toBe('countdown')
    expect(await ui.find({ key: 'shutdown-cancel' })).toBeDefined()
    await clock.advance(60_000)
    expect(host.runs.at(-1)?.slice(0, 3)).toEqual([SHUTDOWN, '/s', '/f'])
    // Still running two minutes later (someone ran shutdown /a): the band leaves "shutting down", the pause stays.
    await clock.advance(135_000)
    expect(await ui.find({ key: 'resume' })).toBeDefined()
    expect(await ui.find({ key: 'shutdown-cancel' })).toBeUndefined()
    await ui.unmount()
  })

  for (const askedAfter of [20_000, 59_000]) {
    test(`a shutdown cancelled in another band never runs, also when asked ${askedAfter / 1000} s into the countdown`, SLOW_DE, async ($, on) => {
      mock.store(on)
      const clock = mock.clock(on, { now: local(12, 2, 31) })
      const plan = { id: `gone-${askedAfter}`, at: local(12, 2, 30), mode: 'shutdown', by: 'gone', byFolder: 'Traumfabrik', createdAt: local(11, 22, 57) }
      const files = disk(on, { [STATE]: JSON.stringify({ shutdownPlan: plan }) }, { OS: 'Windows_NT' })
      engine(on)
      const host = windows(on)
      on('ui.toast', () => ({ value: undefined }))
      const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
      await $.classic.SessionStart({ source: 'startup', session_id: 'p5' })
      await clock.advance(31_000)
      const request = JSON.parse(files[REQUEST] ?? '{}')
      expect(request.state).toBe('countdown')
      // The person presses Cancel in another session's band: it marks the request in the state file.
      await clock.advance(askedAfter - 16_000)
      const now = JSON.parse(files[STATE] ?? '{}')
      files[STATE] = JSON.stringify({ ...now, shutdownCancel: { requestId: request.id, at: local(12, 2, 31) + askedAfter } })
      await clock.advance(90_000)
      expect(JSON.parse(files[REQUEST] ?? '{}').state).toBe('cancelled')
      expect(host.runs.some(argv => argv[0] === SHUTDOWN)).toBe(false)
      expect(await ui.find({ key: 'resume' })).toBeDefined()
      await ui.unmount()
    })
  }

  test('the plan’s cancel button leaves a plan that fired meanwhile to the shutdown under way', SLOW_DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: local(11, 23, 0) })
    const files = disk(on, {}, { OS: 'Windows_NT' })
    engine(on)
    const host = windows(on)
    on('ui.toast', () => ({ value: undefined }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'p6' })
    await clock.settle()
    await $.tool.call({ tool: SCHEDULE, when: 'later', inMinutes: 5 } as never)
    // Past the write's second look (a quarter second), which would write the plan again over a change made meanwhile.
    await clock.advance(1_000)
    // Fired in the state file (as another session that took it over writes it) before this band looked again.
    const now = JSON.parse(files[STATE] ?? '{}')
    files[STATE] = JSON.stringify({ ...now, shutdownPlan: { ...now.shutdownPlan, firedBy: 'p6', firedAt: local(11, 28, 0) } })
    await ui.press({ key: 'plan-cancel' })
    // The fired plan stays (it is no longer the plan's to cancel), and no note says a plan was called off.
    expect(JSON.parse(files[STATE] ?? '{}').shutdownPlan.firedAt).toBe(local(11, 28, 0))
    await clock.advance(10 * 60_000)
    expect(host.runs.filter(argv => argv[0] === SHUTDOWN)).toEqual([])
    await ui.unmount()
  })

  test('a shell command that powers the computer off is turned away with the tool to use; other commands run', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 9_000_000 })
    disk(on)
    engine(on)
    on('tool.call', { tool: ['Bash', 'PowerShell'] }, () => ({ result: 'ran' }))
    const tonight =
      '$target = Get-Date -Year 2026 -Month 11 -Day 12 -Hour 2 -Minute 30 -Second 0; $secs = [int][math]::Floor(($target - (Get-Date)).TotalSeconds); shutdown /s /t $secs /c "Geplantes Herunterfahren um 02:30"'
    const refused = (await $.tool.call({ tool: 'PowerShell', command: tonight } as never)) as { deny?: string }
    expect(refused.deny).toContain('Ruf das Werkzeug schedule_shutdown auf')
    const grep = (await $.tool.call({ tool: 'Bash', command: 'grep -n "shutdown /s" hooks/register.tsx' } as never)) as { result?: string }
    expect(grep.result).toBe('ran')
  })
})

// The person's wish (2026-12-06): Compact says when a press would do nothing, and does nothing then.
describe('the compact button', () => {
  // What stands for Claude Code beneath a compaction: the figures it reads afterwards, and the summary's log lines.
  function compactWorld(on: On): string[] {
    const toasts: string[] = []
    on('ui.toast', ($, e) => {
      toasts.push(e.text)
      return { value: undefined }
    })
    on('ui.log', () => ({ value: undefined }))
    on('turn.complete', () => ({ text: '' }))
    on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000, percent: 5, tokens: 10_000 }, rateLimits: [] } }))
    return toasts
  }
  const CONVERSATION = [{ role: 'user', text: 'Bau das Feature.', toolUses: [] }] as never
  const SUMMARY = [{ role: 'user', text: 'Zusammenfassung: das Feature ist gebaut.', toolUses: [] }] as never
  const COMPACTED = { messages: SUMMARY, tokensBefore: 100_000, tokensAfter: 10_000 }

  test('after a compaction or /clear it reads „Compact ✓“ until a turn ran, and a press only says why', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 1_000_000 })
    mock.session(on)
    disk(on)
    engine(on)
    const toasts = compactWorld(on)
    let compactions = 0
    on('session.compact', () => {
      compactions += 1
      return COMPACTED
    })
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ key: 'compact' }))?.props.label).toBe('Compact')
    await $.session.compact({ trigger: 'manual', messages: CONVERSATION })
    expect(compactions).toBe(1)
    expect((await ui.find({ key: 'compact' }))?.props.label).toBe('Compact ✓')
    expect((await ui.find({ key: 'compact' }))?.props.dimColor).toBe(true)
    // A press now compacts nothing and says why.
    await ui.press({ key: 'compact' })
    expect(compactions).toBe(1)
    expect(toasts.at(-1)).toBe('Compact bringt gerade nichts: Seit dem letzten Compact oder /clear ist noch kein Zug gelaufen')
    // A turn of the main conversation ran, an interrupted one too: Compact has something to do again. A subagent's
    // turn is no turn of the conversation.
    await $.turn.complete({ turnId: 'a1', agentId: 'x1', reason: 'answer', answer: 'Fertig.' } as never)
    expect((await ui.find({ key: 'compact' }))?.props.label).toBe('Compact ✓')
    await $.turn.start({ text: 'weiter', turnId: 't1' })
    await $.turn.complete({ turnId: 't1', reason: 'aborted', answer: '', isAborted: true } as never)
    expect((await ui.find({ key: 'compact' }))?.props.label).toBe('Compact')
    expect((await ui.find({ key: 'compact' }))?.props.dimColor).toBeUndefined()
    // /clear leaves an empty conversation: nothing to compact either.
    await $.classic.SessionStart({ source: 'clear', session_id: 's2' })
    expect((await ui.find({ key: 'compact' }))?.props.label).toBe('Compact ✓')
    await ui.unmount()
  })

  test('a typed /compact or auto-compact reads „Compact …“ while it runs; a skipped one leaves the button free', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 1_000_000 })
    mock.session(on)
    engine(on)
    const toasts = compactWorld(on)
    let release = (): void => undefined
    let arrived = (): void => undefined
    // Resolves once a compaction reached Claude Code beneath the mod, which marked it before.
    const arriving = () =>
      new Promise<void>(resolve => {
        arrived = resolve
      })
    let isSkipped = false
    on('session.compact', async () => {
      arrived()
      await new Promise<void>(resolve => {
        release = resolve
      })
      return isSkipped ? { skip: 'Nicht genug Nachrichten' } : COMPACTED
    })
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    let reached = arriving()
    const running = $.session.compact({ trigger: 'auto', messages: CONVERSATION })
    await reached
    expect((await ui.find({ key: 'compact' }))?.props.label).toBe('Compact …')
    await ui.press({ key: 'compact' })
    expect(toasts.at(-1)).toBe('Compact läuft gerade')
    release()
    await running
    expect((await ui.find({ key: 'compact' }))?.props.label).toBe('Compact ✓')
    // A turn ran; a compaction Claude Code skips leaves the button free.
    await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'Fertig.' } as never)
    isSkipped = true
    reached = arriving()
    const skipped = $.session.compact({ trigger: 'manual', messages: CONVERSATION })
    await reached
    release()
    await skipped
    expect((await ui.find({ key: 'compact' }))?.props.label).toBe('Compact')
    await ui.unmount()
  })

  test('in the desktop app a queued /compact reads „Compact eingereiht“ until it starts; one that never starts lets go', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    mock.session(on)
    engine(on)
    const toasts = compactWorld(on)
    const commands: string[] = []
    on('command.run', ($, e) => {
      commands.push(e.command)
      return {}
    })
    on('session.compact', () => COMPACTED)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop', props: { ...BAND.props, isWorking: true } })
    // Claude works: the press queues /compact once; a second press says so and queues nothing more.
    await ui.press({ key: 'compact' })
    await ui.press({ key: 'compact' })
    expect(commands).toEqual(['compact'])
    expect(toasts.at(-1)).toBe('/compact ist schon eingereiht und startet, sobald Claude fertig ist')
    expect((await ui.find({ key: 'compact' }))?.props.label).toBe('⇲ Compact eingereiht')
    expect((await ui.find({ key: 'compact' }))?.props.dimColor).toBe(true)
    // The turn ends and the queued /compact runs.
    await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'Fertig.' } as never)
    expect((await ui.find({ key: 'compact' }))?.props.label).toBe('⇲ Compact eingereiht')
    await $.session.compact({ trigger: 'manual', messages: CONVERSATION })
    expect((await ui.find({ key: 'compact' }))?.props.label).toBe('⇲ Compact ✓')
    // A turn ran; the next queued /compact is taken out of the queue by the person: half a minute after the turn's
    // end the mark goes.
    await $.turn.complete({ turnId: 't2', reason: 'answer', answer: 'Fertig.' } as never)
    await ui.press({ key: 'compact' })
    expect(commands).toEqual(['compact', 'compact'])
    await $.turn.complete({ turnId: 't3', reason: 'answer', answer: 'Fertig.' } as never)
    await clock.advance(20_000)
    expect((await ui.find({ key: 'compact' }))?.props.label).toBe('⇲ Compact eingereiht')
    await clock.advance(11_000)
    expect((await ui.find({ key: 'compact' }))?.props.label).toBe('⇲ Compact')
    await ui.unmount()
  })
})

describe('the pause across a restart', () => {
  test('a pause is kept on disk under the session id, and „Weiter“ takes it off', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 2_000_000 })
    mock.session(on)
    const files = disk(on)
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

    await ui.press({ key: 'pause' })
    await $.classic.Stop(stop(undefined, 'sess-1'))
    expect(await ui.find({ key: 'resume' })).toBeDefined()
    expect(JSON.parse(files[STATE] ?? '{}').pausedSessions).toEqual({ 'sess-1': 2_000_000 })

    await ui.press({ key: 'resume' })
    expect(JSON.parse(files[STATE] ?? '{}').pausedSessions).toEqual({})
    await ui.unmount()
  })

  test('a session that comes back while paused shows „Weiter“, another one „Pause“', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 9_000_000 })
    disk(on, { [STATE]: JSON.stringify({ pausedSessions: { 'sess-2': 3_000_000 } }) })
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

    await $.classic.SessionStart({ source: 'startup', session_id: 'sess-other' })
    expect(await ui.find({ key: 'pause' })).toBeDefined()

    await $.classic.SessionStart({ source: 'resume', session_id: 'sess-2' })
    expect(await ui.find({ key: 'resume' })).toBeDefined()
    await ui.unmount()
  })

  test('remembered pauses of deleted sessions are dropped a little after the start, the rest stays', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 9_000_000 })
    const paused = { alive: 1_000_000, gone: 2_000_000, current: 3_000_000 }
    const files = disk(on, {
      [STATE]: JSON.stringify({ pausedSessions: paused, ttlMinutes: 60 }),
      [`${PROJECTS}/C--repo/alive.jsonl`]: '{}',
      [`${PROJECTS}/C--other/unrelated.jsonl`]: '{}',
    })
    engine(on)

    // The session that starts has no transcript yet; it is kept all the same.
    await $.classic.SessionStart({ source: 'resume', session_id: 'current' })
    expect(JSON.parse(files[STATE] ?? '{}').pausedSessions).toEqual(paused)
    await clock.advance(10_000)
    const after = JSON.parse(files[STATE] ?? '{}')
    expect(after.pausedSessions).toEqual({ alive: 1_000_000, current: 3_000_000 })
    expect(after.ttlMinutes).toBe(60)
  })

  test('an unreadable projects folder drops nothing', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: 9_000_000 })
    const paused = { a: 1_000_000, b: 2_000_000 }
    const files = disk(on, { [STATE]: JSON.stringify({ pausedSessions: paused }) })
    engine(on)

    await $.classic.SessionStart({ source: 'startup', session_id: 'c' })
    await clock.advance(10_000)
    expect(JSON.parse(files[STATE] ?? '{}').pausedSessions).toEqual(paused)
  })

  test('a resumed session counts the cache down from its last response, read off the start', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 10_000_000 })
    disk(on)
    engine(on)
    on('classic.PostModelSwitch', () => ({}))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

    await $.classic.SessionStart({ source: 'resume', session_id: 'sess-3', seconds_since_last_response: 120 })
    await $.classic.PostModelSwitch({ cache_ttl: '1h' } as never)
    expect(await ui.find({ type: 'Text', text: /^Cache noch 58 min/ })).toBeDefined()
    await ui.unmount()
  })
})

// Pause and shutdown across sessions (0.9.4): each session's sign of life in the state file, and the request one
// session writes for all of them. The other sessions stand in the state file as their signs of life.
describe('pause and shutdown across sessions', () => {
  const T0 = 20_000_000
  const REQUEST = 'C:/Users/test/.claude/cache-weather-and-pause-resume/request.json'
  const SESSIONS_TOOL = 'mcp__cache-weather-and-pause-resume__pause_sessions'
  const WHOAMI = 'C:\\Windows\\System32\\whoami.exe'
  const live = (over: Record<string, unknown> = {}) => ({
    seenAt: T0,
    folder: 'repo-b',
    phase: 'running',
    workingSince: null,
    runs: [],
    isAwaitingPerson: false,
    requestId: null,
    ...over,
  })
  const foreign = (over: Record<string, unknown> = {}) => ({
    id: 'b2-1',
    kind: 'shutdown',
    by: 'b2',
    byFolder: 'repo-b',
    // Decided after this session started: one opened later was no part of it.
    at: T0 + 1_000,
    state: 'decided',
    decidedAt: T0 + 1_000,
    decisions: {},
    countdownUntil: null,
    ...over,
  })
  const state = (files: Record<string, string>) => JSON.parse(files[STATE] ?? '{}')
  // Another session writes its sign of life: the entry in the state file, the others kept.
  const signOfLife = (files: Record<string, string>, id: string, entry: Record<string, unknown>) => {
    const now = state(files)
    files[STATE] = JSON.stringify({ ...now, liveSessions: { ...(now.liveSessions ?? {}), [id]: entry } })
  }

  // The sessions overview (0.10.0): a button of the band opens a pane with every session that runs the mod.
  const PANE = {
    plugin: 'cache-weather-and-pause-resume',
    component: 'Pane',
    requestId: 'sessions',
    props: { title: 'Sitzungen', isFocused: false, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
  } as const

  test('the sessions button opens the overview: each session with its state, context, cache, keep-warm, model and runs', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: T0 })
    const files = disk(on)
    engine(on)
    const opened: string[] = []
    on('ui.open', ($, e) => {
      opened.push(e.id)
      return { value: { isPlaced: true } }
    })
    const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await terminal.find({ key: 'sessions' }))?.props.label).toBe('Sitzungen')
    // In a terminal too the press opens it, from the press's own hook (2026-11-09).
    await terminal.press({ key: 'sessions' })
    expect(opened).toEqual(['sessions'])
    opened.length = 0
    await terminal.unmount()
    const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
    expect((await band.find({ key: 'sessions' }))?.props.label).toBe('⧉ Sitzungen')
    await $.classic.SessionStart({ source: 'startup', session_id: 'a1' })
    signOfLife(
      files,
      'b2b2b2b2-9',
      live({
        workingSince: T0 - 18 * 60_000,
        runs: ['Suite'],
        contextPercent: 42,
        thresholdPercent: 97,
        cacheUntil: T0 + 30 * 60_000,
        keepWarm: true,
        model: 'claude-opus-5-5',
      }),
    )
    await band.press({ key: 'sessions' })
    expect(opened).toEqual(['sessions'])
    await band.unmount()

    const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await pane.find({ type: 'Text', text: /^repo-b$/ })).toBeDefined()
    expect(await pane.find({ type: 'Text', text: /^arbeitet seit 18 min$/ })).toBeDefined()
    expect(await pane.find({ type: 'Text', text: /^Ctx 42 % \/ 97 % {2}· {2}Cache 30 m {2}· {2}Keep-warm an {2}· {2}claude-opus-5-5$/ })).toBeDefined()
    expect(await pane.find({ type: 'Text', text: /^Lauf: Suite$/ })).toBeDefined()
    expect(await pane.find({ type: 'Text', text: /· diese Sitzung$/ })).toBeDefined()
    // A session gone quiet a minute and a half ago drops out at the next look.
    await clock.advance(105_000)
    expect(await pane.find({ type: 'Text', text: /^repo-b$/ })).toBeUndefined()
    await pane.unmount()
  })

  test('each session writes its sign of life every 15 seconds', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: T0 })
    const files = disk(on)
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'a1' })
    await clock.advance(15_000)
    expect(state(files).liveSessions.a1).toMatchObject({ seenAt: T0 + 15_000, phase: 'running', runs: [], workingSince: null })
    await $.turn.start({ text: 'baue das Feature', turnId: 't1' })
    await clock.advance(15_000)
    expect(state(files).liveSessions.a1.workingSince).toBe(T0 + 15_000)
    await ui.unmount()
  })

  test('a request decided before the session started is no concern of it', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: T0 })
    disk(on, { [REQUEST]: JSON.stringify(foreign({ at: T0 - 60_000, decidedAt: T0 - 60_000 })) })
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'a1' })
    await clock.advance(30_000)
    expect(await ui.find({ key: 'pause' })).toBeDefined()
    await ui.unmount()
  })

  // The person's choice, 0.11.0: a shutdown called off lets the sessions it paused carry on; after waking from standby
  // (cancelled by the mod, not the person) they stay paused.
  for (const [isCalledOff, carriesOn] of [[true, true], [undefined, false]] as const) {
    test(`a shutdown cancelled ${isCalledOff ? 'by the person' : 'after waking'}: the session it paused ${carriesOn ? 'carries on' : 'stays paused'}`, DE, async ($, on) => {
      mock.store(on)
      const clock = mock.clock(on, { now: T0 })
      const files = disk(on, { [REQUEST]: JSON.stringify(foreign()) })
      const prompts = engine(on)
      const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
      await $.classic.SessionStart({ source: 'startup', session_id: 'a1' })
      await clock.advance(15_000)
      expect(await ui.find({ key: 'resume' })).toBeDefined()
      files[REQUEST] = JSON.stringify(foreign({ state: 'cancelled', ...(isCalledOff ? { isCalledOff } : {}) }))
      await clock.advance(15_000)
      expect(await ui.find({ key: carriesOn ? 'pause' : 'resume' })).toBeDefined()
      expect(prompts).toEqual([])
      await ui.unmount()
    })
  }

  test('an idle session paused from elsewhere counts as paused at once, and picks up with it without a prompt', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: T0 })
    const files = disk(on, { [REQUEST]: JSON.stringify(foreign()) })
    const prompts = engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'a1' })
    await clock.advance(15_000)
    expect(await ui.find({ key: 'resume' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Pausiert seit < 1 min · aus repo-b$/ })).toBeDefined()
    expect(prompts).toEqual([])
    expect(state(files).liveSessions.a1).toMatchObject({ phase: 'paused', requestId: 'b2-1' })

    files[REQUEST] = JSON.stringify(foreign({ state: 'resumed' }))
    await clock.advance(15_000)
    expect(await ui.find({ key: 'pause' })).toBeDefined()
    expect(prompts).toEqual([])
    await ui.unmount()
  })

  // Live, 0.11.0: a session took a plan over and counted down unseen; the band the person looked at could not stop it.
  test('another session’s shutdown under way is cancelled from this band too', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: T0 })
    on('ui.toast', () => ({ value: undefined }))
    const files = disk(on, { [REQUEST]: JSON.stringify(foreign({ state: 'countdown', countdownUntil: T0 + 60_000 })) })
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'a1' })
    await clock.advance(15_000)
    expect(await ui.find({ key: 'resume' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Shutdown in \d+ s · aus repo-b$/ })).toBeDefined()
    // On the person's word Claude does the same (0.11.0).
    const SCHEDULE_TOOL = 'mcp__cache-weather-and-pause-resume__schedule_shutdown'
    expect(JSON.stringify(await $.tool.call({ tool: SCHEDULE_TOOL, when: 'cancel' } as never))).toContain('Cancelled: the shutdown under way is off')
    expect(state(files).shutdownCancel).toMatchObject({ requestId: 'b2-1' })
    // Asked: the countdown and the button leave this band; the session that runs it cancels at its next look.
    expect(await ui.find({ key: 'shutdown-cancel' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /^Shutdown in/ })).toBeUndefined()
    await ui.unmount()
  })

  // Live, 0.11.0: a session whose own shutdown had ended kept its role and showed only its pause at the next one.
  test('a session whose own request ended takes up the next one of another session’s, named by its title', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: T0 })
    const files = disk(on, { [REQUEST]: JSON.stringify(foreign({ id: 'a1-1', by: 'a1', byFolder: 'Traumfabrik', state: 'cancelled' })) })
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'a1', session_title: 'Traumfabrik: Gate 2' } as never)
    await clock.advance(15_000)
    expect(state(files).liveSessions.a1.title).toBe('Traumfabrik: Gate 2')
    files[REQUEST] = JSON.stringify(
      foreign({ state: 'countdown', at: T0 + 15_000, decidedAt: T0 + 15_000, countdownUntil: T0 + 75_000, byTitle: 'Pause-Mod 0.11.0' }),
    )
    await clock.advance(15_000)
    expect(await ui.find({ type: 'Text', text: /^Shutdown in \d+ s · aus Pause-Mod 0\.11\.0$/ })).toBeDefined()
    expect(await ui.find({ key: 'shutdown-cancel' })).toBeDefined()
    await ui.unmount()
  })

  test('another session’s countdown counts down here second by second, and its cancel shows within a second', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: T0 })
    const files = disk(on, { [REQUEST]: JSON.stringify(foreign()) })
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'a1' })
    await clock.advance(15_000)
    expect(await ui.find({ key: 'resume' })).toBeDefined()
    // The other session starts its countdown: this band sees it within a second, not at its next 15-second look.
    files[REQUEST] = JSON.stringify(foreign({ state: 'countdown', countdownUntil: T0 + 75_000 }))
    await clock.advance(1_000)
    expect(await ui.find({ type: 'Text', text: /^Shutdown in 59 s · aus repo-b$/ })).toBeDefined()
    // Where it came from is said once, on the shutdown's row.
    expect(await ui.find({ type: 'Text', text: /^Pausiert seit < 1 min$/ })).toBeDefined()
    await clock.advance(1_000)
    expect(await ui.find({ type: 'Text', text: /^Shutdown in 58 s · aus repo-b$/ })).toBeDefined()
    await clock.advance(1_000)
    expect(await ui.find({ type: 'Text', text: /^Shutdown in 57 s · aus repo-b$/ })).toBeDefined()
    // Cancelled there: gone here within a second.
    files[REQUEST] = JSON.stringify(foreign({ state: 'cancelled', countdownUntil: T0 + 75_000 }))
    await clock.advance(1_000)
    expect(await ui.find({ type: 'Text', text: /^Shutdown in/ })).toBeUndefined()
    expect(await ui.find({ key: 'shutdown-cancel' })).toBeUndefined()
    await ui.unmount()
  })

  test('a session at work paused from elsewhere asks nothing, ends its runs as answered, and turns dialogs away', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: T0 })
    const session = mock.session(on)
    disk(on, { [REQUEST]: JSON.stringify(foreign({ decisions: { a1: 'end' } })) })
    engine(on)
    on('tool.call', { tool: 'AskUserQuestion' }, () => ({ result: 'asked' }))
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'a1' })
    await $.turn.start({ text: 'baue das Feature', turnId: 't1' })
    await clock.advance(15_000)
    const row = JSON.stringify(session.appended().at(-1)?.message.content)
    expect(row).toContain('Pause aus der Sitzung in repo-b')
    expect(row).toContain('Beende deine laufenden Hintergrund-Tasks jetzt')
    expect(await ui.find({ type: 'Text', text: /Shutdown wird vorbereitet … · aus repo-b$/ })).toBeDefined()
    const asked = await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as never)
    expect(JSON.stringify(asked)).toContain('Stell jetzt keine Frage')
    await ui.unmount()
  })

  test('a shutdown asks about the sessions at work, waits for the runs it was told to, then counts down', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: T0 })
    const files = disk(on, {}, { OS: 'Windows_NT' })
    const prompts = engine(on)
    on('process.run', ($, e) => ({
      value: {
        exitCode: 0,
        stdout: e.argv[0] === WHOAMI ? 'SeShutdownPrivilege   Herunterfahren des Systems   Deaktiviert' : '',
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'a1' })
    await clock.settle()
    signOfLife(files, 'b2b2b2b2-9', live({ seenAt: T0, workingSince: T0 - 18 * 60_000, runs: ['Suite'] }))

    await shutdownSoon($, ui, prompts)
    const asked = prompts.at(-1)?.text ?? ''
    expect(asked).toContain('Andere Sitzungen auf diesem Rechner')
    expect(asked).toContain('b2b2b2b2 (repo-b): Claude arbeitet seit 18 min; 1 Lauf im Hintergrund: Suite')
    expect(JSON.parse(files[REQUEST] ?? '{}').state).toBe('open')

    const answered = await $.tool.call({ tool: SESSIONS_TOOL, sessions: [{ session: 'b2b2b2b2', action: 'wait' }] } as never)
    expect(JSON.stringify(answered)).toContain('the shutdown waits')
    const request = JSON.parse(files[REQUEST] ?? '{}')
    expect(request).toMatchObject({ state: 'decided', decisions: { 'b2b2b2b2-9': 'wait' } })

    // This session has paused; the other one still runs its suite: the shutdown waits for it.
    await $.classic.Stop(stop(undefined, 'a1'))
    expect(await ui.find({ type: 'Text', text: /^Shutdown wartet auf 1 Sitzung: repo-b$/ })).toBeDefined()
    expect(await ui.find({ key: 'shutdown-cancel' })).toBeDefined()
    // The other session took the request up and runs its suite for 16 minutes, writing its sign of life meanwhile:
    // told to wait, it is waited for past 15 minutes.
    let at = T0
    for (let step = 0; step < 64; step += 1) {
      signOfLife(files, 'b2b2b2b2-9', live({ seenAt: at, phase: 'pausing', runs: ['Suite'], requestId: request.id }))
      await clock.advance(15_000)
      at += 15_000
    }
    expect(await ui.find({ type: 'Text', text: /^Shutdown wartet auf 1 Sitzung: repo-b$/ })).toBeDefined()

    signOfLife(files, 'b2b2b2b2-9', live({ seenAt: at, phase: 'paused', requestId: request.id }))
    await clock.advance(15_000)
    expect(await ui.find({ type: 'Text', text: /^Shutdown in 5:00$/ })).toBeDefined()
    expect(JSON.parse(files[REQUEST] ?? '{}').state).toBe('countdown')

    // Cancelled: the shutdown is off for all, the pauses stay; „Weiter“ then picks them all back up.
    await ui.press({ key: 'shutdown-cancel' })
    expect(JSON.parse(files[REQUEST] ?? '{}').state).toBe('cancelled')
    await ui.press({ key: 'resume' })
    expect(JSON.parse(files[REQUEST] ?? '{}').state).toBe('resumed')
    await ui.unmount()
  })

  test('a pause asks whether the sessions at work pause too; kept to its own session, the others go on', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: T0 })
    const files = disk(on)
    const prompts = engine(on)
    on('tool.call', { tool: 'AskUserQuestion' }, () => ({ result: 'asked' }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'a1' })
    await clock.settle()
    signOfLife(files, 'b2b2b2b2-9', live({ runs: ['Build'] }))
    signOfLife(files, 'c3c3c3c3-9', live({ folder: 'repo-c' }))

    await ui.press({ key: 'pause' })
    const asked = prompts.at(-1)?.text ?? ''
    expect(asked).toContain('ob diese Sitzungen mitpausieren sollen')
    expect(asked).toContain('b2b2b2b2 (repo-b)')
    // An idle session is not listed: it has nothing to decide.
    expect(asked).not.toContain('repo-c')
    // The pause's own question is still open.
    expect(JSON.stringify(await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as never))).toContain('asked')

    await $.tool.call({ tool: SESSIONS_TOOL, pauseOthers: false, sessions: [] } as never)
    expect(JSON.parse(files[REQUEST] ?? '{}').state).toBe('withdrawn')
    expect(JSON.stringify(await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as never))).toContain('Stell jetzt keine Frage')
    await ui.unmount()
  })
})

// Several sessions write the one state file, each by reading, changing and writing it whole (0.9.2).
describe('the state file, shared by sessions', () => {
  const AT = 7_000_000
  const state = (files: Record<string, string>): Record<string, unknown> => JSON.parse(files[STATE] ?? '{}')

  async function started($: Engine, on: On, seed: Record<string, string> = {}) {
    mock.store(on)
    const clock = mock.clock(on, { now: AT })
    const files = disk(on, seed)
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'w1' })
    return { clock, files, ui }
  }

  test('keys of earlier versions go with the next write; everything else stays', DE_COLD, async ($, on) => {
    const old = { isCollapsed: false, keepAliveSessions: { x: 1 }, ttlMinutes: 60, pausedSessions: { other: 5 } }
    const { files, ui } = await started($, on, { [STATE]: JSON.stringify(old) })
    await ui.press({ key: 'keep-warm' })
    const now = state(files)
    expect(now.isCollapsed).toBeUndefined()
    expect(now.keepAliveSessions).toBeUndefined()
    expect(now.ttlMinutes).toBe(60)
    expect(now.pausedSessions).toEqual({ other: 5 })
    expect(now.keepWarmSessions).toEqual({ w1: AT })
    await ui.unmount()
  })

  test('a change another session’s write took back goes in again, beside that session’s own', DE_COLD, async ($, on) => {
    const { clock, files, ui } = await started($, on)
    await ui.press({ key: 'keep-warm' })
    expect(state(files).keepWarmSessions).toEqual({ w1: AT })
    // Another session read the file before that write and writes after it: the switch is gone, its pause is in.
    files[STATE] = JSON.stringify({ pausedSessions: { other: 5 } })
    await clock.advance(300)
    expect(state(files).keepWarmSessions).toEqual({ w1: AT })
    expect(state(files).pausedSessions).toEqual({ other: 5 })
    // Once the change stands, the checks end: nothing is written again.
    const settled = files[STATE]
    await clock.advance(2_000)
    expect(files[STATE]).toBe(settled)
    await ui.unmount()
  })

  test('a half-written file is read again, not written over', DE_COLD, async ($, on) => {
    const { clock, files, ui } = await started($, on)
    files[STATE] = '{\n  "pausedSessions": {\n    "other": 5'
    await ui.press({ key: 'keep-warm' })
    expect(files[STATE]).toBe('{\n  "pausedSessions": {\n    "other": 5')
    files[STATE] = JSON.stringify({ pausedSessions: { other: 5 } })
    await clock.advance(200)
    expect(state(files).pausedSessions).toEqual({ other: 5 })
    expect(state(files).keepWarmSessions).toEqual({ w1: AT })
    await ui.unmount()
  })

  test('a file that stays broken through every try is written anew', DE_COLD, async ($, on) => {
    const { clock, files, ui } = await started($, on)
    files[STATE] = 'not json'
    await ui.press({ key: 'keep-warm' })
    await clock.advance(400)
    expect(files[STATE]).toBe('not json')
    await clock.advance(1_000)
    expect(state(files).keepWarmSessions).toEqual({ w1: AT })
    await ui.unmount()
  })
})

describe('the cache lifetime', () => {
  const HOUR = 3_600_000
  const ONE_HOUR_WRITE =
    '{"type":"assistant","timestamp":"2026-10-12T08:00:00.000Z","message":{"usage":{"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":1624}}}}'

  test('a start after /compact or /clear takes the lifetime last seen: confirmed within a day, without „?“', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 100 * HOUR })
    disk(on, { [STATE]: JSON.stringify({ ttlMinutes: 60, ttlConfirmedAt: 99 * HOUR }) })
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /^Cache \?$/ })).toBeDefined()
    await $.classic.SessionStart({ source: 'compact', session_id: 'c1' })
    expect(await ui.find({ type: 'Text', text: /^Cache –$/ })).toBeDefined()
    await ui.unmount()
  })

  test('one last confirmed more than a day ago keeps its „?“', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 100 * HOUR })
    disk(on, { [STATE]: JSON.stringify({ ttlMinutes: 60, ttlConfirmedAt: 70 * HOUR }) })
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'clear', session_id: 'c2' })
    expect(await ui.find({ type: 'Text', text: /^Cache – \(1 h\?\)$/ })).toBeDefined()
    await ui.unmount()
  })

  test('a lifetime read off the transcript is kept on disk as confirmed', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 100 * HOUR })
    const files = disk(on, { [`${PROJECTS}/C--repo/t1.jsonl`]: `${ONE_HOUR_WRITE}\n` })
    on('fs.stat', () => ({ value: { kind: 'file', size: 200, mtimeMs: 0, isLink: false } }))
    engine(on)
    await $.classic.Stop({
      stop_hook_active: false,
      session_id: 't1',
      transcript_path: 'C:\\Users\\test\\.claude\\projects\\C--repo\\t1.jsonl',
      background_tasks: [],
    })
    const saved = JSON.parse(files[STATE] ?? '{}')
    expect(saved.ttlMinutes).toBe(60)
    expect(saved.ttlConfirmedAt).toBe(100 * HOUR)
  })

  test('a resumed session tells the lifetime: not likely expired after 20 minutes means 1 h', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 100 * HOUR })
    const files = disk(on)
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({
      source: 'resume',
      session_id: 'r1',
      seconds_since_last_response: 1200,
      prompt_cache_likely_expired: false,
    })
    expect(await ui.find({ type: 'Text', text: /^Cache noch 40 min$/ })).toBeDefined()
    expect(JSON.parse(files[STATE] ?? '{}').ttlConfirmedAt).toBe(100 * HOUR)
    await ui.unmount()
  })

  test('… and likely expired after 20 minutes means 5 m', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 100 * HOUR })
    const files = disk(on)
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({
      source: 'resume',
      session_id: 'r2',
      seconds_since_last_response: 1200,
      prompt_cache_likely_expired: true,
    })
    expect(await ui.find({ type: 'Text', text: /^Cache abgelaufen/ })).toBeDefined()
    expect(JSON.parse(files[STATE] ?? '{}').ttlMinutes).toBe(5)
    await ui.unmount()
  })
})

describe('keep-warm', () => {
  // These move the clock on by hours in steps of 15 seconds: more time than the default 5 seconds on a busy machine.
  const SLOW = { ...DE, timeoutMs: 30_000 }
  const MIN = 60_000
  const HOUR = 60 * MIN
  const START = 100 * HOUR
  const WARM = { input_tokens: 30, output_tokens: 2, cache_read_input_tokens: 150_000, cache_creation_input_tokens: 0 }
  const COLD = { input_tokens: 150_030, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

  // The refreshes the mod asks for, answered from the cache (or not), and the lines it logs.
  function forks(on: On, usage = WARM): { prompts: string[]; logs: string[] } {
    const prompts: string[] = []
    const logs: string[] = []
    on('model.fork', ($, e) => {
      prompts.push(e.prompt)
      return { value: { isAnswered: true, text: 'OK', usage } }
    })
    on('ui.log', ($, e) => {
      logs.push(e.text)
      return { value: undefined }
    })
    on('classic.PostModelSwitch', () => ({}))
    on('classic.Notification', () => ({}))
    return { prompts, logs }
  }

  // A session resumed `ago` milliseconds after its last response, with the given cache lifetime.
  async function resumed($: Engine, ago: number, ttl: '5m' | '1h'): Promise<void> {
    await $.classic.SessionStart({ source: 'resume', session_id: 'k1', seconds_since_last_response: ago / 1000 })
    await $.classic.PostModelSwitch({ cache_ttl: ttl } as never)
  }

  test('the checkbox is the person’s alone: switched by a press, kept on disk for this session (option off)', DE_COLD, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: START })
    const files = disk(on)
    engine(on)
    const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await $.classic.SessionStart({ source: 'startup', session_id: 's1' })
    expect((await terminal.find({ key: 'keep-warm' }))?.props.label).toBe('[ ] Keep-warm')
    await terminal.press({ key: 'keep-warm' })
    expect((await terminal.find({ key: 'keep-warm' }))?.props.label).toBe('[✓] Keep-warm')
    expect(JSON.parse(files[STATE] ?? '{}').keepWarmSessions).toEqual({ s1: START })
    const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
    // Spelled out in the desktop app (0.10.0).
    expect((await desktop.find({ key: 'keep-warm' }))?.props.label).toBe('☑ Cache warm halten')
    await desktop.press({ key: 'keep-warm' })
    expect(JSON.parse(files[STATE] ?? '{}').keepWarmSessions).toEqual({})
    expect(JSON.parse(files[STATE] ?? '{}').keepWarmOffSessions).toEqual({ s1: START })
    await terminal.unmount()
    await desktop.unmount()
  })

  test('by default a new session starts with keep-warm; switched off, that session keeps it off', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: START })
    disk(on)
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'd1' })
    expect((await ui.find({ key: 'keep-warm' }))?.props.label).toBe('[✓] Keep-warm')
    await ui.press({ key: 'keep-warm' })
    await $.classic.SessionStart({ source: 'clear', session_id: 'd2' })
    expect((await ui.find({ key: 'keep-warm' }))?.props.label).toBe('[✓] Keep-warm')
    await $.classic.SessionStart({ source: 'resume', session_id: 'd1' })
    expect((await ui.find({ key: 'keep-warm' }))?.props.label).toBe('[ ] Keep-warm')
    await ui.unmount()
  })

  test('a session resumed keeps its switch; another one, and the one after /clear, start without (option off)', DE_COLD, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: START })
    disk(on, { [STATE]: JSON.stringify({ keepWarmSessions: { k1: 1 } }) })
    engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await $.classic.SessionStart({ source: 'resume', session_id: 'k1' })
    expect((await ui.find({ key: 'keep-warm' }))?.props.label).toBe('[✓] Keep-warm')
    await $.classic.SessionStart({ source: 'clear', session_id: 'k2' })
    expect((await ui.find({ key: 'keep-warm' }))?.props.label).toBe('[ ] Keep-warm')
    await ui.unmount()
  })

  test('off, nothing is refreshed', { ...DE_COLD, timeoutMs: 30_000 }, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on)
    engine(on)
    const asked = forks(on)
    await resumed($, 2 * MIN, '1h')
    await clock.advance(2 * HOUR)
    expect(asked.prompts.length).toBe(0)
  })

  // Usage windows (0.10.0): shown in the status row from 80 %; keep-warm stops from 90 % and goes on once it drops.
  test('a usage window at 92 % stands in the status row and stops keep-warm until it starts over', SLOW, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on, { [STATE]: JSON.stringify({ keepWarmSessions: { k1: 1 } }) })
    engine(on)
    const asked = forks(on)
    on('session.measure', ($, e) => ({ changed: e.changed }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await resumed($, 2 * MIN, '1h')
    const resetsAt = new Date(START + 3 * HOUR).toISOString()
    const at = new Date(START + 3 * HOUR)
    const clockText = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
    const sameDay = new Date(START).toDateString() === at.toDateString()
    const measure = (percentUsed: number) =>
      $.session.measure({ context: { window: 200_000 }, rateLimits: [{ kind: 'five_hour', percentUsed, resetsAt }], changed: ['rateLimits'] } as never)

    await measure(84)
    const shown = sameDay ? `5-h-Limit 84 % · neu um ${clockText}` : `5-h-Limit 84 %`
    expect(await ui.find({ type: 'Text', text: new RegExp(`^${shown}`) })).toBeDefined()

    await measure(92)
    await clock.advance(55 * MIN)
    expect(asked.prompts.length).toBe(0)
    expect(await ui.find({ type: 'Text', text: /^Keep-warm: hält an, Kontingent bei 92 %$/ })).toBeDefined()
    expect(asked.logs.filter(line => line.includes('hält an')).length).toBe(1)

    // The window starts over: keep-warm refreshes before the cache lapses.
    await measure(3)
    await clock.advance(30_000)
    expect(asked.prompts.length).toBe(1)
    expect(await ui.find({ type: 'Text', text: /5-h-Limit/ })).toBeUndefined()
    await ui.unmount()
  })

  test('the option keepWarmHours sets how long the hour cache is kept warm in a quiet session', { options: { language: 'de', keepWarmHours: 1 }, timeoutMs: 30_000 }, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on, { [STATE]: JSON.stringify({ keepWarmSessions: { k1: 1 } }) })
    engine(on)
    const asked = forks(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await resumed($, 2 * MIN, '1h')
    await clock.advance(53 * MIN)
    expect(asked.prompts.length).toBe(1)
    // The next refresh would come past the hour since the last input: keep-warm ends there.
    await clock.advance(56 * MIN)
    expect(asked.prompts.length).toBe(1)
    expect(await ui.find({ type: 'Text', text: /^Keep-warm: endete nach 1 h ohne Eingabe$/ })).toBeDefined()
    // The cache the refresh kept is warm for its hour yet: going on still reads it, nothing is called unused (0.10.1).
    expect(asked.logs.some(line => line.includes('ohne dass der Cache noch gebraucht wurde'))).toBe(false)
    // Once it lapses, the refresh counts as unused.
    await clock.advance(5 * MIN)
    expect(asked.logs.at(-1)).toContain('ohne dass der Cache noch gebraucht wurde')
    await ui.unmount()
  })

  test('back after refreshes, the first request that reads the cache draws keep-warm’s balance', SLOW, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on, { [STATE]: JSON.stringify({ keepWarmSessions: { k1: 1 } }) })
    engine(on)
    const asked = forks(on)
    on('turn.step', async function* (_: unknown, e: { turnId: string; index: number }) {
      return {
        turnId: e.turnId,
        index: e.index,
        answer: 'Weiter.',
        toolUses: [],
        stopReason: 'end_turn',
        usage: { input_tokens: 40, output_tokens: 300, cache_read_input_tokens: 150_000, cache_creation_input_tokens: 0 },
      }
    } as never)
    // A resumed session names its model before any request of its own: the refresh is priced on it too.
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await resumed($, 2 * MIN, '1h')
    await clock.advance(53 * MIN)
    expect(asked.prompts.length).toBe(1)
    // The person is back: a turn of the conversation's own reads the cache on Opus 5.5.
    await $.turn.start({ text: 'weiter geht es', turnId: 't9' })
    const step = $.turn.step({ turnId: 't9', index: 0, model: 'claude-opus-5-5' } as never) as unknown as AsyncIterable<unknown>
    for await (const _ of step) {
      // drained
    }
    // 1 refresh: 150.000 × 0,05 + 30 + 2 × 5 = 7.540; the rebuild 150.000 × 2 = 300.000; paid 7.540 + 7.500.
    // What it saved first (0.10.1).
    expect(asked.logs.at(-1)).toBe('↻ Keep-warm hat ≈ 95 % gespart (≈ 285.000 Input-Tokens): 1 Auffrischung statt Neuaufbau des Caches.')
    await ui.unmount()
  })

  test('keep-warm off and the cache lapsed: the request that writes it again says what keep-warm would have saved', { ...DE_COLD, timeoutMs: 30_000 }, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on)
    engine(on)
    const asked = forks(on)
    on('turn.step', async function* (_: unknown, e: { turnId: string; index: number }) {
      return {
        turnId: e.turnId,
        index: e.index,
        answer: 'Weiter.',
        toolUses: [],
        stopReason: 'end_turn',
        usage: { input_tokens: 40, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 150_000 },
      }
    } as never)
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await resumed($, 2 * MIN, '1h')
    await clock.advance(180 * MIN)
    expect(asked.prompts.length).toBe(0)
    await $.turn.start({ text: 'weiter geht es', turnId: 't7' })
    const step = $.turn.step({ turnId: 't7', index: 0, model: 'claude-opus-5-5' } as never) as unknown as AsyncIterable<unknown>
    for await (const _ of step) {
      // drained
    }
    // 182 minutes: 3 refreshes à 7.540 and the read 7.500 against writing 150.000 at twice.
    expect(asked.logs.at(-1)).toBe(
      'Keep-warm hätte hier ≈ 90 % gespart (≈ 269.900 Input-Tokens): Der Cache war abgelaufen und wurde neu geschrieben; 3 Auffrischungen hätten ihn warm gehalten.',
    )
    await ui.unmount()
  })

  test('the status row says about how many turns are left until auto-compact, from ten on', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: START })
    disk(on)
    engine(on)
    on('turn.complete', () => ({ text: '' }))
    on('session.measure', ($, e) => ({ changed: e.changed }))
    // The session's own threshold: 160.000 of 200.000 tokens, 80 %.
    on('session.usage', () => ({
      value: {
        startedAt: 0,
        context: { window: 200_000, percent: 50, tokens: 100_000, breakdown: { isAutoCompactEnabled: true, autoCompactThreshold: 160_000 } as never },
        rateLimits: [],
      },
    }))
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'f1' })
    await $.classic.Stop(stop(undefined, 'f1'))
    let turn = 0
    const turnEndingAt = async (used: number) => {
      turn += 1
      await $.turn.start({ text: `Schritt ${turn}`, turnId: `t${turn}` })
      await $.session.measure({ context: { window: 200_000, tokens: used, percent: Math.round(used / 2_000) }, rateLimits: [], changed: ['context'] } as never)
      await $.turn.complete({ turnId: `t${turn}`, reason: 'answer', answer: 'Erledigt.' } as never)
    }
    await turnEndingAt(60_000)
    await turnEndingAt(70_000)
    await turnEndingAt(80_000)
    // Two turns of growth: not yet.
    expect(await ui.find({ type: 'Text', text: /Auto-Compact/ })).toBeUndefined()
    await turnEndingAt(90_000)
    // 70.000 left at 10.000 a turn: seven, more than nothing yet but within ten.
    expect(await ui.find({ type: 'Text', text: /^Auto-Compact in ≈ 7 Zügen$/ })).toBeDefined()
    await turnEndingAt(140_000)
    // A large turn (50.000) moves the median little: 20.000 left at 10.000, two.
    expect(await ui.find({ type: 'Text', text: /^Auto-Compact in ≈ 2 Zügen$/ })).toBeDefined()
    await ui.unmount()
  })

  // Live (2026-12-02, Claude Code 2.1.334): a session compacts at a window of its own, 400.000 tokens by default, set
  // once the first request enrolls it; `context.window` and `percent` are the model's 1M.
  test('the context is measured against the window the session compacts at, read again at each stop', DE, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on)
    engine(on)
    on('session.measure', ($, e) => ({ changed: e.changed }))
    // Before the first request: the model's window; after it, the session's own.
    let isEnrolled = false
    let window = 400_000
    on('session.usage', () => ({
      value: {
        startedAt: 0,
        context: {
          window: 1_000_000,
          percent: 36,
          tokens: 364_490,
          breakdown: (isEnrolled
            ? { isAutoCompactEnabled: true, autoCompactThreshold: window * 0.92, maxTokens: window, rawMaxTokens: window }
            : { isAutoCompactEnabled: true, autoCompactThreshold: 970_000, maxTokens: 1_000_000, rawMaxTokens: 1_000_000 }) as never,
        },
        rateLimits: [],
      },
    }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'w4' })
    await $.classic.Stop(stop(undefined, 'w4'))
    expect(await ui.find({ type: 'Text', text: /Kontext 36 % · Auto-Compact bei 97 %/ })).toBeDefined()
    // Enrolled: the next stop reads the window and the threshold again.
    isEnrolled = true
    await $.classic.Stop(stop(undefined, 'w4'))
    expect(await ui.find({ type: 'Text', text: /Kontext 91 % · Auto-Compact bei 92 %/ })).toBeDefined()
    // A reading between the stops counts against the same window.
    await $.session.measure({ context: { window: 1_000_000, tokens: 372_000, percent: 37 }, rateLimits: [], changed: ['context'] } as never)
    expect(await ui.find({ type: 'Text', text: /Kontext 93 % · Auto-Compact bei 92 %/ })).toBeDefined()
    // `/autocompact 700k` within a long turn: a reading a minute later reads the window again, with no stop between.
    window = 700_000
    await clock.advance(61_000)
    await $.session.measure({ context: { window: 1_000_000, tokens: 380_000, percent: 38 }, rateLimits: [], changed: ['context'] } as never)
    expect(await ui.find({ type: 'Text', text: /Kontext 54 % · Auto-Compact bei 92 %/ })).toBeDefined()
    await ui.unmount()
  })

  test('the hour cache is refreshed five minutes before it lapses, and counts down afresh', SLOW, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on, { [STATE]: JSON.stringify({ keepWarmSessions: { k1: 1 } }) })
    engine(on)
    const asked = forks(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await resumed($, 2 * MIN, '1h')

    await clock.advance(52 * MIN)
    expect(asked.prompts.length).toBe(0)
    await clock.advance(MIN)
    expect(asked.prompts.length).toBe(1)
    expect(asked.prompts[0]).toContain('keep-warm')
    // With what going on now would save (0.10.1): 1 refresh 15.040, the read 15.000, against 300.000 (model unknown: 0,1).
    expect(asked.logs.at(-1)).toBe(
      '↻ Keep-warm: Cache aufgefrischt (150.000 Tokens aus dem Cache gelesen, 2 Tokens Antwort); Weitermachen spart jetzt ≈ 90 % (≈ 270.000 Input-Tokens)',
    )
    // No status row for it: the person needs none (2026-11-09).
    expect(await ui.find({ type: 'Text', text: /^Keep-warm: Weitermachen/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /^Cache noch 60 min/ })).toBeDefined()
    expect((await ui.find({ key: 'keep-warm' }))?.props.label).toBe('☑ Cache warm halten (1× aufgefrischt)')

    await clock.advance(55 * MIN)
    expect(asked.prompts.length).toBe(2)
    await ui.unmount()
  })

  test('while Claude works there is no limit', SLOW, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on, { [STATE]: JSON.stringify({ keepWarmSessions: { k1: 1 } }) })
    engine(on)
    const asked = forks(on)
    await resumed($, 0, '5m')
    await $.turn.start({ text: 'die lange Suite', turnId: 't1' })

    await clock.advance(HOUR)
    // Every 4 minutes, past the 45 minutes an idle session gets.
    expect(asked.prompts.length).toBe(15)
  })

  test('Claude waiting for a permission prompt counts as idle, not as work', SLOW, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on, { [STATE]: JSON.stringify({ keepWarmSessions: { k1: 1 } }) })
    engine(on)
    const asked = forks(on)
    await resumed($, 0, '5m')
    await $.turn.start({ text: 'baue das Feature', turnId: 't1' })
    await $.classic.Notification({ message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' })

    await clock.advance(HOUR)
    // As idle: at 4, 8, … 44 minutes, then no more.
    expect(asked.prompts.length).toBe(11)
  })

  // A model switch that forfeits a warm cache says what it costs (0.10.0), with Claude Code's own estimate.
  test('a switch of model with the cache warm says what writing it again costs; with it cold, nothing', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: START })
    disk(on)
    engine(on)
    const asked = forks(on)
    await resumed($, 2 * MIN, '1h')
    const switched = (warm: boolean) =>
      $.classic.PostModelSwitch({
        cache_ttl: '1h',
        from_model: 'claude-opus-5-5',
        to_model: 'claude-sonnet-5-5',
        prompt_cache_warm: warm,
        context_tokens: 180_000,
        estimated_cache_write_usd: 0.72,
        pricing: 'catalog',
      } as never)
    await switched(true)
    expect(asked.logs.at(-1)).toBe(
      'Modellwechsel auf claude-sonnet-5-5: Der warme Cache des bisherigen Modells verfällt, die nächste Anfrage schreibt 180.000 Tokens neu in den Cache, ≈ 0,72 $ (Listenpreis).',
    )
    const before = asked.logs.length
    await switched(false)
    expect(asked.logs.length).toBe(before)
  })

  test('after a switch to another model there is nothing to keep warm until the next request', SLOW, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on, { [STATE]: JSON.stringify({ keepWarmSessions: { k1: 1 } }) })
    engine(on)
    const asked = forks(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await resumed($, 2 * MIN, '1h')
    await $.classic.PostModelSwitch({ cache_ttl: '1h', from_model: 'claude-opus-5-5', to_model: 'claude-sonnet-5-5' } as never)
    // The new model has no cache of the conversation: expired at once, and the status row says why (0.10.3).
    expect(await ui.find({ type: 'Text', text: /^Cache abgelaufen/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Keep-warm: wartet auf die nächste Anfrage, denn nach dem Modellwechsel gibt es noch keinen Cache$/ })).toBeDefined()

    await clock.advance(HOUR)
    expect(asked.prompts.length).toBe(0)
    expect(await ui.find({ type: 'Text', text: /^Keep-warm: wartet auf die nächste Anfrage, denn nach dem Modellwechsel gibt es noch keinen Cache$/ })).toBeDefined()
    await ui.unmount()
  })

  const SUMMARY = [{ role: 'user', text: 'Zusammenfassung der Arbeit bis hier.', toolUses: [] }] as never
  const compacted = ($: Engine) => $.session.compact({ trigger: 'manual', messages: SUMMARY } as never)
  const answered = (on: On, usage: Record<string, number>) =>
    on('turn.step', async function* (_: unknown, e: { turnId: string; index: number }) {
      return { turnId: e.turnId, index: e.index, answer: 'Weiter.', toolUses: [], stopReason: 'end_turn', usage }
    } as never)
  const ask = async ($: Engine, turnId: string) => {
    await $.turn.start({ text: 'weiter geht es', turnId })
    const step = $.turn.step({ turnId, index: 0, model: 'claude-opus-5-5' } as never) as unknown as AsyncIterable<unknown>
    for await (const _ of step) {
      // drained
    }
  }

  test('after /compact the cache shows expired at once, and keep-warm says why it waits', SLOW, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on, { [STATE]: JSON.stringify({ keepWarmSessions: { k1: 1 } }) })
    engine(on)
    const asked = forks(on)
    on('session.compact', () => ({ messages: SUMMARY, tokensBefore: 150_000, tokensAfter: 30_000 }))
    answered(on, { input_tokens: 40, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 30_000 })
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await resumed($, 2 * MIN, '1h')
    expect(await ui.find({ type: 'Text', text: /^Cache noch 58 min/ })).toBeDefined()
    await compacted($)
    // The conversation is a new one: no cache yet, whatever the old one had left (0.10.3).
    expect(await ui.find({ type: 'Text', text: /^Cache abgelaufen/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Keep-warm: wartet auf die nächste Anfrage, denn nach dem Compact gibt es noch keinen Cache$/ })).toBeDefined()
    await clock.advance(HOUR)
    expect(asked.prompts.length).toBe(0)
    // The next request writes the new cache: it counts down again, and keep-warm goes on.
    await ask($, 't5')
    expect(await ui.find({ type: 'Text', text: /^Cache noch 60 min/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Keep-warm:/ })).toBeUndefined()
    await ui.unmount()
  })

  test('a rebuild after /compact is no lapse: keep-warm off says nothing it would have saved', { ...DE_COLD, timeoutMs: 30_000 }, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on)
    engine(on)
    const asked = forks(on)
    on('session.compact', () => ({ messages: SUMMARY, tokensBefore: 150_000, tokensAfter: 30_000 }))
    answered(on, { input_tokens: 40, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 150_000 })
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await resumed($, 2 * MIN, '1h')
    await compacted($)
    await clock.advance(180 * MIN)
    await ask($, 't6')
    expect(asked.logs.some(line => line.startsWith('Keep-warm hätte'))).toBe(false)
    await ui.unmount()
  })

  // The status row (0.9.3): one row per message under the bar, the most pressing first, and none while there is
  // nothing to say; the toasts that only repeated a state are gone.
  test('the status row holds one row per message, and counts the pause up', SLOW, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on, { [STATE]: JSON.stringify({ keepWarmSessions: { k1: 1 } }) })
    engine(on)
    forks(on)
    const toasts: string[] = []
    on('ui.toast', ($, e) => {
      toasts.push(e.text)
      return { value: undefined }
    })
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await resumed($, 2 * MIN, '1h')
    expect(await ui.find({ type: 'Text', text: /^(Pausiert|Keep-warm:|Pause wird)/ })).toBeUndefined()

    await $.classic.PostModelSwitch({ cache_ttl: '1h', from_model: 'claude-opus-5-5', to_model: 'claude-sonnet-5-5' } as never)
    expect(await ui.find({ type: 'Text', text: /^Keep-warm: wartet auf die nächste Anfrage, denn nach dem Modellwechsel gibt es noch keinen Cache$/ })).toBeDefined()
    await ui.press({ key: 'pause' })
    expect(await ui.find({ type: 'Text', text: /^❚❚ Pause wird vorbereitet …$/ })).toBeDefined()
    await $.classic.Stop(stop(undefined, 'k1'))
    expect(await ui.find({ key: 'resume' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Pausiert seit < 1 min$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Keep-warm: wartet auf die nächste Anfrage, denn nach dem Modellwechsel gibt es noch keinen Cache$/ })).toBeDefined()
    expect(toasts).toEqual([])

    await clock.advance(12 * MIN)
    expect(await ui.find({ type: 'Text', text: /^Pausiert seit 12 min$/ })).toBeDefined()
    await clock.advance(63 * MIN)
    expect(await ui.find({ type: 'Text', text: /^Pausiert seit 1 h 15 min$/ })).toBeDefined()
    await ui.unmount()
  })

  test('„Weiter“ while the pause is prepared calls it off', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: START })
    disk(on)
    const prompts = engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await $.classic.SessionStart({ source: 'startup', session_id: 'p1' })
    expect((await ui.find({ type: 'Svg' }))?.props.height).toBe(14)
    await ui.press({ key: 'pause' })
    expect(await ui.find({ type: 'Text', text: /^⏳ Pause wird vorbereitet …$/u })).toBeDefined()
    // Above the status row the bar keeps room below it too.
    expect((await ui.find({ type: 'Svg' }))?.props.height).toBe(20)
    await ui.press({ key: 'pause-cancel' })
    expect(prompts.at(-1)?.text).toBe('weitermachen')
    expect(await ui.find({ key: 'pause' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Pause wird vorbereitet/ })).toBeUndefined()
    await ui.unmount()
  })

  test('the five-minute cache is refreshed a minute before it lapses, for 45 minutes', SLOW, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on, { [STATE]: JSON.stringify({ keepWarmSessions: { k1: 1 } }) })
    engine(on)
    const asked = forks(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await resumed($, 0, '5m')

    await clock.advance(HOUR)
    // At 4, 8, … 44 minutes; the one due at 48 is past the 45 minutes. (The hour cache's 8 hours: the logic's tests.)
    expect(asked.prompts.length).toBe(11)
    expect(await ui.find({ type: 'Text', text: /^Keep-warm: endete nach 45 m ohne Eingabe$/ })).toBeDefined()
    expect(asked.logs.some(line => line.includes('nach 45 m ohne Eingabe nicht weiter aufgefrischt'))).toBe(true)
    // What the unused refreshes cost (0.10.0): 11 × (150.000 × 0,1 + 30 + 2 × 5).
    expect(asked.logs.at(-1)).toContain('11 Auffrischungen kosteten so viel wie 165.440 Input-Tokens')
    // The checkbox stays as the person set it.
    expect((await ui.find({ key: 'keep-warm' }))?.props.label).toMatch(/^☑ Cache warm halten/)
    await ui.unmount()
  })

  test('switching it off and on clears the note; with the cache gone it waits for the next request', SLOW, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on, { [STATE]: JSON.stringify({ keepWarmSessions: { k1: 1 } }) })
    engine(on)
    const asked = forks(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await resumed($, 0, '5m')
    await clock.advance(HOUR)
    expect(asked.prompts.length).toBe(11)

    await ui.press({ key: 'keep-warm' })
    await ui.press({ key: 'keep-warm' })
    expect(await ui.find({ type: 'Text', text: /ohne Eingabe/ })).toBeUndefined()
    await clock.advance(HOUR)
    expect(asked.prompts.length).toBe(11)
    await ui.unmount()
  })

  test('a refresh that finds the cache gone stops until the next request, and says so', SLOW, async ($, on) => {
    mock.store(on)
    const clock = mock.clock(on, { now: START })
    disk(on, { [STATE]: JSON.stringify({ keepWarmSessions: { k1: 1 } }) })
    engine(on)
    const asked = forks(on, COLD)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await resumed($, 2 * MIN, '1h')

    await clock.advance(2 * HOUR)
    expect(asked.prompts.length).toBe(1)
    expect(await ui.find({ type: 'Text', text: /^Keep-warm: Cache war schon abgelaufen$/ })).toBeDefined()
    expect(asked.logs.at(-1)).toContain('Der Cache war schon abgelaufen')
    await ui.unmount()
  })

  test('the bar takes the cache’s colour: red with 10 of 60 minutes left', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: START })
    disk(on)
    engine(on)
    forks(on)
    const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
    const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
    await resumed($, 50 * MIN, '1h')
    expect((await terminal.find({ type: 'Text', text: /^━+$/ }))?.props.color).toBe('error')
    expect((await terminal.find({ type: 'Text', text: /^Cache 10 m$/ }))?.props.color).toBe('error')
    expect((await desktop.find({ type: 'Svg' }))?.props.source).toContain('fill="#e5484d"')
    await terminal.unmount()
    await desktop.unmount()
  })

  test('an expired cache hides hits, context and threshold', DE, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: START })
    disk(on)
    engine(on)
    forks(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await resumed($, 2 * HOUR, '1h')
    expect(await ui.find({ type: 'Text', text: /^Cache abgelaufen$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /%/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Ctx/ })).toBeUndefined()
    expect(await ui.find({ key: 'keep-warm' })).toBeDefined()
    await ui.unmount()
  })
})

describe('in English', () => {
  test('the band, the request and „Resume“ read English', EN, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 1_000_000 })
    mock.session(on)
    const prompts = engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

    await ui.press({ key: 'pause' })
    expect(prompts.at(-1)?.text).toContain('⏸ Pause button: the person asks you to pause the session.')
    expect(await ui.find({ type: 'Text', text: /Preparing the pause/ })).toBeDefined()

    await $.classic.Stop(stop('running'))
    expect(await ui.find({ type: 'Text', text: /1 task still running/ })).toBeDefined()
    await $.classic.Stop(stop())
    expect(await ui.find({ key: 'resume' })).toBeDefined()

    await ui.press({ key: 'resume' })
    expect(prompts.at(-1)?.text).toBe('continue')
    expect(await ui.find({ key: 'pause' })).toBeDefined()
    await ui.unmount()
  })

  test('typed „pause“ pauses and „continue“ resumes, with English notes', EN, async ($, on) => {
    mock.store(on)
    mock.clock(on, { now: 5_000_000 })
    const prompts = engine(on)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })

    await $.prompt.submit(typed('pause'))
    expect(prompts.at(-1)?.context?.[0]).toContain('asks you to pause the session')
    await $.prompt.submit(typed('how long is left?'))
    expect(prompts.at(-1)?.context).toEqual([pausingNote('en')])
    await $.classic.Stop(stop())
    await $.prompt.submit(typed('continue'))
    expect(prompts.at(-1)?.context?.[0]).toContain('the pause is over')
    await ui.unmount()
  })
})
