/**
 * Tempo (BPM) and beat-phase detection for the metronome.
 *
 * The drums stem is the best source for this: it carries the beat transients
 * with very little else competing for attention. The detector:
 *
 *  1. folds the stem to mono and measures short-time RMS energy,
 *  2. turns positive energy jumps into an onset envelope,
 *  3. autocorrelates the envelope over plausible beat periods,
 *  4. picks the strongest period (with a gentle preference for ~120 BPM so
 *     half/double-time grooves land on the tempo a listener would tap), and
 *  5. finds the phase — where in that period the first beat sits.
 *
 * `phase` is what makes the metronome line up with the song instead of merely
 * ticking at the right rate.
 */
export interface BpmResult {
  bpm: number // estimated beats per minute, 0 when no rhythm was found
  confidence: number // 0-1, how periodic the beat was
  phase: number // seconds from the start of the song to the first beat
}

const MAX_ANALYSIS_SECONDS = 75
const FRAME_SIZE = 1024
const HOP = 256
const MIN_BPM = 50
const MAX_BPM = 210
// musical range the reported tempo is folded into (half/double time)
const TARGET_MIN = 80
const TARGET_MAX = 160

function toMono(channels: Float32Array[], length: number): Float32Array {
  const mono = new Float32Array(length)
  const numChannels = Math.max(1, channels.length)
  for (let i = 0; i < length; i++) {
    let sample = 0
    for (let c = 0; c < numChannels; c++) sample += channels[c][i]
    mono[i] = sample / numChannels
  }
  return mono
}

function frameRms(mono: Float32Array, frameSize: number, hop: number): Float32Array {
  const frames = Math.floor(mono.length / hop)
  const rms = new Float32Array(Math.max(0, frames))
  for (let f = 0; f < frames; f++) {
    const start = f * hop
    const end = Math.min(start + frameSize, mono.length)
    let sum = 0
    let count = 0
    for (let i = start; i < end; i++) {
      sum += mono[i] * mono[i]
      count++
    }
    rms[f] = count > 0 ? Math.sqrt(sum / count) : 0
  }
  return rms
}

// positive change in loudness: a drum hit lights up, a sustain does not
function onsetEnvelope(rms: Float32Array): Float32Array {
  const onset = new Float32Array(rms.length)
  for (let i = 1; i < rms.length; i++) {
    const diff = rms[i] - rms[i - 1]
    onset[i] = diff > 0 ? diff : 0
  }
  return onset
}

function autocorrelation(onset: Float32Array, minLag: number, maxLag: number): Float64Array {
  const n = onset.length
  const corr = new Float64Array(maxLag + 1)
  for (let lag = minLag; lag <= maxLag; lag++) {
    let dot = 0
    let ea = 0
    let eb = 0
    for (let i = 0; i + lag < n; i++) {
      const a = onset[i]
      const b = onset[i + lag]
      dot += a * b
      ea += a * a
      eb += b * b
    }
    const denom = Math.sqrt(ea * eb)
    corr[lag] = denom > 1e-9 ? dot / denom : 0
  }
  return corr
}

// sub-frame refinement around the integer autocorrelation peak
function refineLag(corr: Float64Array, lag: number): number {
  if (lag <= 1 || lag + 1 >= corr.length) return lag
  const a = corr[lag - 1]
  const b = corr[lag]
  const c = corr[lag + 1]
  const denom = a - 2 * b + c
  if (Math.abs(denom) < 1e-9) return lag
  const delta = (0.5 * (a - c)) / denom
  return lag + Math.max(-0.5, Math.min(0.5, delta))
}

function tempoPrior(bpm: number): number {
  // log-normal around 120 BPM; wide enough not to fight genuinely slow/fast
  // songs, narrow enough to break octave ties
  const octaves = Math.log2(bpm / 120)
  return Math.exp(-0.5 * Math.pow(octaves / 0.85, 2))
}

// how well a beat grid (period + offset, in frames) lines up with the onsets
function gridScore(onset: Float32Array, periodFrames: number, offsetFrames: number): number {
  const n = onset.length
  let sum = 0
  let count = 0
  for (let t = offsetFrames; t < n; t += periodFrames) {
    const i = Math.round(t)
    if (i >= 0 && i < n) {
      sum += onset[i]
      count++
    }
  }
  return count > 0 ? sum / count : 0
}

// choose the offset (in frames) at which the beat grid best matches onsets
function findPhaseFrames(
  onset: Float32Array,
  periodFrames: number
): { offset: number; score: number } {
  if (periodFrames <= 0) return { offset: 0, score: 0 }
  let bestOffset = 0
  let bestScore = -Infinity
  // quarter-frame steps keep the phase within ~1.5 ms at 44.1 kHz
  for (let offset = 0; offset < periodFrames; offset += 0.25) {
    const score = gridScore(onset, periodFrames, offset)
    if (score > bestScore) {
      bestScore = score
      bestOffset = offset
    }
  }
  return { offset: bestOffset, score: bestScore }
}

// The autocorrelation gives a rough period. Sweeping a narrow BPM window and
// scoring the whole track picks the tempo that stays coherent for the full
// length, which keeps the metronome from drifting on long songs.
function refineTempo(
  onset: Float32Array,
  frameRate: number,
  coarseBpm: number
): { bpm: number; phase: number } {
  const radius = 0.75
  const step = 0.02
  let bestBpm = coarseBpm
  let bestPhaseSeconds = 0
  let bestScore = -Infinity
  for (let bpm = coarseBpm - radius; bpm <= coarseBpm + radius + 1e-9; bpm += step) {
    const periodFrames = (60 * frameRate) / bpm
    const { offset, score } = findPhaseFrames(onset, periodFrames)
    if (score > bestScore) {
      bestScore = score
      bestBpm = bpm
      bestPhaseSeconds = offset / frameRate
    }
  }
  const periodSeconds = 60 / bestBpm
  return {
    bpm: bestBpm,
    phase: ((bestPhaseSeconds % periodSeconds) + periodSeconds) % periodSeconds
  }
}

