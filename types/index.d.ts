/**
 * The cache lifetime and where it came from: the transcript's last cache write, a model switch, a resumed session's
 * start, or an earlier session — `confirmed` when a session read it within the last day, `remembered` (shown with „?“)
 * when not.
 */
export type Ttl = {
  minutes: 5 | 60
  source: 'transcript' | 'model-switch' | 'session-start' | 'confirmed' | 'remembered'
}

/** The live context window as the status line reads it. */
export type ContextFill = { percent: number | null; tokens: number | null; window: number }

/** The auto-compact threshold in percent of the window; `isFallback` when the session gave none. */
export type Threshold = { percent: number; isFallback: boolean }

/**
 * The Compact button's state (0.12.7): `running` while the main conversation compacts, `queued` while a /compact the
 * button queued waits, `fresh` from a compaction or /clear until the next turn of the main conversation ends. A press
 * does something only in `idle`.
 */
export type CompactPhase = 'idle' | 'queued' | 'running' | 'fresh'

/** Where the session stands: working, asked to pause and finishing up, or paused until „weitermachen“. */
export type PausePhase = 'running' | 'pausing' | 'paused'

/**
 * Why keep-warm waits for the next request: the idle span ran out, a refresh found the cache gone, or the cache is
 * `cold` after a compaction or a switch to another model (the next request writes the new one).
 */
// 'compacted' and 'switched' (0.10.3) say why there is no cache to keep warm; 'cold' is what an older version left.
export type KeepWarmNote = 'ended' | 'missed' | 'cold' | 'compacted' | 'switched' | 'limit'

/** The systems the shutdown button knows. */
export type ShutdownOs = 'windows' | 'linux' | 'macos'

/** What the button does once the sessions are paused: shut down, sleep (standby) or hibernate (option `shutdownMode`). */
export type ShutdownMode = 'shutdown' | 'sleep' | 'hibernate'

/**
 * Whether the shutdown button can shut the computer down unattended, and with which command; or why not. `no-right`:
 * the Windows account lacks the right to shut the system down; `no-permission`: neither systemd-logind nor a
 * password-free sudo lets the session power off; `unknown-os`: a system the button does not know; `check-failed`: the
 * check itself could not run.
 */
export type ShutdownReadiness = (
  | { isReady: true; os: ShutdownOs; command: readonly string[] }
  | { isReady: false; os: ShutdownOs | 'unknown'; reason: 'no-right' | 'no-permission' | 'no-sleep' | 'no-hibernate' | 'unknown-os' | 'check-failed' }
) & {
  /** The mode it was checked for (0.9.5): one checked for another mode, or before 0.9.5 (shutdown), does not count. */
  mode?: ShutdownMode
}

/** Where the shutdown stands: none, asked for (the pause runs), counting down, or the command is running. */
/** `asking`: the button was pressed and Claude asks the person when (0.11.0). */
export type ShutdownPhase = 'idle' | 'asking' | 'requested' | 'waiting' | 'countdown' | 'shutting'

/**
 * A shutdown planned for a time (0.11.0), kept in the state file: any session with the mod shows it, can cancel it,
 * and fires it at its time should the planning session be gone.
 */
export type ShutdownPlan = {
  id: string
  /** When: never earlier. */
  at: number
  mode: ShutdownMode
  /** The session that planned it, and its folder. */
  by: string
  byFolder: string | null
  /** Its title, where Claude Code reported one (0.11.0): what the bands name it by. */
  byTitle?: string | null
  createdAt: number
  /** The session that fires it: the planner, or one that took it over while the planner was gone. */
  firedBy?: string
  /** When it fired: from then on the shutdown request for all sessions stands. */
  firedAt?: number
}

/** One task of Claude's task list, as the band shows it (local test, 2026-11-25). */
export type TaskEntry = {
  id: string
  subject: string
  /** What the spinner says while it runs ("Running tests"); null where Claude gave none. */
  activeForm: string | null
  status: 'pending' | 'in_progress' | 'completed'
  /** When it was last set to in_progress. */
  startedAt: number | null
}

