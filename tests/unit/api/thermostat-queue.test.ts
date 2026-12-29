/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Which of two overlapping thermostat changes goes out, and when.
 */

import { ThermostatQueue, WritePace, type QueuedWrite } from '../../../src/api/thermostat-queue'
import type { ThermostatChange } from '../../../src/api/thermostat-write'
import { ApiResponseError, NetworkError } from '../../../src/errors'
import { WRITE_HANG_MS } from '../../../src/settings'

interface OpenWrite {
  readonly change: ThermostatChange
  readonly retries: AbortSignal
  readonly isRepeat: boolean
  readonly accept: () => void
  /** Nest never answers. */
  readonly fail: () => void
  readonly refuse: () => void
}

describe('ThermostatQueue', () => {
  let sent: OpenWrite[]
  let outcomes: Record<string, string>
  let answered: Array<string | undefined>
  let queue: ThermostatQueue
  let readRepeatable: jest.Mock<ThermostatChange, [ThermostatChange]>
  let hasLanded: jest.Mock<boolean | undefined, [ThermostatChange]>

  beforeEach(() => {
    jest.useFakeTimers({ now: 0 })
    sent = []
    outcomes = {}
    answered = []
    readRepeatable = jest.fn((change: ThermostatChange) => change)
    hasLanded = jest.fn((_change: ThermostatChange): boolean | undefined => false)
    queue = createQueue()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  /** Writes stay open until the test answers them. */
  function createQueue(): ThermostatQueue {
    return new ThermostatQueue({
      send: (change, retries, isRepeat) => new Promise((resolve) => {
        sent.push({
          change,
          retries,
          isRepeat,
          accept: () => resolve(change),
          fail: () => resolve(new NetworkError('connection lost')),
          refuse: () => resolve(new ApiResponseError(503, 'Nest 503')),
        })
      }),
      onAnswered: (_change, result) => { answered.push(result instanceof Error ? result.message : undefined) },
      readRepeatable,
      hasLanded,
    })
  }

  const flush = (): Promise<void> => jest.advanceTimersByTimeAsync(0)

  function write(label: string, change: ThermostatChange, options: Partial<QueuedWrite> = {}): QueuedWrite {
    const settle = (failure?: Error): void => { outcomes[label] ??= failure?.message ?? 'done' }
    return { change, requests: [{ ecoOn: change.isEcoActive, settle }], ...options }
  }
  const heat = (celsius: number): ThermostatChange => ({ targetTemperatureLowC: celsius })
  const scene = (celsius: number): QueuedWrite => ({
    change: { ...heat(celsius), isEcoActive: true },
    requests: [...write('target', heat(celsius)).requests, ...eco('eco', true).requests],
  })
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

  it('overtakes a write that hangs, and carries what it asked for', async () => {
    queue.add(write('mode', { mode: 'cool' }))
    await jest.advanceTimersByTimeAsync(WRITE_HANG_MS - 1_000)
    queue.add(write('target', { targetTemperatureHighC: 24 }))
    await jest.advanceTimersByTimeAsync(999)
    expect(sent).toHaveLength(1)

    await jest.advanceTimersByTimeAsync(1)
    expect(sent[0]?.retries.aborted).toBe(true)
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
    expect(sent[0]?.retries.aborted).toBe(false)
    queue.add(write('newer', heat(22)))

    expect(sent).toHaveLength(2)
    expect(sent[0]?.retries.aborted).toBe(true)
  })

  it('sends an Off at once, with everything that is still open', async () => {
    queue.add(write('a', heat(21)))
    queue.add(write('b', heat(22)))
    queue.add(off('off'))

    expect(changes()).toEqual([heat(21), { mode: 'off', targetTemperatureLowC: 22 }])
    expect(sent[0]?.retries.aborted).toBe(true)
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

    expect(changes().slice(1)).toEqual([{ mode: 'off' }, { isEcoActive: true }])
    sent.forEach((write) => write.accept())
    await flush()
    expect(outcomes).toEqual({ off: 'done', eco: 'done' })
  })

  it('does not start an Off over when the same is asked again', async () => {
    queue.add(off('first'))
    await jest.advanceTimersByTimeAsync(WRITE_HANG_MS - 1)
    queue.add(off('second'))
    expect(sent).toHaveLength(1)
    expect(sent[0]?.retries.aborted).toBe(false)

    await jest.advanceTimersByTimeAsync(1)
    expect(sent).toHaveLength(2)
  })

  describe('a scene that also turns Eco on, which is two requests to Nest', () => {
    it.each([
      ['setpoints', 0, { target: 'done' }],
      ['Eco', 1, { eco: 'done' }],
    ])('answers the %s as soon as Nest takes them', async (_label, index, expected) => {
      queue.add(scene(22))
      expect(changes()).toEqual([heat(22), { isEcoActive: true }])
      sent[index]?.accept()
      await flush()

      expect(outcomes).toEqual(expected)
    })

    it('carries only the half that Nest has not taken', async () => {
      queue.add(scene(22))
      sent[0]?.accept()
      await jest.advanceTimersByTimeAsync(WRITE_HANG_MS)
      queue.add(write('high', { targetTemperatureHighC: 27 }))

      expect(changes().slice(2)).toEqual([{ targetTemperatureHighC: 27 }, { isEcoActive: true }])
    })

    it('sends the half that Nest refused along with the next change', async () => {
      queue.add(scene(22))
      queue.add(write('high', { targetTemperatureHighC: 27 }))
      sent[1]?.fail()
      sent[0]?.accept()
      await flush()

      expect(outcomes).toEqual({ target: 'done' })
      expect(changes().slice(2)).toEqual([{ targetTemperatureHighC: 27 }, { isEcoActive: true }])
    })
  })

  describe('after it overtook a write', () => {
    /** An Off that overtook a temperature change, and that Nest has taken. */
    async function overtakeWithOff(): Promise<void> {
      queue.add(write('target', heat(22)))
      queue.add(off('off'))
      sent[1]?.accept()
      await flush()
      expect(outcomes).toEqual({ target: 'done', off: 'done' })
    }
    const OFF_22 = { mode: 'off', targetTemperatureLowC: 22 }

    it('leaves the request to finish, without a retry', () => {
      queue.add(write('target', heat(22)))
      expect(sent[0]?.retries.aborted).toBe(false)
      queue.add(off('off'))

      expect(sent[0]?.retries.aborted).toBe(true)
      expect(sent[1]?.retries.aborted).toBe(false)
    })

    it('sends once more what Nest took before the older one, at once', async () => {
      await overtakeWithOff()
      await jest.advanceTimersByTimeAsync(10 * WRITE_HANG_MS)
      expect(sent).toHaveLength(2)
      sent[0]?.accept()
      await flush()

      expect(changes().slice(2)).toEqual([OFF_22])
      sent[2]?.accept()
      await jest.advanceTimersByTimeAsync(10 * WRITE_HANG_MS)
      expect(sent).toHaveLength(3)
    })

    it('does so too when Nest answers the older one first, because it can have taken that one last', async () => {
      queue.add(write('target', heat(22)))
      queue.add(off('off'))
      sent[0]?.accept()
      await flush()
      expect(outcomes).toEqual({ target: 'done' })
      expect(sent).toHaveLength(2)
      sent[1]?.accept()
      await flush()
      expect(changes().slice(2)).toEqual([OFF_22])
      sent[2]?.accept()
      await flush()

      expect(sent).toHaveLength(3)
    })

    it('sends nothing more when Nest answers the older one first and refuses the newer one', async () => {
      queue.add(write('target', heat(22)))
      queue.add(off('off'))
      sent[0]?.accept()
      await flush()
      sent[1]?.refuse()
      await flush()

      expect(outcomes).toEqual({ target: 'done', off: 'Nest 503' })
      expect(sent).toHaveLength(2)
    })

    it('gives what goes out once more a single attempt', async () => {
      await overtakeWithOff()
      sent[0]?.accept()
      await flush()

      expect(sent.map(({ isRepeat }) => isRepeat)).toEqual([false, false, true])
    })

    it('repeats for each of two older ones that Nest takes later', async () => {
      queue.add(write('first', heat(21)))
      await jest.advanceTimersByTimeAsync(WRITE_HANG_MS)
      queue.add(write('second', heat(22)))
      queue.add(off('off'))
      sent[2]?.accept()
      await flush()
      sent[1]?.accept()
      await flush()
      sent[0]?.accept()
      await flush()
      expect(changes().slice(3)).toEqual([OFF_22])
      sent[3]?.accept()
      await flush()

      expect(changes().slice(4)).toEqual([OFF_22])
    })

    it('sends nothing more when Nest did not take the older one', async () => {
      await overtakeWithOff()
      sent[0]?.fail()
      await flush()

      expect(sent).toHaveLength(2)
    })

    describe('and a report can show that the older one landed', () => {
      const report = async (isLanded: boolean | undefined): Promise<void> => {
        hasLanded.mockReturnValue(isLanded)
        queue.noteReport(() => false)
        await flush()
      }

      it.each([
        ['is still to come', () => undefined],
        ['got lost', () => sent[0]?.fail()],
      ])('sends once more what Nest took since when the answer %s', async (_label, end) => {
        await overtakeWithOff()
        end()
        await flush()
        await report(true)
        expect(hasLanded).toHaveBeenCalledWith(heat(22))
        expect(changes().slice(2)).toEqual([OFF_22])

        // Neither the answer nor another report says anything new.
        sent[2]?.accept()
        sent[0]?.accept()
        await report(true)
        expect(sent).toHaveLength(3)
      })

      it('treats the report as the answer while the newer one is still open', async () => {
        queue.add(write('target', heat(22)))
        queue.add(off('off'))
        await report(true)
        expect(outcomes).toEqual({ target: 'done' })
        sent[1]?.accept()
        await flush()

        expect(changes().slice(2)).toEqual([OFF_22])
      })

      it('asks nothing about one that Nest refused, or that can no longer land', async () => {
        await overtakeWithOff()
        sent[0]?.refuse()
        await flush()
        await report(true)
        expect(hasLanded).not.toHaveBeenCalled()

        queue.add(write('cool', { mode: 'cool' }))
        queue.add(off('again'))
        await report(undefined)
        await report(true)
        expect(hasLanded).toHaveBeenCalledTimes(1)
      })
    })

    it('includes what Nest took since, and waits for what is on its way', async () => {
      await overtakeWithOff()
      queue.add(eco('eco', true))
      sent[2]?.accept()
      await flush()
      queue.add(write('cool', { mode: 'cool' }))
      sent[0]?.accept()
      await flush()
      expect(sent).toHaveLength(4)
      sent[3]?.fail()
      await flush()

      // The change that failed is not part of it.
      expect(changes().slice(4)).toEqual([OFF_22, { isEcoActive: true }])
    })

    it.each([
      [{ isEcoActive: false }, [{ isEcoActive: false }]],
      [{}, []],
    ])('leaves out what is not safe by then, down to %j', async (safe, repeated) => {
      await overtakeWithOff()
      readRepeatable.mockReturnValue(safe)
      sent[0]?.accept()
      await flush()

      expect(readRepeatable).toHaveBeenCalledWith(OFF_22)
      expect(changes().slice(2)).toEqual(repeated)
    })

    it('lets a newer change take over a repeat that hangs, as far as that is safe', async () => {
      await overtakeWithOff()
      sent[0]?.accept()
      await jest.advanceTimersByTimeAsync(WRITE_HANG_MS)
      readRepeatable.mockReturnValue({ mode: 'off' })
      queue.add(write('high', { targetTemperatureHighC: 27 }))

      expect(changes()[3]).toEqual({ mode: 'off', targetTemperatureHighC: 27 })
    })

    it('does nothing any more once it stopped', async () => {
      await overtakeWithOff()
      queue.stop()
      sent[0]?.accept()
      await flush()

      expect(sent).toHaveLength(2)
      expect(jest.getTimerCount()).toBe(0)
    })
  })

  describe('when a report comes before the answer', () => {
    const TAKEN = (): boolean => true

    it('answers a write that Nest took, and gives it no retry', async () => {
      queue.add(write('mode', { mode: 'heat' }))
      queue.noteReport(() => false)
      expect(outcomes).toEqual({})
      queue.noteReport(TAKEN)

      expect(outcomes).toEqual({ mode: 'done' })
      expect(sent[0]?.retries.aborted).toBe(true)
      expect(queue.pending).toEqual({})
      sent[0]?.accept()
      await flush()
      expect(sent).toHaveLength(1)
    })

    it('still sends the newer one once more when Nest takes that write only later', async () => {
      queue.add(write('mode', { mode: 'heat' }))
      queue.noteReport(TAKEN)
      queue.add(off('off'))
      sent[1]?.accept()
      await flush()
      sent[0]?.accept()
      await flush()

      expect(changes()[2]).toEqual({ mode: 'off' })
    })

    it('gives up a write, and a mode that waits, when somebody changed the mode', () => {
      queue.add(write('mode', { mode: 'heat' }))
      queue.add(write('again', { mode: 'heat' }))
      queue.noteReport(() => new Error('changed somewhere else'))

      expect(outcomes).toEqual({ mode: 'changed somewhere else', again: 'changed somewhere else' })
      expect(sent).toHaveLength(1)
    })

    it('goes on with a temperature that waits', () => {
      queue.add(write('mode', { mode: 'heat' }))
      queue.add(write('next', heat(22)))
      queue.noteReport(() => new Error('changed somewhere else'))

      expect(outcomes).toEqual({ mode: 'changed somewhere else' })
      expect(changes()[1]).toEqual(heat(22))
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

    expect(outcomes).toEqual({ a: 'connection lost', b: 'connection lost' })
    expect(answered).toEqual(['connection lost'])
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
    expect(sent[0]?.retries.aborted).toBe(true)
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

      expect(outcomes).toEqual({ 'room 0': 'connection lost', 'room 1': 'done', 'room 2': 'done', 'room 3': 'done' })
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
