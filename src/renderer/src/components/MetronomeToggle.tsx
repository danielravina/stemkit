import { useCallback, useEffect, useRef, useState } from 'react'
import { engine } from '../lib/engine'
import { MetronomeScheduler } from '../lib/metronome'

// Metronome driven by the song's own clock: the scheduler queues clicks on the
// same AudioContext as the stems, using the detected BPM and beat phase so the
// tick lines up with the actual groove.

const BEATS_PER_BAR = 4
const METRONOME_VOLUME = 0.5

export interface MetronomeToggleProps {
  bpm: number
  phase: number
  confidence?: number
  playing: boolean
  duration: number
  getPosition: () => number
}

export function MetronomeToggle({
  bpm,
  phase,
  confidence,
  playing,
  duration,
  getPosition
}: MetronomeToggleProps): React.ReactElement {
  const [enabled, setEnabled] = useState(false)
  const [beatInBar, setBeatInBar] = useState(-1)
  const schedulerRef = useRef<MetronomeScheduler | null>(null)

  useEffect(() => {
    const scheduler = new MetronomeScheduler(engine, METRONOME_VOLUME)
    schedulerRef.current = scheduler
    return () => {
      scheduler.dispose()
      schedulerRef.current = null
    }
  }, [])

  useEffect(() => {
    schedulerRef.current?.setTempo({ bpm, phase, beatsPerBar: BEATS_PER_BAR })
  }, [bpm, phase])

  useEffect(() => {
    schedulerRef.current?.setDuration(duration)
  }, [duration])

  useEffect(() => {
    schedulerRef.current?.setPlaying(playing)
  }, [playing])

  useEffect(() => {
    schedulerRef.current?.setEnabled(enabled)
  }, [enabled])

  // pulse dots on the same grid the scheduler clicks on
  useEffect(() => {
    if (!enabled || !playing || bpm <= 0) {
      setBeatInBar(-1)
      return
    }
    const period = 60 / bpm
    let raf = 0
    const loop = (): void => {
      const index = Math.floor((getPosition() - phase) / period + 1e-6)
      // before the first beat there is no highlighted dot
      const inBar =
        index < 0 ? -1 : ((index % BEATS_PER_BAR) + BEATS_PER_BAR) % BEATS_PER_BAR
      setBeatInBar((prev) => (prev === inBar ? prev : inBar))
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [enabled, playing, bpm, phase, getPosition])

  const toggle = useCallback((): void => {
    setEnabled((prev) => {
      const next = !prev
      // the toggle itself is a user gesture: make sure the engine clock runs
      if (next) engine.resume()
      return next
    })
  }, [])

  const active = enabled && playing

  return (
    <div className="no-drag glass rounded-xl px-4 py-2.5 mt-3 flex items-center gap-3 flex-wrap">
      <button
        onClick={toggle}
        aria-pressed={enabled}
        aria-label={enabled ? 'Disable metronome' : 'Enable metronome'}
        title={enabled ? 'Metronome on' : 'Metronome off'}
        className={`no-drag w-9 h-9 rounded-lg flex items-center justify-center transition-colors ${
          enabled
            ? 'bg-emerald-400/20 text-emerald-300 hover:bg-emerald-400/30'
            : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
        }`}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="w-5 h-5"
        >
          <path d="M9 3h6l3 18H6L9 3Z" />
          <path d="M12 14 17 6" />
        </svg>
      </button>

      <div className="flex items-baseline gap-1.5">
        <span className="text-lg font-semibold tabular-nums leading-none">
          {Math.round(bpm)}
        </span>
        <span className="text-[10px] uppercase tracking-wider text-white/45">BPM</span>
      </div>

      <div className="flex items-center gap-1.5" aria-hidden="true">
        {Array.from({ length: BEATS_PER_BAR }, (_, i) => (
          <span
            key={i}
            className={`rounded-full transition-all duration-75 ${
              i === 0 ? 'w-2 h-2' : 'w-1.5 h-1.5'
            } ${
              active && beatInBar === i
                ? i === 0
                  ? 'bg-emerald-300 shadow-[0_0_8px_rgba(110,231,183,0.8)] scale-110'
                  : 'bg-emerald-300/80'
                : 'bg-white/15'
            }`}
          />
        ))}
      </div>

      <span className="text-[11px] text-white/40">
        {active
          ? 'in sync with playback'
          : playing
            ? 'click to enable'
            : enabled
              ? 'starts with playback'
              : 'synchronized to the song'}
      </span>

      {confidence !== undefined && (
        <span className="ml-auto text-[10px] text-white/35 tabular-nums" title="beat detection confidence">
          {Math.round(confidence * 100)}% match
        </span>
      )}
    </div>
  )
}
