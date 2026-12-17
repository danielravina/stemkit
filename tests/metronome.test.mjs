import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerTsHooks } from './helpers/ts-resolve.mjs'

const hooks = registerTsHooks()
const { MetronomeScheduler } = await import('../src/renderer/src/lib/metronome.ts')
hooks.deregister()

class Param {
  value = 0
  setValueAtTime(value, at) {
    this.value = value
    this.at = at
  }
  exponentialRampToValueAtTime(value, at) {
    this.value = value
    this.at = at
  }
}
class Node {
  outputs = []
  connect(node) {
    this.outputs.push(node)
  }
  disconnect() {
    this.outputs = []
  }
}
class FakeContext {
  currentTime = 10
  destination = new Node()
  started = []
  createGain() {
    return Object.assign(new Node(), { gain: new Param() })
  }
  createOscillator() {
    const ctx = this
    const node = Object.assign(new Node(), {
      type: 'sine',
      frequency: new Param(),
      startedAt: null,
      stoppedAt: null,
      start(when) {
        this.startedAt = when
        ctx.started.push(this)
      },
      stop(when) {
        this.stoppedAt = when
      }
    })
    return node
  }
}

function setup({ bpm = 120, phase = 0.1, beatsPerBar = 4, duration = 60 } = {}) {
  const ctx = new FakeContext()
  let songPos = 0
  const clock = {
    audioContext: () => ctx,
    expected: () => songPos,
    timeForSongTime: (t) => ctx.currentTime + (t - songPos)
  }
  const scheduler = new MetronomeScheduler(clock, 0.5)
  scheduler.setDuration(duration)
  scheduler.setTempo({ bpm, phase, beatsPerBar })
  scheduler.setPlaying(true)
  return {
    ctx,
    scheduler,
    advance(steps = 1, step = 0.025) {
      for (let i = 0; i < steps; i++) {
        ctx.currentTime += step
        songPos += step
        scheduler.tick()
      }
    },
    seek(pos) {
      songPos = pos
    }
  }
}

function offGrid(time, gridStart, period) {
  const wrapped = (((time - gridStart) % period) + period) % period
  return Math.min(wrapped, period - wrapped)
}

test('clicks land on the detected beat grid, offset by the phase', (t) => {
  const { ctx, scheduler, advance } = setup({ bpm: 120, phase: 0.1 })
  t.after(() => scheduler.dispose())
  scheduler.setEnabled(true)
  // first beat: song time 0.1, audio clock 10.0 -> 10.1
  assert.equal(ctx.started.length, 1)
  assert.ok(Math.abs(ctx.started[0].startedAt - 10.1) < 1e-9)
  // the downbeat is accented (higher pitch)
  assert.equal(ctx.started[0].frequency.value, 1760)

  advance(60) // ~1.5 s of playback
  const times = ctx.started.map((osc) => osc.startedAt)
  for (const time of times) {
    assert.ok(offGrid(time, 10.1, 0.5) < 1e-9, `off grid: ${time}`)
  }
  assert.ok(times.length >= 3)
  assert.equal(ctx.started[1].frequency.value, 1320)
})

test('pause stops queued clicks and resume schedules them again', (t) => {
  const { ctx, scheduler, advance } = setup({ bpm: 100, phase: 0 })
  t.after(() => scheduler.dispose())
  scheduler.setEnabled(true)
  advance(20)
  scheduler.setPlaying(false)
  assert.ok(ctx.started.every((osc) => osc.stoppedAt !== null), 'queued clicks are cancelled')
  const before = ctx.started.length
  scheduler.setPlaying(true)
  advance(40)
  assert.ok(ctx.started.length > before, 'resume schedules new clicks')
})

test('a small seek still cancels clicks queued for the old position', (t) => {
  const { ctx, scheduler, advance, seek } = setup({ bpm: 120, phase: 0 })
  t.after(() => scheduler.dispose())
  scheduler.setEnabled(true)
  // 0.4 s in: the click at 0.5 s is already queued but not played yet
  advance(16)
  const pending = ctx.started.filter((osc) => osc.startedAt > ctx.currentTime)
  assert.ok(pending.length >= 1, 'a click is queued ahead')

  // a 0.15 s jump is small but still moves the song past that click
  seek(0.55)
  ctx.currentTime += 0.025
  scheduler.tick()

  for (const osc of pending) {
    assert.notEqual(osc.stoppedAt, null, 'stale click was cancelled')
  }
})

test('a seek jumps the grid to the new position', (t) => {
  const { ctx, scheduler, advance, seek } = setup({ bpm: 120, phase: 0 })
  t.after(() => scheduler.dispose())
  scheduler.setEnabled(true)
  advance(20)
  const before = ctx.started.length

  seek(30) // jump forward without moving the audio clock
  ctx.currentTime += 0.025
  const seekCtxTime = ctx.currentTime
  scheduler.tick()

  // beat 60 is song time 30 s, so it should fire right now and the rest of
  // the bar should follow on the new grid
  const after = ctx.started.slice(before)
  assert.ok(after.length >= 1, 'a click is queued for the new position')
  assert.ok(Math.abs(after[0].startedAt - seekCtxTime) < 1e-9, `first ${after[0].startedAt}`)

  advance(60)
  for (const osc of ctx.started.slice(before)) {
    const offset = osc.startedAt - seekCtxTime
    assert.ok(offGrid(offset, 0, 0.5) < 1e-9, `off grid after seek: ${offset}`)
  }
})