// The onset envelope is deliberately coarse, so its phase can sit a few
// milliseconds early. Snap it to the actual transient by finding the loudest
// sample near each predicted beat and taking the median correction.
function refinePhase(
  mono: Float32Array,
  sampleRate: number,
  periodSeconds: number,
  coarsePhaseSeconds: number,
  maxSeconds = 12
): number {
  const periodSamples = periodSeconds * sampleRate
  const window = Math.min(
    Math.floor(sampleRate * 0.03),
    Math.max(2, Math.floor(periodSamples / 4))
  )
  const limit = Math.min(mono.length, Math.round(sampleRate * maxSeconds))
  const offsets: number[] = []
  for (let beat = 0; ; beat++) {
    const center = coarsePhaseSeconds * sampleRate + beat * periodSamples
    if (center - window >= limit) break
    if (center + window < 0) continue
    const start = Math.max(0, Math.round(center - window))
    const end = Math.min(mono.length, Math.round(center + window))
    let bestIndex = -1
    let bestValue = 0
    for (let i = start; i < end; i++) {
      const value = Math.abs(mono[i])
      if (value > bestValue) {
        bestValue = value
        bestIndex = i
      }
    }
    if (bestIndex >= 0 && bestValue > 1e-4) offsets.push(bestIndex - center)
  }
  if (offsets.length === 0) return coarsePhaseSeconds
  offsets.sort((a, b) => a - b)
  const median = offsets[Math.floor(offsets.length / 2)]
  let phase = coarsePhaseSeconds + median / sampleRate
  phase = ((phase % periodSeconds) + periodSeconds) % periodSeconds
  return phase
}

function analyze(channels: Float32Array[], length: number, sampleRate: number): BpmResult {
  const sr = sampleRate > 0 ? sampleRate : 44100
  const maxSamples = Math.min(length, Math.floor(sr * MAX_ANALYSIS_SECONDS))
  if (maxSamples < HOP * 4) return { bpm: 0, confidence: 0, phase: 0 }

  const mono = toMono(channels, maxSamples)
  const rms = frameRms(mono, FRAME_SIZE, HOP)
  const onset = onsetEnvelope(rms)
  const frameRate = sr / HOP

  let onsetEnergy = 0
  let maxOnset = 0
  for (const v of onset) {
    onsetEnergy += v
    if (v > maxOnset) maxOnset = v
  }
  let maxRms = 0
  for (const v of rms) if (v > maxRms) maxRms = v
  // a flat or silent stem has no usable beat. The second check rejects steady
  // tones whose frame RMS wobbles only slightly: real drum hits jump a large
  // fraction of the stem's peak level.
  if (onsetEnergy < 1e-3 || onset.length < 8 || maxRms <= 0 || maxOnset < maxRms * 0.06) {
    return { bpm: 0, confidence: 0, phase: 0 }
  }

  const minLag = Math.max(1, Math.floor((60 * frameRate) / MAX_BPM))
  const maxLag = Math.min(onset.length - 2, Math.ceil((60 * frameRate) / MIN_BPM))
  if (maxLag <= minLag) return { bpm: 0, confidence: 0, phase: 0 }

  const corr = autocorrelation(onset, minLag, maxLag)

  let bestLag = minLag
  let bestScore = -Infinity
  for (let lag = minLag; lag <= maxLag; lag++) {
    // a real beat also repeats at twice the period: add that peak so the
    // fundamental wins over a random subdivision
    let score = corr[lag]
    const twice = lag * 2
    if (twice <= maxLag) score += 0.5 * corr[twice]
    const bpm = (60 * frameRate) / lag
    score *= tempoPrior(bpm)
    if (score > bestScore) {
      bestScore = score
      bestLag = lag
    }
  }

  const refinedLag = refineLag(corr, bestLag)
  let bpm = (60 * frameRate) / refinedLag
  if (!Number.isFinite(bpm) || bpm <= 0) return { bpm: 0, confidence: 0, phase: 0 }

  // fold into the range people actually tap along to
  while (bpm < TARGET_MIN) bpm *= 2
  while (bpm >= TARGET_MAX) bpm /= 2

  const refined = refineTempo(onset, frameRate, bpm)
  bpm = refined.bpm
  const periodSeconds = 60 / bpm
  const phase = refinePhase(mono, sr, periodSeconds, refined.phase)

  const confidence = Math.max(0, Math.min(1, corr[bestLag]))
  return {
    bpm: Math.round(bpm * 100) / 100,
    confidence: Math.round(confidence * 100) / 100,
    phase: Math.max(0, Math.round(phase * 10000) / 10000)
  }
}

/** Detect tempo and beat phase from a decoded stem. Prefer the drums stem. */
export function detectBpm(buffer: AudioBuffer): BpmResult {
  if (!buffer || buffer.length <= 0) return { bpm: 0, confidence: 0, phase: 0 }
  const channels: Float32Array[] = []
  const count = Math.max(1, buffer.numberOfChannels)
  for (let c = 0; c < count; c++) channels.push(buffer.getChannelData(c))
  return analyze(channels, buffer.length, buffer.sampleRate)
}

/** Lower-level entry point for tests and callers that already have PCM. */
export function detectBpmFromPcm(
  pcm: Float32Array,
  sampleRate = 44100
): BpmResult {
  if (!pcm || pcm.length === 0) return { bpm: 0, confidence: 0, phase: 0 }
  return analyze([pcm], pcm.length, sampleRate)
}
