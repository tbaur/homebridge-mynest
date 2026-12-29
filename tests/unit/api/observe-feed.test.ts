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
 * shown as today's.
 */

import { ObserveFeedClock } from '../../../src/api/observe-feed'
import { FEED_LOSS_GRACE_MS } from '../../../src/settings'

describe('ObserveFeedClock', () => {
  it('is not current before Nest has sent any device data', () => {
    const clock = new ObserveFeedClock()

    expect(clock.isCurrent(0)).toBe(false)
    clock.noteSessionEnd(0)
    expect(clock.isCurrent(0)).toBe(false)
  })

  it('stays current for as long as the session that sent data is open', () => {
    const clock = new ObserveFeedClock()
    clock.noteDeviceData()

    expect(clock.isCurrent(FEED_LOSS_GRACE_MS * 10)).toBe(true)
  })

  it('stays current through the grace after the session ends, then stops', () => {
    const clock = new ObserveFeedClock()
    clock.noteDeviceData()
    clock.noteSessionEnd(1_000)

    expect(clock.isCurrent(1_000 + FEED_LOSS_GRACE_MS)).toBe(true)
    expect(clock.isCurrent(1_001 + FEED_LOSS_GRACE_MS)).toBe(false)
  })

  it('does not restart the grace for reconnects that deliver nothing', () => {
    const clock = new ObserveFeedClock()
    clock.noteDeviceData()
    clock.noteSessionEnd(0)
    clock.noteSessionEnd(FEED_LOSS_GRACE_MS)

    expect(clock.isCurrent(FEED_LOSS_GRACE_MS + 1)).toBe(false)
  })

  it('is current again as soon as a session delivers', () => {
    const clock = new ObserveFeedClock()
    clock.noteDeviceData()
    clock.noteSessionEnd(0)
    clock.noteDeviceData()

    expect(clock.isCurrent(FEED_LOSS_GRACE_MS * 2)).toBe(true)
  })
})