/** One session's sign of life in the state file, written by that session alone. */
export type LiveSession = {
  /** When it was last written: every 15 seconds, and at each change of its pause. */
  seenAt: number
  /** The last part of its working folder, to name it to the person. */
  folder: string | null
  phase: PausePhase
  /** A turn of its main conversation runs, since when. */
  workingSince: number | null
  /** Background runs in flight when Claude last stopped there, by their description. */
  runs: string[]
  /** A permission prompt or a question waits for the person there. */
  isAwaitingPerson: boolean
  /** The request of another session it has taken up. */
  requestId: string | null
  /** For the sessions overview (0.10.0; absent from earlier versions): since when it is paused, its context and
   * threshold in percent, when its cache lapses, whether keep-warm is on, its model. */
  pausedAt?: number | null
  contextPercent?: number | null
  thresholdPercent?: number | null
  cacheUntil?: number | null
  keepWarm?: boolean
  model?: string | null
  /** The permission mode the classic hooks last reported (0.11.0): a hint, readable from outside. */
  /** The session's title, where Claude Code reported one (0.11.0). */
  title?: string | null
}

/** A request for all sessions, written by the session where Pause or Shutdown was pressed, and by no other. */
export type SessionRequest = {
  id: string
  kind: 'pause' | 'shutdown'
  /** The session that made it, and its folder. */
  by: string
  byFolder: string | null
  /** Its title, where Claude Code reported one (0.11.0): what the bands name it by. */
  byTitle?: string | null
  at: number
  /**
   * `open`: its Claude asks the person; `decided`: the others pause now; `countdown`: the shutdown counts down;
   * `cancelled`: the shutdown was called off, the pauses stay; `resumed`: the work is picked back up everywhere;
   * `withdrawn`: a pause the person kept to its own session; `done`: the computer is going down.
   */
  state: 'open' | 'decided' | 'countdown' | 'cancelled' | 'resumed' | 'withdrawn' | 'done'
  decidedAt: number | null
  /** Per other session with running work: end its runs now, or wait for them. */
  decisions: Record<string, RunsDecision>
  /** For a shutdown: what the computer does, as the making session's option says (0.9.5; absent before: shut down). */
  mode?: ShutdownMode
  /** A shutdown made from a plan: the time it was planned for (0.11.0). Its countdown is short: nobody is there. */
  scheduledFor?: number
  /** Cancelled by the person (0.11.0): the sessions it paused carry on by themselves. Not so after waking from standby. */
  isCalledOff?: boolean
  countdownUntil: number | null
}

export type RunsDecision = 'end' | 'wait'

