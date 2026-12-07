import type { StemId, StemPanMap } from '../../../shared/types'
import { clampPitch, createPitchShifter } from './pitch'
import type { PitchShifter, ShifterFactory } from './pitch'

export type BufferMap = Partial<Record<StemId, AudioBuffer>>

// headroom between scheduling the sources and their first sample
const START_DELAY = 0.04

export async function decodePayload(
  payload: Record<string, Uint8Array>
): Promise<BufferMap> {
  const ctx = new AudioContext()
  void ctx.resume()
  const ids = Object.keys(payload)
  try {
    // decodeAudioData detaches the source buffer — the IPC payload is throwaway,
    // so hand it over as-is (skips a full copy per stem)
    const decoded = await Promise.all(
      ids.map((id) => ctx.decodeAudioData(payload[id].buffer as ArrayBuffer))
    )
    const out: BufferMap = {}
    ids.forEach((id, i) => {
      out[id as StemId] = decoded[i]
    })
    return out
  } finally {
    // this context exists only to decode, and every open one holds an audio
    // stream + engine of its own: leaving it running leaks one per song
    // visited. AudioBuffers outlive the context that made them, so the
    // playback engine (a separate context) still uses them
    void ctx.close()
  }
}

export class StemEngine {
  private ctx: AudioContext | null = null
  private buffers: BufferMap = {}
  private gains: Partial<Record<StemId, GainNode>> = {}
  private panners: Partial<Record<StemId, StereoPannerNode>> = {}
  private mix = {
    vols: {} as Partial<Record<StemId, number>>,
    pans: {} as StemPanMap,
    mutes: new Set<StemId>(),
    solos: new Set<StemId>(),
    master: 0.9
  }
  private master: GainNode | null = null
  private sources: AudioBufferSourceNode[] = []
  private playing = false
  private anchorYt = 0
  private anchorCtx = 0
  rate = 1
  // the latest requested pitch; may differ from the applied one while the
  // shifter loads
  private wantedPitch = 0
  private appliedPitch = 0
  // created once and reused: building a worklet per change is slow and leaks.
  // The node lives for the app session by design (never disposed here)
  private shifterLoad: Promise<PitchShifter> | null = null
  // the shifter master currently feeds, or null when bypassed
  private routed: PitchShifter | null = null
  pitchError: string | null = null

  private readonly shifterFactory: ShifterFactory

  constructor(factory: ShifterFactory = createPitchShifter) {
    this.shifterFactory = factory
  }

