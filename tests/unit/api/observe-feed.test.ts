/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview When readings from the Observe stream stop being current.
 *
 * Both mistakes are visible in the Home app. Too early, and every stream
 * recycle flashes "No Response". Too late, and yesterday's temperature is
 * shown as today's. It is judged per device, because a reconnect after an outage
 * can name part of the house and leave the rest out.
 */

import { ObserveFeedClock } from '../../../src/api/observe-feed'
import { FEED_LOSS_GRACE_MS } from '../../../src/settings'

const ONE = 'DEVICE_0001'
const TWO = 'DEVICE_0002'

describe('ObserveFeedClock', () => {
  it('is not current before Nest has sent any data for the device', () => {
    const clock = new ObserveFeedClock()

    expect(clock.isCurrent(ONE, 0)).toBe(false)
    clock.noteSessionEnd(0)
    expect(clock.isCurrent(ONE, 0)).toBe(false)
  })

  it('stays current for as long as the session that named the device is open', () => {
    const clock = new ObserveFeedClock()
    clock.noteDeviceData(ONE, 'backplate_temperature')

    expect(clock.isCurrent(ONE, FEED_LOSS_GRACE_MS * 10)).toBe(true)
  })

  it('stays current through the grace after the session ends, then stops', () => {
    const clock = new ObserveFeedClock()
    clock.noteDeviceData(ONE, 'backplate_temperature')
    clock.noteSessionEnd(1_000)

    expect(clock.isCurrent(ONE, 1_000 + FEED_LOSS_GRACE_MS)).toBe(true)
    expect(clock.isCurrent(ONE, 1_001 + FEED_LOSS_GRACE_MS)).toBe(false)
  })

  it('does not restart the grace for reconnects that deliver nothing', () => {
    const clock = new ObserveFeedClock()
    clock.noteDeviceData(ONE, 'backplate_temperature')
    clock.noteSessionEnd(0)
    clock.noteSessionEnd(FEED_LOSS_GRACE_MS)

    expect(clock.isCurrent(ONE, FEED_LOSS_GRACE_MS + 1)).toBe(false)
  })

  it('is current again as soon as a session names the device, and only that device', () => {
    const clock = new ObserveFeedClock()
    clock.noteDeviceData(ONE, 'backplate_temperature')
    clock.noteDeviceData(TWO, 'backplate_temperature')
    clock.noteSessionEnd(0)
    clock.noteDeviceData(ONE, 'backplate_temperature')

    expect(clock.isCurrent(TWO, FEED_LOSS_GRACE_MS)).toBe(true)
    expect(clock.isCurrent(ONE, FEED_LOSS_GRACE_MS * 2)).toBe(true)
    expect(clock.isCurrent(TWO, FEED_LOSS_GRACE_MS * 2)).toBe(false)
  })

  it('waits for the mode and setpoints of a thermostat before it is current again', () => {
    const clock = new ObserveFeedClock()
    clock.noteDeviceData(ONE, 'backplate_temperature')
    expect(clock.isCurrent(ONE, 0)).toBe(true)
    clock.noteDeviceData(ONE, 'target_temperature_settings')
    clock.noteSessionEnd(0)

    clock.noteDeviceData(ONE, 'backplate_temperature')
    expect(clock.isCurrent(ONE, FEED_LOSS_GRACE_MS)).toBe(true)
    expect(clock.isCurrent(ONE, FEED_LOSS_GRACE_MS + 1)).toBe(false)

    clock.noteDeviceData(ONE, 'target_temperature_settings')
    expect(clock.isCurrent(ONE, FEED_LOSS_GRACE_MS + 1)).toBe(true)
  })

  it('tells when the next device runs out', () => {
    const clock = new ObserveFeedClock()
    expect(clock.nextExpiryAt(0)).toBeNull()

    clock.noteDeviceData(ONE, 'backplate_temperature')
    clock.noteDeviceData(TWO, 'backplate_temperature')
    expect(clock.nextExpiryAt(0)).toBeNull()

    clock.noteSessionEnd(0)
    clock.noteDeviceData(ONE, 'backplate_temperature')
    clock.noteSessionEnd(60_000)
    const first = FEED_LOSS_GRACE_MS + 1
    expect(clock.nextExpiryAt(60_000)).toBe(first)
    expect(clock.nextExpiryAt(first)).toBe(first + 60_000)
    expect(clock.nextExpiryAt(first + 60_000)).toBeNull()
  })
})
