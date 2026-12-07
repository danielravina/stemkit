import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerTsHooks } from './helpers/ts-resolve.mjs'

const hooks = registerTsHooks()
const { detectBpmFromPcm } = await import('../src/renderer/src/lib/bpmDetector.ts')
hooks.deregister()

// deterministic click track: a short broadband burst on every beat
function clickTrack(bpm, { phase = 0, seconds = 20, sampleRate = 44100 } = {}) {
  const length = Math.floor(seconds * sampleRate)
  const pcm = new Float32Array(length)
  const period = 60 / bpm
  let seed = 0x12345678
  const noise = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return (seed / 0xffffffff) * 2 - 1
  }
  for (let t = phase; t < seconds; t += period) {
    const start = Math.round(t * sampleRate)
    const burst = Math.floor(0.05 * sampleRate)
    for (let i = 0; i < burst && start + i < length; i++) {
      const env = Math.exp(-i / (0.01 * sampleRate))
      const tone =
        Math.sin((2 * Math.PI * 900 * i) / sampleRate) * 0.5 +
        Math.sin((2 * Math.PI * 150 * i) / sampleRate) * 0.5
      pcm[start + i] += (tone + noise() * 0.5) * env
    }
  }
  return pcm
}

test('detects 120 BPM and locks the phase to the first beat', () => {
  const result = detectBpmFromPcm(clickTrack(120, { phase: 0.13 }))
  assert.ok(Math.abs(result.bpm - 120) <= 2, `bpm was ${result.bpm}`)
  assert.ok(Math.abs(result.phase - 0.13) <= 0.02, `phase was ${result.phase}`)
  assert.ok(result.confidence > 0.2, `confidence was ${result.confidence}`)
})

test('detects a slower 90 BPM groove and its offset', () => {
  const result = detectBpmFromPcm(clickTrack(90, { phase: 0.25 }))
  assert.ok(Math.abs(result.bpm - 90) <= 2.5, `bpm was ${result.bpm}`)
  assert.ok(Math.abs(result.phase - 0.25) <= 0.03, `phase was ${result.phase}`)
})

test('folds a fast 150 BPM track back into the tapped tempo', () => {
  const result = detectBpmFromPcm(clickTrack(150, { phase: 0.1 }))
  assert.ok(Math.abs(result.bpm - 150) <= 3, `bpm was ${result.bpm}`)
  assert.ok(Math.abs(result.phase - 0.1) <= 0.03, `phase was ${result.phase}`)
})

test('silence has no tempo', () => {
  const result = detectBpmFromPcm(new Float32Array(44100 * 5))
  assert.equal(result.bpm, 0)
})

test('a sustained tone is not mistaken for a beat', () => {
  const samples = new Float32Array(44100 * 5)
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.sin((2 * Math.PI * 220 * i) / 44100) * 0.4
  }
  const result = detectBpmFromPcm(samples)
  assert.ok(result.bpm === 0 || result.confidence < 0.2, `bpm ${result.bpm}, confidence ${result.confidence}`)
})
