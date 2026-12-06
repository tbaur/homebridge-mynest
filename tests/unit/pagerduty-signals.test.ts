/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The copied signal-store writer, against a real SQLite file.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as Sqlite from 'node:sqlite'

import { PagerDutySignals } from '../../src/pagerduty-signals'
import { PLUGIN_NAME } from '../../src/settings'

const sqlite = typeof process.getBuiltinModule === 'function'
  ? process.getBuiltinModule('node:sqlite') as typeof Sqlite | undefined
  : undefined
const describeWithSqlite = sqlite ? describe : describe.skip

interface SignalRow {
  plugin: string
  signal: string
  active: number
  severity: string
  summary: string
  updated_at: number
}

describeWithSqlite('PagerDutySignals', () => {
  let storagePath: string
  let warn: jest.Mock
  let signals: PagerDutySignals

  const storeDir = (): string => join(storagePath, 'homebridge-pagerduty')
  const interfaceDir = (): string => join(storeDir(), 'signals-2026-10-24')
  const storeFile = (): string => join(interfaceDir(), 'signals.sqlite')

  const readRows = (): SignalRow[] => {
    const db = new sqlite!.DatabaseSync(storeFile())
    try {
      return db.prepare('SELECT * FROM signals ORDER BY signal').all() as unknown as SignalRow[]
    } finally {
      db.close()
    }
  }

  beforeEach(() => {
    storagePath = mkdtempSync(join(tmpdir(), 'mynest-signals-'))
    warn = jest.fn()
    signals = new PagerDutySignals({ plugin: PLUGIN_NAME, storagePath, log: { warn } })
  })

  afterEach(() => {
    signals.close()
    rmSync(storagePath, { recursive: true, force: true })
  })

  it('creates both store directories with mode 0700 and the file with mode 0600', () => {
    signals.write('smoke', { active: false, severity: 'critical', summary: 'A Nest Protect detects smoke.' })

    expect(statSync(storeDir()).mode & 0o777).toBe(0o700)
    expect(statSync(interfaceDir()).mode & 0o777).toBe(0o700)
    expect(statSync(storeFile()).mode & 0o777).toBe(0o600)
  })

  it('writes a row that a separate connection reads back', () => {
    signals.write('auth-failed', { active: true, severity: 'error', summary: 'Google rejected the sign-in.' })

    expect(readRows()).toEqual([
      expect.objectContaining({
        plugin: PLUGIN_NAME,
        signal: 'auth-failed',
        active: 1,
        severity: 'error',
        summary: 'Google rejected the sign-in.',
      }),
    ])
  })

  it('does not rewrite a signal whose state has not changed', () => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000)
    signals.write('co', { active: true, severity: 'critical', summary: 'A Nest Protect detects carbon monoxide.' })
    nowSpy.mockReturnValue(2_000)
    signals.write('co', { active: true, severity: 'critical', summary: 'A Nest Protect detects carbon monoxide.' })
    nowSpy.mockRestore()

    expect(readRows()[0]?.updated_at).toBe(1_000)
  })

  it('stores a newline in a summary as a space', () => {
    signals.write('smoke', { active: true, severity: 'critical', summary: 'A Nest Protect\ndetects smoke.' })

    expect(readRows()[0]?.summary).toBe('A Nest Protect detects smoke.')
  })

  it('leaves the row in place when the connection closes', () => {
    signals.write('smoke', { active: true, severity: 'critical', summary: 'A Nest Protect detects smoke.' })
    signals.close()

    expect(readRows()).toEqual([expect.objectContaining({ signal: 'smoke', active: 1 })])
  })

  it('creates nothing and warns once when node:sqlite is unavailable', () => {
    const spy = jest.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined)
    try {
      signals.write('smoke', { active: true, severity: 'critical', summary: 'A Nest Protect detects smoke.' })
      signals.write('co', { active: true, severity: 'critical', summary: 'A Nest Protect detects carbon monoxide.' })
    } finally {
      spy.mockRestore()
    }

    expect(existsSync(storeDir())).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Node 22.13'))
  })

  describe('revision 2', () => {
    /** `<signal> <active> <summary>` for every row. */
    const rowLines = (): string[] => readRows().map((row) => `${row.signal} ${row.active} ${row.summary}`)

    /** The same writer, typed loosely, to pass what a JavaScript caller could. */
    const loose = (): { write(signal: unknown, state: unknown): void } =>
      signals as unknown as { write(signal: unknown, state: unknown): void }

    afterEach(() => {
      jest.useRealTimers()
    })

    it('retries writes that failed while another connection held the store, with one retry and one warning', () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
      signals.write('smoke', { active: false, severity: 'critical', summary: 'Smoke' })
      const other = new sqlite!.DatabaseSync(storeFile())
      other.exec('BEGIN IMMEDIATE')

      signals.write('co', { active: true, severity: 'critical', summary: 'CO' })
      signals.write('auth-failed', { active: true, severity: 'error', summary: 'Stopped' })
      other.exec('COMMIT')
      other.close()
      expect(rowLines()).toEqual(['smoke 0 Smoke'])
      expect(warn).toHaveBeenCalledTimes(1)

      jest.advanceTimersByTime(5_000)

      expect(rowLines()).toEqual(['auth-failed 1 Stopped', 'co 1 CO', 'smoke 0 Smoke'])
    })

    it('retries when the store file is not a database, once it is replaced', () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
      mkdirSync(interfaceDir(), { recursive: true, mode: 0o700 })
      writeFileSync(storeFile(), 'not a database '.repeat(100), { mode: 0o600 })

      signals.write('smoke', { active: true, severity: 'critical', summary: 'Smoke' })
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('trying again'))

      rmSync(storeFile())
      jest.advanceTimersByTime(5_000)

      expect(rowLines()).toEqual(['smoke 1 Smoke'])
    })

    it('warns once for each signal it cannot write, and writes the rest', () => {
      signals.write('Bad Name', { active: true, severity: 'critical', summary: 'x' })
      loose().write('co', { active: true, severity: 'urgent', summary: 'CO' })
      signals.write('Bad Name', { active: true, severity: 'critical', summary: 'x' })
      signals.write('smoke', { active: true, severity: 'critical', summary: 'Smoke' })

      expect(warn).toHaveBeenCalledTimes(2)
      expect(warn).toHaveBeenNthCalledWith(1, expect.stringContaining('"Bad Name"'))
      expect(warn).toHaveBeenNthCalledWith(2, expect.stringContaining('co'))
      expect(rowLines()).toEqual(['smoke 1 Smoke'])
    })

    it('writes the signal name for an empty or missing summary, reads active as truthy, and never throws', () => {
      signals.write('smoke', { active: true, severity: 'critical', summary: '' })
      expect(() => loose().write('co', { active: 1, severity: 'critical' })).not.toThrow()
      expect(() => loose().write('auth-failed', undefined)).not.toThrow()
      expect(() => loose().write(42, { active: true, severity: 'error', summary: 'x' })).not.toThrow()

      expect(rowLines()).toEqual(['co 1 co', 'smoke 1 smoke'])
      expect(warn).toHaveBeenCalledTimes(2)
    })

    it('cuts a long summary at 1024 UTF-16 units without splitting a character', () => {
      signals.write('smoke', { active: true, severity: 'critical', summary: `${'a'.repeat(1023)}🔥 and more` })

      expect(readRows()[0]?.summary).toBe('a'.repeat(1023))
    })

    it('turns itself off with one warning when the plugin name is not a package name', () => {
      const misnamed = new PagerDutySignals({ plugin: 'Homebridge-MyNest', storagePath, log: { warn } })
      misnamed.write('smoke', { active: true, severity: 'critical', summary: 'Smoke' })
      misnamed.write('co', { active: true, severity: 'critical', summary: 'CO' })
      misnamed.close()

      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('not an npm package name'))
      expect(readdirSync(storagePath)).toEqual([])
    })

    it('writes every signal again into a store that was deleted while it ran', () => {
      signals.write('smoke', { active: true, severity: 'critical', summary: 'Smoke' })
      rmSync(storeDir(), { recursive: true })

      signals.write('co', { active: true, severity: 'critical', summary: 'CO' })

      expect(rowLines()).toEqual(['co 1 CO', 'smoke 1 Smoke'])
    })

    it('clearExcept resolves an active signal that this run wrote and no longer lists', () => {
      signals.write('smoke', { active: true, severity: 'critical', summary: 'Smoke' })
      signals.write('co', { active: true, severity: 'critical', summary: 'CO' })
      signals.clearExcept(['co'])

      expect(rowLines()).toEqual(['co 1 CO', 'smoke 0 Smoke'])
    })

    it('clearExcept resolves, after a restart, the active signals that are not listed', () => {
      signals.write('smoke', { active: true, severity: 'critical', summary: 'Smoke' })
      signals.write('co', { active: true, severity: 'critical', summary: 'CO' })
      signals.close()

      signals = new PagerDutySignals({ plugin: PLUGIN_NAME, storagePath, log: { warn } })
      signals.clearExcept(['co'])

      expect(rowLines()).toEqual(['co 1 CO', 'smoke 0 Smoke'])
      expect(warn).not.toHaveBeenCalled()
    })

    it('clearExcept retries when it could not read the store, and never creates one', () => {
      signals.clearExcept([])
      expect(existsSync(storeDir())).toBe(false)

      signals.write('smoke', { active: true, severity: 'critical', summary: 'Smoke' })
      signals.close()
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
      chmodSync(storeFile(), 0o000)
      signals = new PagerDutySignals({ plugin: PLUGIN_NAME, storagePath, log: { warn } })

      signals.clearExcept([])
      chmodSync(storeFile(), 0o600)
      expect(rowLines()).toEqual(['smoke 1 Smoke'])

      jest.advanceTimersByTime(5_000)

      expect(rowLines()).toEqual(['smoke 0 Smoke'])
      expect(warn).toHaveBeenCalledTimes(1)
    })
  })
})
