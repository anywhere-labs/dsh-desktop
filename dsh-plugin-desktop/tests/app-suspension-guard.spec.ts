import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }))
vi.mock('electron', () => ({ powerSaveBlocker: state }))
import { createAppSuspensionGuard } from '../src/app-suspension-guard.ts'

it('holds one prevent-app-suspension blocker per active period', () => {
  state.start.mockReturnValue(41)
  const guard = createAppSuspensionGuard()
  expect(guard.active).toBe(false)
  expect(state.start).not.toHaveBeenCalled()

  guard.start()
  expect(state.start).toHaveBeenCalledOnce()
  expect(state.start).toHaveBeenCalledWith('prevent-app-suspension')
  expect(guard.active).toBe(true)

  // A repeated start must not stack a second blocker on top of the first.
  guard.start()
  expect(state.start).toHaveBeenCalledOnce()

  guard.stop()
  expect(state.stop).toHaveBeenCalledOnce()
  expect(state.stop).toHaveBeenCalledWith(41)
  expect(guard.active).toBe(false)

  // Repeated stops are as idempotent as repeated starts.
  guard.stop()
  expect(state.stop).toHaveBeenCalledOnce()

  // A later active period takes a fresh blocker id.
  state.start.mockReturnValue(42)
  guard.start()
  expect(state.start).toHaveBeenCalledTimes(2)
  expect(state.start).toHaveBeenLastCalledWith('prevent-app-suspension')
  guard.stop()
  expect(state.stop).toHaveBeenLastCalledWith(42)
})