  private ensureCtx(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext()
      this.master = this.ctx.createGain()
      this.master.gain.value = this.mix.master
      this.master.connect(this.ctx.destination)
    }
    return this.ctx
  }

  pitch(): number {
    return this.appliedPitch
  }

  async setPitch(semitones: number): Promise<void> {
    this.wantedPitch = clampPitch(semitones)
    // a failed load is only relevant while a shift is wanted
    if (this.wantedPitch === 0) this.pitchError = null
    if (!this.ctx) {
      // nothing to bypass before the first play
      if (this.wantedPitch === 0) return
      // load the shifter now, while paused, so the first play is routed
      // through it from the start instead of re-routing mid-song once it
      // lands (decodePayload also opens a context without a gesture)
      this.ensureCtx()
    }
    await this.applyPitch()
  }

  private async applyPitch(): Promise<void> {
    if (this.wantedPitch === 0) {
      // exact bypass: the shifter is never perfectly transparent
      this.appliedPitch = 0
      this.route(null)
      return
    }
    let shifter: PitchShifter
    const load = (this.shifterLoad ??= this.shifterFactory(this.ctx!))
    try {
      shifter = await load
    } catch (err) {
      // forget the failed load so the next press retries; overlapping calls
      // awaiting the same load must not clear a newer attempt
      if (this.shifterLoad === load) this.shifterLoad = null
      this.pitchError = err instanceof Error ? err.message : String(err)
      this.appliedPitch = 0
      this.route(null)
      return
    }
    this.pitchError = null
    // calls overlapping the load all land here: read the value again so the
    // last press wins (and a return to 0 meanwhile stays in bypass)
    const want = this.wantedPitch
    if (want === 0) return this.route(null)
    shifter.setSemitones(want)
    this.appliedPitch = want
    this.route(shifter)
  }

  private route(next: PitchShifter | null): void {
    if (next === this.routed) return
    const ctx = this.ctx!
    const master = this.master!
    master.disconnect()
    // a bypassed shifter stays alive with no input (it just processes
    // silence) so the next non-zero pitch does not rebuild it
    this.routed?.output.disconnect()
    if (next) {
      master.connect(next.input)
      next.output.connect(ctx.destination)
    } else {
      master.connect(ctx.destination)
    }
    this.routed = next
    // the path latency changed: restart the sources from where the video
    // will be once the new path is audible. Re-aligning at expected() would
    // stall the clock for the start delay plus the latency while the video
    // keeps running, and that lead would add up on every toggle
    if (this.playing) {
      const latency = next ? next.latency : 0
      this.align(this.expected() + (START_DELAY + latency) * this.rate)
    }
  }

  private getGain(id: StemId): GainNode {
    const ctx = this.ensureCtx()
    let g = this.gains[id]
    if (!g) {
      g = ctx.createGain()
      const pan = ctx.createStereoPanner()
      pan.pan.value = this.mix.pans[id] ?? 0
      g.gain.value = this.stemVolume(id)
      g.connect(pan)
      pan.connect(this.master!)
      this.panners[id] = pan
      this.gains[id] = g
    }
    return g
  }

  resume(): void {
    void this.ensureCtx().resume()
  }

  async decode(payload: Record<string, Uint8Array>): Promise<void> {
    const buffers = await decodePayload(payload)
    this.buffers = buffers
  }

  setBuffers(buffers: BufferMap): void {
    this.stopAll()
    for (const gain of Object.values(this.gains)) gain?.disconnect()
    for (const pan of Object.values(this.panners)) pan?.disconnect()
    this.gains = {}
    this.panners = {}
    this.mix = { vols: {}, pans: {}, mutes: new Set(), solos: new Set(), master: 0.9 }
    this.buffers = buffers
  }

  private stemVolume(id: StemId): number {
    const { vols, mutes, solos } = this.mix
    return !mutes.has(id) && (solos.size === 0 || solos.has(id)) ? vols[id] ?? 1 : 0
  }

  hasBuffers(): boolean {
    return Object.keys(this.buffers).length > 0
  }

  setPlaying(playing: boolean, time: number): void {
    if (playing) this.resume()
    this.playing = playing
    this.align(time)
  }

  align(time: number): void {
    this.stopSources()
    this.anchorYt = time
    if (!this.ctx || !this.playing || !this.hasBuffers()) return
    const ctx = this.ctx
    const startAt = ctx.currentTime + START_DELAY
    for (const id of Object.keys(this.buffers) as StemId[]) {
      const buf = this.buffers[id]
      if (!buf) continue
      const gain = this.getGain(id)
      const src = ctx.createBufferSource()
      src.buffer = buf
      src.playbackRate.value = this.rate
      src.connect(gain)
      src.start(startAt, Math.min(Math.max(0, time), Math.max(0, buf.duration - 0.01)))
      this.sources.push(src)
    }
    // anchorCtx is when anchorYt becomes audible: the shifter delays the
    // sound by its latency, so the clock starts that much later
    this.anchorCtx = startAt + (this.routed ? this.routed.latency : 0)
  }

  // Held at anchorYt until the first sample is audible, then advances with the
  // context clock. A re-route aligns ahead by the start delay plus the new
  // path's latency, so once the new path is audible the clock is exactly where
  // it would have been without the re-route: it never stalls or goes back,
  // and the video keeps no lead. The price is a short skip in the audio
  // (about the start delay plus the latency), not a sync error
  expected(): number {
    if (!this.ctx || !this.playing) return this.anchorYt
    const now = this.ctx.currentTime
    if (now < this.anchorCtx) return this.anchorYt
    return this.anchorYt + (now - this.anchorCtx) * this.rate
  }

  // The metronome has to live on the same AudioContext as the stems: a second
  // context has its own clock, and clicks scheduled from it would drift.
  audioContext(): AudioContext | null {
    return this.ctx
  }

  // Context time at which song position `t` becomes audible. This mirrors
  // expected() in reverse, so scheduling a click at timeForSongTime(t) lands
  // it exactly on the stem sample at t, including the pitch shifter latency.
  timeForSongTime(t: number): number {
    if (!this.ctx) return 0
    return this.anchorCtx + (t - this.anchorYt) / this.rate
  }

  trackDuration(): number {
    let d = 0
    for (const buf of Object.values(this.buffers)) {
      if (buf && buf.duration > d) d = buf.duration
    }
    return d
  }

  applyMix(
    vols: Partial<Record<StemId, number>>,
    mutes: Set<StemId>,
    solos: Set<StemId>,
    masterVol: number,
    pans: StemPanMap = {}
  ): void {
    this.mix = {
      vols: { ...vols }, pans: { ...pans },
      mutes: new Set(mutes), solos: new Set(solos), master: masterVol
    }
    if (!this.ctx) return
    const now = this.ctx.currentTime
    for (const id of Object.keys(this.buffers) as StemId[]) {
      this.getGain(id).gain.setTargetAtTime(this.stemVolume(id), now, 0.012)
      this.panners[id]?.pan.setTargetAtTime(pans[id] ?? 0, now, 0.012)
    }
    this.master?.gain.setTargetAtTime(masterVol, now, 0.012)
  }

  stopAll(): void {
    this.playing = false
    this.stopSources()
  }

  // hand back the decoded audio: the singleton engine would otherwise pin the
  // last viewed song for the rest of the session
  release(): void {
    this.stopAll()
    this.buffers = {}
  }

  private stopSources(): void {
    for (const s of this.sources) {
      try {
        s.stop()
      } catch {}
      try {
        s.disconnect()
      } catch {}
    }
    this.sources = []
  }
}

export const engine = new StemEngine()
