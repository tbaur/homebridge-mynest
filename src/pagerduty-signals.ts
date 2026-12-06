import { closeSync, existsSync, mkdirSync, openSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type * as Sqlite from 'node:sqlite'

// homebridge-pagerduty signal writer.
// Module revision 2. Copy this file unchanged from homebridge-pagerduty's
// docs/SIGNALS-AGENT.md, and update it the same way. Every revision keeps
// working with homebridge-pagerduty.

export type SignalSeverity = 'info' | 'warning' | 'error' | 'critical'

export interface SignalState {
  active: boolean
  severity: SignalSeverity
  summary: string
}

export interface PagerDutySignalsOptions {
  /** This plugin's npm package name, exactly as in package.json. */
  plugin: string
  /** `api.user.storagePath()` */
  storagePath: string
  log: { warn(message: string): void }
}

const STORE_DIR = 'homebridge-pagerduty'
// The signal store interface this module writes. Change it only by copying a
// newer version of this module from homebridge-pagerduty's docs/SIGNALS-AGENT.md.
const INTERFACE_ID = 'signals-2026-10-24'
const STORE_FILE = 'signals.sqlite'
const MAX_SUMMARY_LENGTH = 1024
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]+/g
const SIGNAL_NAME = /^[a-z0-9._-]{1,64}$/
const PLUGIN_NAME = /^[a-z0-9@/._-]{1,128}$/
const SEVERITIES: readonly string[] = ['info', 'warning', 'error', 'critical']
const FIRST_RETRY_MS = 5_000
const LAST_RETRY_MS = 300_000

// The table definition of interface signals-2026-10-24. Every writer must run
// this exact text: the first process to run it defines the table.
const SCHEMA = `PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS signals (
  plugin     TEXT    NOT NULL CHECK (length(plugin) BETWEEN 1 AND 128 AND plugin NOT GLOB '*[^a-z0-9@/._-]*'),
  signal     TEXT    NOT NULL CHECK (length(signal) BETWEEN 1 AND 64 AND signal NOT GLOB '*[^a-z0-9._-]*'),
  active     INTEGER NOT NULL CHECK (active IN (0, 1)),
  severity   TEXT    NOT NULL CHECK (severity IN ('info', 'warning', 'error', 'critical')),
  summary    TEXT    NOT NULL CHECK (length(summary) BETWEEN 1 AND 1024),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin, signal)
) STRICT;`

const UPSERT = 'INSERT INTO signals (plugin, signal, active, severity, summary, updated_at) VALUES (?, ?, ?, ?, ?, ?) '
  + 'ON CONFLICT (plugin, signal) DO UPDATE SET active = excluded.active, severity = excluded.severity, '
  + 'summary = excluded.summary, updated_at = excluded.updated_at'

const ACTIVE_ROWS = 'SELECT signal, severity, summary FROM signals WHERE plugin = ? AND active = 1'

/**
 * Writes this plugin's conditions to the homebridge-pagerduty signal store.
 * Never throws. A write that fails is logged once and tried again on its own.
 */
export class PagerDutySignals {
  private readonly options: PagerDutySignalsOptions
  private db: Sqlite.DatabaseSync | undefined
  private opened: { dev: number; ino: number } | undefined
  /** The state each signal should have in the store. */
  private readonly wanted = new Map<string, SignalState>()
  /** What is in the store for each signal, as far as this process knows. */
  private readonly written = new Map<string, string>()
  private readonly warned = new Set<string>()
  private retry: ReturnType<typeof setTimeout> | undefined
  private retryMs = FIRST_RETRY_MS
  private isDisabled = false
  /** The signals to keep, from a clearExcept that has not finished yet. */
  private keep: Set<string> | undefined

  constructor(options: PagerDutySignalsOptions) {
    this.options = options
  }

  /** Record a signal's current state. Skipped when nothing changed since the last write. */
  write(signal: string, state: SignalState): void {
    try {
      if (typeof signal !== 'string' || !SIGNAL_NAME.test(signal)) {
        this.warnOnce(`name:${String(signal)}`, `PagerDuty signal ${String(JSON.stringify(signal)).slice(0, 80)} is not written: `
          + 'a name is 1 to 64 lowercase letters, digits, dot, underscore or hyphen')
        return
      }
      if (typeof state !== 'object' || state === null || !isSeverity(state.severity)) {
        this.warnOnce(`state:${signal}`, `PagerDuty signal ${signal} is not written: its severity must be info, warning, error or critical`)
        return
      }
      // Truthy, as revision 1 read it, so a plugin that passes 1 still pages.
      this.wanted.set(signal, { active: Boolean(state.active), severity: state.severity, summary: cleanSummary(state.summary, signal) })
      this.flush()
    } catch (error) {
      this.warnOnce('store', `PagerDuty signals were not written: ${messageOf(error)}`)
    }
  }

  /**
   * Resolve this plugin's active signals that are not listed. Call it once the
   * plugin knows every signal it owns, for example after its first full device
   * list, so a signal for a device removed while Homebridge was down resolves.
   * Never creates the store.
   */
  clearExcept(signals: Iterable<string>): void {
    try {
      this.keep = new Set(signals)
      this.flush()
    } catch (error) {
      this.warnOnce('store', `PagerDuty signals were not cleared: ${messageOf(error)}`)
    }
  }

  /** Close the connection. Call on Homebridge `shutdown`. Never clears a signal. */
  close(): void {
    clearTimeout(this.retry)
    this.retry = undefined
    this.closeConnection()
  }

