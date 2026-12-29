/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview How often a refused sign-in is tried again.
 */

import { SignInRefusals } from '../../../src/api/sign-in-refusals'
import { SessionShapeError, SignInRefusedError } from '../../../src/errors'
import { SIGN_IN_REFUSED_BASE_MS, SIGN_IN_REFUSED_MAX_MS } from '../../../src/settings'

describe('SignInRefusals', () => {
  /** Backoff takes off up to half of each step. Without that the steps are exact. */
  beforeEach(() => {
    jest.spyOn(Math, 'random').mockReturnValue(1)
  })

  it('doubles the wait with every refusal in a row, up to an hour', () => {
    const refusals = new SignInRefusals()
    const waits = Array.from({ length: 8 }, () => {
      refusals.note(new SignInRefusedError(), 0)
      return (refusals.last?.retryAt ?? 0) / SIGN_IN_REFUSED_BASE_MS
    })

    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60])
    expect(SIGN_IN_REFUSED_MAX_MS).toBe(60 * 60_000)
  })

  it('starts over once a sign-in worked', () => {
    const refusals = new SignInRefusals()
    refusals.note(new SignInRefusedError(), 0)
    refusals.note(new SignInRefusedError(), 0)
    refusals.clear()
    expect(refusals.last).toBeNull()

    refusals.note(new SignInRefusedError(), 0)
    expect(refusals.last?.retryAt).toBe(SIGN_IN_REFUSED_BASE_MS)
  })

  it('says when a problem is new, so that each is logged once', () => {
    const refusals = new SignInRefusals()

    expect(refusals.note(new SignInRefusedError(), 0)).toBe(true)
    expect(refusals.note(new SignInRefusedError(), 0)).toBe(false)
    expect(refusals.note(new SessionShapeError(['userid']), 0)).toBe(true)
    refusals.clear()
    expect(refusals.note(new SessionShapeError(['userid']), 0)).toBe(true)
  })
})
