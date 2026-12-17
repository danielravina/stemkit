/**
 * Metronome scheduling.
 *
 * Clicks are scheduled ahead of time on the *same* AudioContext that plays the
 * stems, using the engine's song-position <-> context-time mapping. That makes
 * them sample-accurate with the music and automatically correct after seek,
 * pause and resume.
 */
export interface MetronomeClock {
  audioContext(): AudioContext | null
  /** current song position in seconds */
  expected(): number
  /** AudioContext time at which song position `t` is audible */
  timeForSongTime(t: number): number
}

export interface MetronomeTempo {
  bpm: number
  /** seconds from the start of the song to the first beat */
  phase: number
  /** beats per bar, used for the accented downbeat */
  beatsPerBar: number
}

const TICK_MS = 25
// how far ahead of the audio clock clicks are queued
const LOOKAHEAD = 0.18
const MAX_BEATS_PER_TICK = 128
// a position jump larger than this is a seek, not normal playback: at the
// fastest playback rate one tick advances ~35 ms, so 100 ms catches small
// seeks too while tolerating late timers
const JUMP_THRESHOLD = 0.1

export class MetronomeScheduler {
  private readonly clock: MetronomeClock
  private readonly volume: number
  private enabled = false
  private playing = false
  private tempo: MetronomeTempo | null = null
  private duration = 0
  private nextBeat: number | null = null
  private lastPos = Number.NaN
  private timer: ReturnType<typeof setInterval> | null = null
  private output: GainNode | null = null
  private outputCtx: AudioContext | null = null
  private scheduled: OscillatorNode[] = []

  constructor(clock: MetronomeClock, volume = 0.5) {
    this.clock = clock
    this.volume = volume
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return
    this.enabled = enabled
    this.restart()
  }

  setPlaying(playing: boolean): void {
    if (this.playing === playing) return
    this.playing = playing
    this.restart()
  }

  setTempo(tempo: MetronomeTempo | null): void {
    const valid = !!tempo && Number.isFinite(tempo.bpm) && tempo.bpm > 0
    this.tempo = valid ? tempo : null
    this.restart()
  }

  setDuration(duration: number): void {
    this.duration = Number.isFinite(duration) && duration > 0 ? duration : 0
  }

  dispose(): void {
    this.enabled = false
    this.playing = false
    this.stop()
    if (this.output) {
      try {
        this.output.disconnect()
      } catch {}
    }
    this.output = null
    this.outputCtx = null
  }

  private restart(): void {
    this.stop()
    if (!this.enabled || !this.playing || !this.tempo) return
    this.lastPos = Number.NaN
    this.tick()
    this.timer = setInterval(() => this.tick(), TICK_MS)
  }

  private stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.cancelScheduled()
    this.nextBeat = null
  }

  private ensureOutput(ctx: AudioContext): GainNode {
    if (this.output && this.outputCtx === ctx) return this.output
    this.outputCtx = ctx
    this.output = ctx.createGain()
    this.output.gain.value = this.volume
    this.output.connect(ctx.destination)
    return this.output
  }

  private cancelScheduled(): void {
    for (const osc of this.scheduled) {
      try {
        osc.stop()
      } catch {}
      try {
        osc.disconnect()
      } catch {}
    }
    this.scheduled = []
  }

  private tick(): void {
    const tempo = this.tempo
    if (!this.enabled || !this.playing || !tempo) return
    const ctx = this.clock.audioContext()
    if (!ctx) return

    const period = 60 / tempo.bpm
    const pos = this.clock.expected()
    const now = ctx.currentTime
    const jumped = !Number.isFinite(this.lastPos) || Math.abs(pos - this.lastPos) > JUMP_THRESHOLD
    this.lastPos = pos

    const fromPosition = Math.max(0, Math.ceil((pos - tempo.phase) / period))
    let next = this.nextBeat
    if (jumped || next === null || next < fromPosition - 1 || next > fromPosition + 2) {
      if (jumped && next !== null) this.cancelScheduled()
      next = fromPosition
    }

    const output = this.ensureOutput(ctx)
    const horizon = now + LOOKAHEAD
    let guard = 0
    while (next !== null && guard++ < MAX_BEATS_PER_TICK) {
      const songTime = tempo.phase + next * period
      if (this.duration > 0 && songTime >= this.duration) break
      const when = this.clock.timeForSongTime(songTime)
      if (when < now - 0.05) {
        next++
        continue
      }
      if (when > horizon) break
      this.click(ctx, output, when, next % tempo.beatsPerBar === 0)
      next++
    }
    this.nextBeat = next
  }

  private click(ctx: AudioContext, output: GainNode, when: number, accent: boolean): void {
    const osc = ctx.createOscillator()
    const env = ctx.createGain()
    // high, short tick for regular beats; higher and louder on the downbeat
    const frequency = accent ? 1760 : 1320
    const peak = accent ? 0.9 : 0.55
    osc.type = 'sine'
    osc.frequency.setValueAtTime(frequency, when)
    env.gain.setValueAtTime(0.0001, when)
    env.gain.exponentialRampToValueAtTime(peak, when + 0.002)
    env.gain.exponentialRampToValueAtTime(0.0001, when + 0.06)
    osc.connect(env)
    env.connect(output)
    osc.start(when)
    osc.stop(when + 0.07)
    osc.onended = () => {
      const i = this.scheduled.indexOf(osc)
      if (i >= 0) this.scheduled.splice(i, 1)
      try {
        osc.disconnect()
      } catch {}
      try {
        env.disconnect()
      } catch {}
    }
    this.scheduled.push(osc)
  }
}
