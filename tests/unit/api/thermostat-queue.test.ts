/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Which of two overlapping thermostat changes goes out, and when.
 */

import { ThermostatQueue, WritePace, type QueuedWrite, type WriteFailures } from '../../../src/api/thermostat-queue'
import type { ThermostatChange } from '../../../src/api/thermostat-write'
import { WRITE_HANG_MS } from '../../../src/settings'

interface OpenWrite {
  readonly change: ThermostatChange
  readonly signal: AbortSignal
  readonly accept: () => void
  readonly fail: (part?: keyof WriteFailures) => void
}

describe('ThermostatQueue', () => {
  let sent: OpenWrite[]
  let outcomes: Record<string, string>
  let answered: Array<string | undefined>
  let queue: ThermostatQueue
  let readRepeatable: jest.Mock<ThermostatChange, [ThermostatChange]>

  beforeEach(() => {
    jest.useFakeTimers({ now: 0 })
    sent = []
    outcomes = {}
    answered = []
    readRepeatable = jest.fn((change: ThermostatChange) => change)
    queue = createQueue()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  /** Writes stay open until the test answers them. An ended one fails, as a request does. */
  function createQueue(): ThermostatQueue {
    return new ThermostatQueue({
      send: (change, signal) => new Promise((resolve) => {
        const failAll = (message: string): void => resolve({ setpoints: new Error(message), eco: new Error(message) })
        signal.addEventListener('abort', () => failAll('aborted'))
        sent.push({
          change,
          signal,
          accept: () => resolve({}),
          fail: (part) => part ? resolve({ [part]: new Error('Nest 503') }) : failAll('Nest 503'),
        })
      }),
      onAnswered: (_change, failure) => { answered.push(failure?.message) },
      readRepeatable,
    })
  }

  const flush = (): Promise<void> => jest.advanceTimersByTimeAsync(0)

  function write(label: string, change: ThermostatChange, options: Partial<QueuedWrite> = {}): QueuedWrite {
    const settle = (failure?: Error): void => { outcomes[label] = failure?.message ?? 'done' }
    return { change, requests: [{ ecoOn: change.isEcoActive, settle }], ...options }
  }
  const heat = (celsius: number): ThermostatChange => ({ targetTemperatureLowC: celsius })
  const off = (label: string): QueuedWrite => write(label, { mode: 'off' })
  const eco = (label: string, isEcoActive: boolean, options: Partial<QueuedWrite> = {}): QueuedWrite => (
    write(label, { isEcoActive }, options)
  )
  const changes = (): ThermostatChange[] => sent.map(({ change }) => change)

  it('has one write out, and one that every later change joins', async () => {
    queue.add(write('a', heat(21)))
    queue.add(write('b', heat(22)))
    queue.add(write('c', { targetTemperatureHighC: 27 }))
    queue.add(write('d', heat(23)))
    expect(changes()).toEqual([heat(21)])
    expect(queue.pending).toEqual({ targetTemperatureLowC: 23, targetTemperatureHighC: 27 })

    sent[0]?.accept()
    await flush()
    expect(outcomes).toEqual({ a: 'done' })
    expect(changes()).toEqual([heat(21), { targetTemperatureLowC: 23, targetTemperatureHighC: 27 }])
    sent[1]?.accept()
    await flush()

    expect(outcomes).toEqual({ a: 'done', b: 'done', c: 'done', d: 'done' })
    expect(queue.pending).toEqual({})
  })

  it('ends a write that hangs, and sends what it asked for along with the next one', async () => {
    queue.add(write('mode', { mode: 'cool' }))
    await jest.advanceTimersByTimeAsync(WRITE_HANG_MS - 1_000)
    queue.add(write('target', { targetTemperatureHighC: 24 }))
    await jest.advanceTimersByTimeAsync(999)
    expect(sent).toHaveLength(1)

    await jest.advanceTimersByTimeAsync(1)
    expect(sent[0]?.signal.aborted).toBe(true)
    expect(changes()[1]).toEqual({ mode: 'cool', targetTemperatureHighC: 24 })
    expect(outcomes).toEqual({})
    sent[1]?.accept()
    await flush()

    expect(outcomes).toEqual({ mode: 'done', target: 'done' })
    expect(answered).toEqual([undefined])
  })

  it('does not wait at all for a write that has hung for long', async () => {
    queue.add(write('older', heat(21)))
    await jest.advanceTimersByTimeAsync(WRITE_HANG_MS)
    expect(sent[0]?.signal.aborted).toBe(false)
    queue.add(write('newer', heat(22)))

    expect(sent).toHaveLength(2)
    expect(sent[0]?.signal.aborted).toBe(true)
  })

  it('sends an Off at once, with everything that is still open', async () => {
    queue.add(write('a', heat(21)))
    queue.add(write('b', heat(22)))
    queue.add(off('off'))

    expect(changes()).toEqual([heat(21), { mode: 'off', targetTemperatureLowC: 22 }])
    expect(sent[0]?.signal.aborted).toBe(true)
    sent[1]?.accept()
    await flush()
    expect(outcomes).toEqual({ a: 'done', b: 'done', off: 'done' })
  })

  it.each([
    ['hangs', () => jest.advanceTimersByTimeAsync(WRITE_HANG_MS)],
    ['fails', async () => { sent[0]?.fail(); await flush() }],
  ])('does not lose an Off that %s while something newer waits', async (_label, spoil) => {
    queue.add(off('off'))
    queue.add(eco('eco', true))
    await spoil()

    expect(changes()[1]).toEqual({ mode: 'off', isEcoActive: true })
    sent[1]?.accept()
    await flush()
    expect(outcomes).toEqual({ off: 'done', eco: 'done' })
  })

  it('does not start an Off over when the same is asked again', async () => {
    queue.add(off('first'))
    await jest.advanceTimersByTimeAsync(WRITE_HANG_MS - 1)
    queue.add(off('second'))
    expect(sent).toHaveLength(1)
    expect(sent[0]?.signal.aborted).toBe(false)

    await jest.advanceTimersByTimeAsync(1)
    expect(sent).toHaveLength(2)
  })

  it.each([
    ['setpoints', { target: 'Nest 503', eco: 'done' }],
    ['eco', { target: 'done', eco: 'Nest 503' }],
  ] as const)('answers the other request when Nest refuses only the %s', async (part, expected) => {
    const { requests } = write('target', heat(22))
    queue.add({ change: { ...heat(22), isEcoActive: true }, requests: [...requests, ...eco('eco', true).requests] })
    sent[0]?.fail(part)
    await flush()

    expect(outcomes).toEqual(expected)
  })

  it('sends only the part that Nest refused along with the next one', async () => {
    const { requests } = write('target', heat(22))
    queue.add({ change: { ...heat(22), isEcoActive: true }, requests: [...requests, ...eco('eco', true).requests] })
    queue.add(write('high', { targetTemperatureHighC: 27 }))
    sent[0]?.fail('eco')
    await flush()

    expect(outcomes).toEqual({ target: 'done' })
    expect(changes()[1]).toEqual({ targetTemperatureHighC: 27, isEcoActive: true })
  })

  describe('after it ended a write that Nest can still finish', () => {
    /** An Off that ended a temperature change, and that Nest has taken. */
    async function endWithOff(): Promise<void> {
      queue.add(write('target', heat(22)))
      await jest.advanceTimersByTimeAsync(500)
      queue.add(off('off'))
      sent[1]?.accept()
      await flush()
      expect(outcomes).toEqual({ target: 'done', off: 'done' })
    }

    it('sends once more what Nest took since', async () => {
      await endWithOff()
      await jest.advanceTimersByTimeAsync(WRITE_HANG_MS - 1)
      expect(sent).toHaveLength(2)

      await jest.advanceTimersByTimeAsync(1)
      expect(changes()[2]).toEqual({ mode: 'off', targetTemperatureLowC: 22 })
      sent[2]?.accept()
      await jest.advanceTimersByTimeAsync(WRITE_HANG_MS * 2)
      expect(sent).toHaveLength(3)
    })

    it('still does when something newer goes out in between, and includes that', async () => {
      await endWithOff()
      queue.add(eco('eco', true))
      sent[2]?.accept()
      await jest.advanceTimersByTimeAsync(WRITE_HANG_MS)

      expect(changes().slice(2)).toEqual([
        { isEcoActive: true },
        { mode: 'off', targetTemperatureLowC: 22, isEcoActive: true },
      ])
    })

    it('leaves out what HomeKit was told that it failed', async () => {
      await endWithOff()
      queue.add(write('cool', { mode: 'cool' }))
      sent[2]?.fail()
      await jest.advanceTimersByTimeAsync(WRITE_HANG_MS)

      expect(changes()[3]).toEqual({ mode: 'off', targetTemperatureLowC: 22 })
    })

    it('waits for the write that is on its way by then', async () => {
      await endWithOff()
      await jest.advanceTimersByTimeAsync(WRITE_HANG_MS - 1_000)
      queue.add(eco('eco', true))
      await jest.advanceTimersByTimeAsync(2_000)
      expect(sent).toHaveLength(3)
      expect(sent[2]?.signal.aborted).toBe(false)

      sent[2]?.accept()
      await flush()
      expect(sent).toHaveLength(4)
    })

    it.each([
      [{ isEcoActive: false }, [{ isEcoActive: false }]],
      [{}, []],
    ])('leaves out what is not safe by then, down to %j', async (safe, repeated) => {
      await endWithOff()
      readRepeatable.mockReturnValue(safe)
      await jest.advanceTimersByTimeAsync(WRITE_HANG_MS)

      expect(readRepeatable).toHaveBeenCalledWith({ mode: 'off', targetTemperatureLowC: 22 })
      expect(changes().slice(2)).toEqual(repeated)
    })

    it('does not once it stopped', async () => {
      await endWithOff()
      queue.stop()

      expect(jest.getTimerCount()).toBe(0)
    })
  })

  describe('when a report comes before the answer', () => {
    it('answers a write that landed, and does not send it again', async () => {
      queue.add(write('mode', { mode: 'heat' }))
      queue.noteReport(() => false)
      expect(outcomes).toEqual({})
      queue.noteReport((change) => change.mode === 'heat')

      expect(outcomes).toEqual({ mode: 'done' })
      expect(sent[0]?.signal.aborted).toBe(true)
      await flush()
      expect(queue.pending).toEqual({})
    })

    it('gives up one that must not be sent again, and goes on with the next', () => {
      queue.add(write('mode', { mode: 'heat' }))
      queue.add(write('target', heat(22)))
      queue.noteReport(() => new Error('changed somewhere else'))

      expect(outcomes).toEqual({ mode: 'changed somewhere else' })
      expect(changes()[1]).toEqual(heat(22))
    })

    it('does not take the report of an ended write for its own', async () => {
      queue.add(write('older', { mode: 'heat' }))
      await jest.advanceTimersByTimeAsync(WRITE_HANG_MS)
      queue.add(write('newer', { mode: 'heat' }))
      queue.noteReport(() => true)

      expect(outcomes).toEqual({})
    })
  })

  it('says that an Eco position failed when something newer replaced it', async () => {
    queue.add(write('a', heat(21)))
    queue.add(eco('on', true))
    queue.add(write('target', { ...heat(22), isEcoActive: false }))
    expect(outcomes).toEqual({ on: 'replaced by a newer change' })

    sent[0]?.accept()
    await flush()
    expect(changes()[1]).toEqual({ targetTemperatureLowC: 22, isEcoActive: false })
  })

  it('reports every request in a write as failed when nothing newer takes over', async () => {
    queue.add(write('a', heat(21)))
    queue.add(write('b', heat(22)))
    sent[0]?.fail()
    await flush()
    expect(outcomes).toEqual({})
    sent[1]?.fail()
    await flush()

    expect(outcomes).toEqual({ a: 'Nest 503', b: 'Nest 503' })
    expect(answered).toEqual(['Nest 503'])
    expect(sent).toHaveLength(2)
  })

  it('answers everything and leaves nothing behind when it stops', async () => {
    queue.add(write('a', heat(21)))
    queue.add(write('b', heat(22)))
    queue.stop()
    queue.add(write('c', heat(23)))
    await jest.advanceTimersByTimeAsync(WRITE_HANG_MS)

    expect(Object.keys(outcomes)).toEqual(['a', 'b', 'c'])
    expect(Object.values(outcomes)).not.toContain('done')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.signal.aborted).toBe(true)
    expect(jest.getTimerCount()).toBe(0)
  })

  describe('with a pace', () => {
    it('lets a few out at a time, oldest first', async () => {
      const pace = new WritePace(2)
      const rooms = [queue, createQueue(), createQueue(), createQueue()]
      rooms.forEach((room, index) => room.add(eco(`room ${index}`, true, { pace })))
      expect(sent).toHaveLength(2)

      sent[0]?.fail()
      await flush()
      expect(sent).toHaveLength(3)
      sent[1]?.accept()
      sent[2]?.accept()
      await flush()
      sent[3]?.accept()
      await flush()

      expect(outcomes).toEqual({ 'room 0': 'Nest 503', 'room 1': 'done', 'room 2': 'done', 'room 3': 'done' })
    })

    it('does not keep the others waiting for one that is busy', () => {
      const pace = new WritePace(1)
      queue.add(write('busy', heat(21)))
      queue.add(eco('room 0', true, { pace }))
      createQueue().add(eco('room 1', true, { pace }))

      expect(changes()).toEqual([heat(21), { isEcoActive: true }])
    })

    it('sends a newer change at once, although the command was still waiting for its place', () => {
      const pace = new WritePace(1)
      createQueue().add(eco('room 0', true, { pace }))
      queue.add(eco('room 1', true, { pace }))
      queue.add(eco('own switch', false))

      expect(outcomes).toEqual({ 'room 1': 'replaced by a newer change' })
      expect(changes()).toEqual([{ isEcoActive: true }, { isEcoActive: false }])
    })
  })
})