declare module 'claude-code' {
  interface PluginState {
    'cache-weather-and-pause-resume': {
      lastResponseAt: number | null
      ttl: Ttl | null
      hitRate: number | null
      context: ContextFill | null
      /** The window the session compacts at (0.12.6), from its context breakdown. */
      compactWindow: number | null
      threshold: Threshold | null
      now: number
      transcriptPath: string | null
      compactPhase: CompactPhase
      pausePhase: PausePhase
      /** When the pause was asked for. */
      pauseRequestedAt: number | null
      /** When the session went into the pause. */
      pausedAt: number | null
      /** Whether the model has the pause request in front of it (false while an appended row waits for the next request). */
      pauseDelivered: boolean
      /** Background tasks still in flight when Claude last stopped while pausing. */
      pauseTasksLeft: number | null
      /** Whether a turn of the main conversation runs now. */
      turnRunning: boolean
      /** Claude's task list as the task tools last left it (TaskCreate, TaskUpdate, TaskList, TodoWrite): local test. */
      taskList: TaskEntry[]
      /** Since when every task of the list is done; null while one is open. */
      tasksDoneAt: number | null
      /** When each background run in flight was first seen at a stop, by its description (local test). */
      runsSeenAt: Record<string, number>
      /** Whether the task row's "!" was pressed in this folder, or a run with an estimate was seen there: no "!". */
      estimateRuleAsked: boolean
      /** The background runs in flight that are subagents (by description): no "!" for them, their words are short. */
      agentRuns: string[]
      /** Shell commands of the main conversation running in the foreground now: shown from 10 seconds on. */
      foregroundRuns: { id: string; words: string; startedAt: number }[]
      /** Runs whose notice said they ended, by description: when, whether they completed, when they were seen first. */
      runsEnded: Record<string, { at: number; isDone: boolean; seenAt: number | null }>
      /** The session's id, the key its pause is kept under in the state file. */
      sessionId: string | null
      /** The language the band and the pause texts use, once session.start has read the settings. */
      language: 'de' | 'en' | null
      /** Whether keep-warm is on: the person's choice alone, kept on disk. */
      keepWarm: boolean
      /** When a request last read or wrote the cache: the conversation's own, or a keep-warm refresh. */
      cacheUsedAt: number | null
      /** The last request that was no refresh, or keep-warm switched on: the idle span counts from here. */
      activeAt: number | null
      keepWarmNote: KeepWarmNote | null
      /**
       * When a compaction or a switch of model left the conversation without a cache (0.10.3): the band shows it
       * expired from then on, until the next response writes the new one. Null otherwise.
       */
      cacheGoneAt: number | null
      /** The usage windows the last response reported (0.10.0): empty off a subscription. */
      usageWindows: { kind: string; percentUsed: number; resetsAt?: string }[]
      /** Refreshes since the last request that was none. */
      keepWarmRefreshes: number
      /** What those refreshes cost, in input tokens' worth, until a balance is drawn (0.10.0). */
      keepWarmSpent: number
      /** A permission prompt (or an MCP server's form) waits for the person (0.10.2): what a pause asks them to answer. */
      isAwaitingApproval: boolean
      /** The planned shutdown as the state file holds it (0.11.0), for the band to draw. */
      shutdownPlan: ShutdownPlan | null
      /** The plan this session was told of, and reminded of (0.11.0). */
      planNotedId: string | null
      planRemindedId: string | null
      /** The plan the model was told of (0.11.0): it hears when that one is cancelled. */
      planTold: { id: string; mode: ShutdownMode } | null
      /** A cancelled plan's note not yet handed to the model: it goes with the next turn. */
      planCancelPending: ShutdownMode | null
      /** The other session's shutdown this band asked to cancel (0.11.0): its countdown no longer shows here. */
      shutdownCancelAsked: string | null
      /** The session's title as Claude Code last reported it (session start, each prompt); null where it reports none. */
      sessionTitle: string | null
      /** The session's permission mode, from the classic hooks (0.11.0): whether an ask comes up as a prompt. */
      /** The model the main conversation's last request named: it sets what a cache read costs. */
      mainModel: string | null
      /** How many tokens the context grew by in each of the last turns that grew it (0.10.0, the forecast). */
      turnGrowths: number[]
      /** The context's tokens when the last turn ended. */
      lastTurnContext: number | null
      /** The sessions the overview shows (0.10.0): the signs of life alive, this session's first. */
      sessionsView: { id: string; isSelf: boolean; entry: LiveSession }[]
      /** Whether Claude waits for the person: a permission prompt or a question is open. Keep-warm counts it as idle. */
      isAwaitingPerson: boolean
      /** Whether and how the computer can be shut down unattended; null until the session start has checked. */
      shutdownReadiness: ShutdownReadiness | null
      /** Whether a press of Shutdown waits for the check it set off: the status row says so meanwhile. */
      isCheckingShutdown: boolean
      shutdownPhase: ShutdownPhase
      /** When the countdown ends and the command runs. */
      shutdownAt: number | null
      /** Since when a turn of the main conversation runs; null between turns. Another session's question names it. */
      workingSince: number | null
      /** The background runs in flight when Claude last stopped, by description. */
      backgroundRuns: string[]
      /** Whether the band turns question dialogs away: the pause's question is asked, or another session paused it. */
      questionsClosed: boolean
      /** The request for all sessions this session made, or follows. */
      sessionRequest: SessionRequest | null
      /** Whether this session made the request (own) or another one did (foreign). */
      requestRole: 'own' | 'foreign' | null
      /** The other sessions this session's request listed for the person's answer, by id. */
      listedSessions: string[]
      /** The request of another session that paused this one. */
      pausedByRequest: string | null
      /** Whether that pause found the session idle and took it without a prompt. */
      isIdlePause: boolean
      /** The folders of the sessions the shutdown still waits for. */
      waitingSessions: string[]
      /** Sessions at work without the mod, which the shutdown cannot pause. */
      sessionsWithoutMod: number
    }
  }
}