  /** Write every signal whose state the store does not have yet. A failure is retried on its own. */
  private flush(): void {
    if (this.isDisabled || !this.pluginNameIsUsable()) {
      return
    }
    try {
      if (this.keep !== undefined) {
        this.markCleared(this.keep)
        this.keep = undefined
      }
      // Nothing to write, unless the store was replaced and needs every signal again.
      const pending = [...this.wanted].some(([signal, state]) => this.written.get(signal) !== fingerprint(state))
      if (!pending && (this.db === undefined || this.isCurrent())) {
        return
      }
      const db = this.connection()
      const upsert = db.prepare(UPSERT)
      for (const [signal, state] of this.wanted) {
        if (this.written.get(signal) !== fingerprint(state)) {
          upsert.run(this.options.plugin, signal, state.active ? 1 : 0, state.severity, state.summary, Date.now())
          this.written.set(signal, fingerprint(state))
        }
      }
      this.warned.delete('store')
      this.retryMs = FIRST_RETRY_MS
    } catch (error) {
      if (!this.isDisabled) {
        this.warnOnce('store', `PagerDuty signals were not written: ${messageOf(error)}; trying again`)
        this.retryLater()
      }
    }
  }

  /** Mark this plugin's active signals that are not in `keep` as cleared, in memory and from the store. */
  private markCleared(keep: ReadonlySet<string>): void {
    for (const [signal, state] of this.wanted) {
      if (!keep.has(signal) && state.active) {
        this.wanted.set(signal, { ...state, active: false })
      }
    }
    if (!existsSync(this.path())) {
      return
    }
    for (const row of this.connection().prepare(ACTIVE_ROWS).all(this.options.plugin)) {
      const { signal, severity, summary } = row
      if (typeof signal === 'string' && !keep.has(signal) && isSeverity(severity)) {
        this.wanted.set(signal, { active: false, severity, summary: cleanSummary(summary, signal) })
      }
    }
  }

  /** The table accepts only a lowercase package name. Anything else would fail every write, so turn off once. */
  private pluginNameIsUsable(): boolean {
    const { plugin } = this.options
    if (typeof plugin === 'string' && PLUGIN_NAME.test(plugin)) {
      return true
    }
    this.isDisabled = true
    this.warnOnce('plugin', `PagerDuty signals are off: ${String(JSON.stringify(plugin)).slice(0, 80)} is not an npm package name`)
    return false
  }

  /** True while the open connection is still on the file at the store's path. */
  private isCurrent(): boolean {
    const now = statSync(this.path(), { throwIfNoEntry: false })
    return this.db !== undefined && now !== undefined && now.dev === this.opened?.dev && now.ino === this.opened.ino
  }

  private retryLater(): void {
    if (this.retry !== undefined || this.isDisabled) {
      return
    }
    this.retry = setTimeout(() => {
      this.retry = undefined
      this.flush()
    }, this.retryMs)
    this.retry.unref()
    this.retryMs = Math.min(this.retryMs * 2, LAST_RETRY_MS)
  }

  /** The open connection, reopened when the file was deleted or replaced, which rewrites every signal. */
  private connection(): Sqlite.DatabaseSync {
    if (this.db !== undefined && this.isCurrent()) {
      return this.db
    }
    this.closeConnection()
    this.written.clear()
    return this.open()
  }

  private open(): Sqlite.DatabaseSync {
    // Loaded here, not imported at the top, so the plugin still loads on a
    // Node version without node:sqlite.
    const sqlite = typeof process.getBuiltinModule === 'function'
      ? process.getBuiltinModule('node:sqlite') as typeof Sqlite | undefined
      : undefined
    if (sqlite === undefined) {
      this.isDisabled = true
      this.warnOnce('store', 'PagerDuty signals need Node 22.13 or later; not writing signals')
      throw new Error('node:sqlite is not available')
    }
    const file = this.path()
    mkdirSync(join(this.options.storagePath, STORE_DIR, INTERFACE_ID), { recursive: true, mode: 0o700 })
    closeSync(openSync(file, 'a', 0o600))
    const db = new sqlite.DatabaseSync(file)
    try {
      db.exec('PRAGMA busy_timeout = 1000')
      db.exec(SCHEMA)
    } catch (error) {
      db.close()
      throw error
    }
    const stats = statSync(file)
    this.db = db
    this.opened = { dev: stats.dev, ino: stats.ino }
    return db
  }

  private closeConnection(): void {
    try {
      this.db?.close()
    } catch {
      // Already closed. Nothing is lost: the next write opens it again.
    }
    this.db = undefined
    this.opened = undefined
  }

  private path(): string {
    return join(this.options.storagePath, STORE_DIR, INTERFACE_ID, STORE_FILE)
  }

  private warnOnce(key: string, message: string): void {
    if (!this.warned.has(key)) {
      this.warned.add(key)
      this.options.log.warn(message)
    }
  }
}

/** Control characters become spaces and the text is capped; empty text becomes the signal name. */
function cleanSummary(summary: unknown, signal: string): string {
  const text = typeof summary === 'string' ? summary.replace(CONTROL_CHARACTERS, ' ') : ''
  const capped = text.length > MAX_SUMMARY_LENGTH ? text.slice(0, MAX_SUMMARY_LENGTH).replace(/[\uD800-\uDBFF]$/, '') : text
  return capped.length > 0 ? capped : signal
}

function fingerprint(state: SignalState): string {
  return `${state.active ? 1 : 0}|${state.severity}|${state.summary}`
}

function isSeverity(value: unknown): value is SignalSeverity {
  return typeof value === 'string' && SEVERITIES.includes(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
