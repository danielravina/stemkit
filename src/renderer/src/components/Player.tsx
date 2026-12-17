import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppSettings, Song, SongKey, StemId, StemPanMap } from '../../../shared/types'
import { engine, decodePayload, type BufferMap } from '../lib/engine'
import { buildStemMeta } from '../lib/stems'
import { fmtTime } from '../lib/format'
import { SongThumb } from '../lib/thumbs'
import { YouTubeHost, type YTState } from '../lib/youtube'
import { StemLane } from './StemLane'
import { Transport, type PresetId } from './Transport'
import { MetronomeToggle } from './MetronomeToggle'
import { DownloadIcon } from './Icons'
import { ExportDialog } from './ExportDialog'
import { exportMixed, exportOriginal, exportSeparate, type OnProgress } from '../lib/exporter'
import { MIX_ID, initialSelection, type ExportMode } from '../../../shared/export-rules'
import { detectBpm } from '../lib/bpmDetector'

// number keys 1-6 mute the lane shown in that position, top to bottom
const STEM_KEYS = ['1', '2', '3', '4', '5', '6']

type BufferCacheMap = BufferMap

const bufferCache = new Map<string, Promise<BufferCacheMap>>()

// one decoded song is a few hundred MB of Float32 PCM sitting in the renderer,
// so this is a small LRU rather than an accumulating one: it keeps a jump back
// to the previous song free without holding a copy of everything ever opened
const CACHE_LIMIT = 2

function getDecoded(videoId: string): Promise<BufferCacheMap> {
  const cached = bufferCache.get(videoId)
  if (cached) {
    // re-insert so the entry is last again (Map iterates in insertion order)
    bufferCache.delete(videoId)
    bufferCache.set(videoId, cached)
    return cached
  }
  const entry = window.stemkit
    .getBuffers(videoId)
    .then((payload) => decodePayload(payload))
    .catch((err) => {
      bufferCache.delete(videoId)
      throw err
    })
  bufferCache.set(videoId, entry)
  while (bufferCache.size > CACHE_LIMIT) {
    const oldest = bufferCache.keys().next()
    if (oldest.done) break
    bufferCache.delete(oldest.value)
  }
  return entry
}

/* A split peaks at several GB in the engine process, so whatever is left over
   from browsing has to go when one starts — otherwise the song you last played
   is what gets the next separation killed. */
export function releaseBufferCache(): void {
  bufferCache.clear()
  engine.release()
}

interface Props {
  song: Song
  settings?: AppSettings
}

export function Player({ song, settings }: Props): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<YouTubeHost | null>(null)
  const posRef = useRef(0)
  const playingRef = useRef(false)
  const videoSyncAtRef = useRef(0)

  const VIDEO_DRIFT_LIMIT = 0.4
  const VIDEO_RESYNC_COOLDOWN = 2000

  const [ytReady, setYtReady] = useState(false)
  const [decoding, setDecoding] = useState(true)
  const [decodeError, setDecodeError] = useState<string | null>(null)
  const [playing, setPlaying] = useState(false)
  const [duration, setDuration] = useState(song.duration || 0)
  const [bump, setBump] = useState(0)
  const [buffers, setBuffers] = useState<BufferMap>({})

  const [vols, setVols] = useState<Partial<Record<StemId, number>>>({})
  const [pans, setPans] = useState<StemPanMap>({})
  const [panError, setPanError] = useState<string | null>(null)
  const pansRef = useRef<StemPanMap>({})
  const panSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingPan = useRef<{ videoId: string; pans: StemPanMap } | null>(null)
  const panGeneration = useRef(0)
  const panRevision = useRef(0)
  const [mutes, setMutes] = useState<Set<StemId>>(new Set())
  const [solos, setSolos] = useState<Set<StemId>>(new Set())
  const [master, setMaster] = useState(0.9)
  const [songKey, setSongKey] = useState<SongKey | undefined>(song.key)
  const songIdRef = useRef(song.videoId)
  songIdRef.current = song.videoId
  const [semitones, setSemitones] = useState(0)
  const [pitchError, setPitchError] = useState<string | null>(null)
  const [preset, setPreset] = useState<PresetId | 'custom'>('all')
  const [exportOpen, setExportOpen] = useState(false)
  // the dialog closes on success, so the result is reported here
  const [exportNotice, setExportNotice] = useState<{ text: string; path: string } | null>(null)
  const [songBpm, setSongBpm] = useState<number | undefined>(song.bpm)
  const [songBpmPhase, setSongBpmPhase] = useState<number>(song.bpmPhase ?? 0)
  const [songBpmConfidence, setSongBpmConfidence] = useState<number | undefined>(
    song.bpmConfidence
  )

  const stemMeta = useMemo(() => buildStemMeta(Object.keys(buffers) as StemId[]), [buffers])

  // local files have no video to sync: the player runs audio-only, with a
  // placeholder panel where the YouTube iframe would be
  const isLocal = song.source === 'local'
  const youtubeUrl = isLocal ? null : `https://www.youtube.com/watch?v=${song.videoId}`
  // stems always play locally from the library; hiding the video just stops
  // streaming it from YouTube (and switches thumbnails to the local cache)
  const showVideo = !(settings?.hideVideo ?? false) && !isLocal
  const addedLabel = new Date(song.addedAt).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  })

  useEffect(() => {
    const generation = ++panGeneration.current
    setPans({})
    pansRef.current = {}
    setPanError(null)
    posRef.current = 0
    setPlaying(false)
    playingRef.current = false
    videoSyncAtRef.current = 0
    setYtReady(false)
    setDecodeError(null)
    setBuffers({})
    setDuration(song.duration || 0)
    setVols({})
    setMutes(new Set())
    setSolos(new Set())
    setPreset('all')
    setExportOpen(false)
    setExportNotice(null)
    // BPM is cached in the library, but the player also re-detects on load, so
    // start from the stored value instead of the previous song's tempo
    setSongBpm(song.bpm)
    setSongBpmPhase(song.bpmPhase ?? 0)
    setSongBpmConfidence(song.bpmConfidence)
    engine.stopAll()
    // the engine applies pitch lazily, so the UI keeps its own value
    setSemitones(0)
    setPitchError(null)
    void engine.setPitch(0)

    let cancelled = false
    window.stemkit
      .getPitch(song.videoId)
      .catch(() => 0)
      .then((n) => {
        if (cancelled) return
        setSemitones(n)
        return engine.setPitch(n).then(() => {
          if (!cancelled) setPitchError(engine.pitchError)
        })
      })
      .catch(() => {})
    setSongKey(song.key)
    // the songs list is not reloaded after detection or an override, so
    // song.key can be stale: detectKey returns the stored key cheaply and
    // only detects when none exists
    const hadKey = song.key !== undefined
    window.stemkit
      .detectKey(song.videoId)
      .then((k) => {
        if (!cancelled) setSongKey(k)
      })
      .catch(() => {
        // detection is best-effort: show '?' rather than analysing forever,
        // but keep a key we already had
        if (!cancelled && !hadKey) setSongKey({ detected: null })
      })
    const flushPan = (): void => {
      if (panSaveTimer.current !== null) clearTimeout(panSaveTimer.current)
      panSaveTimer.current = null
      const pending = pendingPan.current
      pendingPan.current = null
      if (pending) void window.stemkit.setStemPan(pending.videoId, pending.pans).catch(() => {})
    }
    window.addEventListener('beforeunload', flushPan)
    setDecoding(true)
    Promise.all([
      getDecoded(song.videoId),
      window.stemkit.getStemPan(song.videoId).catch(() => {
        if (!cancelled) setPanError('Could not load saved pan settings. Using center.')
        return {} as StemPanMap
      })
    ])
      .then(([decoded, savedPan]) => {
        if (cancelled) return
        const initialPans = Object.fromEntries(Object.keys(decoded).map((id) => {
          const value = savedPan[id as StemId]
          return [id, typeof value === 'number' && Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0]
        })) as StemPanMap
        pansRef.current = initialPans
        setPans(initialPans)
        setBuffers(decoded)
        engine.setBuffers(decoded)
        setVols(Object.fromEntries(Object.keys(decoded).map((id) => [id, 1])))

        // Estimate tempo and beat phase from the rhythm stem. Drums are ideal;
        // when the split had no drums, any remaining stem still gives a grid
        // the metronome can lock onto.
        const rhythmBuffer =
          decoded.drums ??
          decoded.other ??
          decoded.bass ??
          decoded.guitar ??
          decoded.piano ??
          decoded.vocals
        if (rhythmBuffer) {
          const bpmResult = detectBpm(rhythmBuffer)
          if (bpmResult.bpm > 0) {
            setSongBpm(bpmResult.bpm)
            setSongBpmPhase(bpmResult.phase)
            setSongBpmConfidence(bpmResult.confidence)
            // cache it in the library so the next open has the tempo instantly
            if (
              song.bpm !== bpmResult.bpm ||
              song.bpmPhase !== bpmResult.phase ||
              song.bpmConfidence !== bpmResult.confidence
            ) {
              void window.stemkit
                .setBpm(song.videoId, bpmResult.bpm, bpmResult.phase, bpmResult.confidence)
                .catch(() => {})
            }
          }
        }

        const d = engine.trackDuration()
        if (d > 0) setDuration(d)
        setDecoding(false)
      })
      .catch((err) => {
        if (cancelled) return
        setDecoding(false)
        setDecodeError(err instanceof Error ? err.message : String(err))
      })

    return () => {
      cancelled = true
      if (panGeneration.current === generation) ++panGeneration.current
      window.removeEventListener('beforeunload', flushPan)
      flushPan()
      engine.stopAll()
      hostRef.current?.destroy()
      hostRef.current = null
    }
  }, [song.videoId])

  useEffect(() => {
    if (!showVideo) {
      hostRef.current?.destroy()
      hostRef.current = null
      setYtReady(false)
      return
    }
    if (decoding || decodeError || hostRef.current) return
    let disposed = false
    const container = containerRef.current
    if (!container) return

    const host = new YouTubeHost()
    hostRef.current = host
    void host
      .mount(container, song.videoId, (state: YTState) => {
        if (disposed || !engine.hasBuffers()) return
        if (state === 'playing') {
          videoSyncAtRef.current = 0
          if (!playingRef.current) {
            host.pause()
          }
        }
      })
      .then(() => {
        if (!disposed) setYtReady(true)
      })

    return () => {
      disposed = true
    }
    return () => {
      disposed = true
    }
  }, [song.videoId, decoding, decodeError, showVideo])

  useEffect(() => {
    engine.applyMix(vols, mutes, solos, master, pans)
  }, [vols, mutes, solos, master, pans])

  const changePan = (id: StemId, value: number): void => {
    const next = { ...pansRef.current, [id]: value }
    pansRef.current = next
    setPans(next)
    const generation = panGeneration.current
    const revision = ++panRevision.current
    pendingPan.current = { videoId: song.videoId, pans: next }
    if (panSaveTimer.current !== null) clearTimeout(panSaveTimer.current)
    panSaveTimer.current = setTimeout(() => {
      panSaveTimer.current = null
      const pending = pendingPan.current
      pendingPan.current = null
      if (!pending) return
      void window.stemkit.setStemPan(pending.videoId, pending.pans).then(() => {
        if (generation === panGeneration.current && revision === panRevision.current) setPanError(null)
      }).catch(() => {
        if (generation === panGeneration.current && revision === panRevision.current) {
          setPanError('Could not save pan settings. Your live pan is still applied.')
        }
      })
    }, 250)
  }

  useEffect(() => {
    if (!playing) return
    let raf = 0
    const tick = (): void => {
      posRef.current = engine.expected()

      const dur = engine.trackDuration()
      if (dur > 0 && posRef.current >= dur - 0.03) {
        posRef.current = dur
        engine.stopAll()
        playingRef.current = false
        setPlaying(false)
        hostRef.current?.pause()
        setBump((n) => n + 1)
        return
      }

      const now = performance.now()
      if (now - videoSyncAtRef.current > VIDEO_RESYNC_COOLDOWN) {
        const v = hostRef.current?.time() ?? 0
        if (Math.abs(v - posRef.current) > VIDEO_DRIFT_LIMIT) {
          videoSyncAtRef.current = now
          hostRef.current?.seek(posRef.current)
        }
      }
    }
    const loop = (): void => {
      tick()
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    const backup = setInterval(tick, 400)
    return () => {
      cancelAnimationFrame(raf)
      clearInterval(backup)
    }
  }, [playing])

  useEffect(() => {
    const id = setInterval(() => {
      const d = hostRef.current?.duration() ?? 0
      if (d > 0) {
        setDuration((prev) => (Math.abs(prev - d) > 0.5 ? d : prev))
      }
    }, 600)
    return () => clearInterval(id)
  }, [])

  const togglePlay = useCallback((): void => {
    if (decoding || decodeError) return
    if (playingRef.current) {
      playingRef.current = false
      engine.setPlaying(false, posRef.current)
      hostRef.current?.pause()
      setPlaying(false)
    } else {
      playingRef.current = true
      engine.resume()
      engine.setPlaying(true, posRef.current)
      hostRef.current?.play()
      setPlaying(true)
    }
  }, [decoding, decodeError, showVideo])

  const seekTo = useCallback(
    (t: number): void => {
      const clamped = Math.max(0, Math.min(duration > 0 ? duration - 0.05 : t, t))
      posRef.current = clamped
      engine.setPlaying(playingRef.current, clamped)
      videoSyncAtRef.current = performance.now()
      hostRef.current?.seek(clamped)
      setBump((n) => n + 1)
    },
    [duration]
  )

  const getPosition = useCallback((): number => {
    void bump
    return posRef.current
  }, [bump])

  const exportStem = useCallback(
    (stem: string): void => {
      void window.stemkit.exportStem(song.videoId, stem)
    },
    [song.videoId]
  )

  const runExport = async (
    mode: ExportMode,
    selected: Set<string>,
    shifted: boolean,
    onProgress: OnProgress
  ): Promise<boolean> => {
    const opts = {
      videoId: song.videoId,
      title: song.title,
      stems: stemMeta.map((s) => s.id),
      selected: [...selected],
      vols,
      pans,
      semitones: shifted ? semitones : 0
    }
    // null means the user cancelled the picker. The original mix is exclusive
    // in the dialog, so either button exports just that one file.
    if (mode === 'mixed' || selected.has(MIX_ID)) {
      const path = selected.has(MIX_ID)
        ? await exportOriginal(opts, onProgress)
        : await exportMixed(opts, onProgress)
      if (path === null) return false
      setExportNotice({ text: `Exported to ${path}`, path })
      return true
    }
    const result = await exportSeparate(opts, onProgress)
    if (result === null) return false
    const files = result.count === 1 ? '1 file' : `${result.count} files`
    setExportNotice({ text: `Exported ${files} to ${result.path}`, path: result.path })
    return true
  }

  const applyPreset = (p: PresetId): void => {
    setPreset(p)
    setMutes(new Set())
    if (p === 'all') setSolos(new Set())
    else if (p === 'karaoke')
      setSolos(new Set<StemId>(stemMeta.filter((s) => s.id !== 'vocals').map((s) => s.id)))
    else if (p === 'acapella') setSolos(new Set<StemId>(['vocals']))
    else if (p === 'drumnbass') setSolos(new Set<StemId>(['drums', 'bass']))
  }

  const toggleMute = useCallback(
    (id: StemId): void => {
      setPreset('custom')
      const turningOn = !mutes.has(id)
      if (turningOn && solos.has(id)) {
        setSolos((prev) => {
          const next = new Set(prev)
          next.delete(id)
          return next
        })
      }
      setMutes((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    },
    [mutes, solos]
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // the dialog's buttons and checkboxes own Space and the number keys
      if (exportOpen) return
      if (e.target instanceof HTMLInputElement) return
      if (e.code === 'Space') {
        e.preventDefault()
        togglePlay()
        return
      }
      const lane = STEM_KEYS.indexOf(e.key)
      if (lane !== -1 && lane < stemMeta.length && !e.altKey && !e.ctrlKey && !e.metaKey) {
        toggleMute(stemMeta[lane].id)
      } else if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
        if (decoding || decodeError) return
        e.preventDefault()
        const step = e.shiftKey ? 15 : 5
        seekTo(posRef.current + (e.code === 'ArrowLeft' ? -step : step))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [togglePlay, toggleMute, stemMeta, seekTo, decoding, decodeError, exportOpen])

  const toggleSolo = (id: StemId): void => {
    setPreset('custom')
    const turningOn = !solos.has(id)
    if (turningOn && mutes.has(id)) {
      setMutes((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }
    setSolos((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div className="h-full flex flex-col">
      <header className="drag-region h-14 shrink-0 flex items-center justify-between px-6">
        <h2 className="text-sm font-semibold truncate">{song.title}</h2>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto px-6 pb-6">
        <div className="max-w-6xl mx-auto">
          <div className="flex items-stretch gap-4 h-[220px]">
            {showVideo && (
              <div className="relative w-[391px] shrink-0">
                <div className="absolute -inset-4 bg-violet-500/10 blur-3xl rounded-full pointer-events-none" />
                <div className="absolute inset-0 rounded-xl overflow-hidden ring-1 ring-white/10 bg-black shadow-2xl shadow-black/60">
                  <div ref={containerRef} className="absolute inset-0 [&_iframe]:w-full [&_iframe]:h-full" />
                  {!ytReady && (
                    <div className="absolute inset-0 flex items-center justify-center animate-pulse">
                      <span className="text-[10px] text-white/40 tracking-widest uppercase">loading…</span>
                    </div>
                  )}
                  {decodeError && (
                    <div className="absolute inset-x-3 bottom-3 flex justify-center rise-in">
                      <div className="glass rounded-lg px-3 py-1.5 text-xs text-rose-300 break-words">
                        {decodeError}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            <aside className="flex-1 min-w-0 glass rounded-2xl px-6 py-5 rise-in flex flex-col justify-between">
              <div className="flex items-center gap-4">
                <SongThumb
                  videoId={song.videoId}
                  className="w-32 h-[72px] rounded-lg object-cover bg-white/5 shrink-0 block"
                  iconClassName="w-7 h-7 text-white/25"
                />
                <div className="min-w-0 flex-1">
                  <h3 className="text-xl font-semibold leading-snug truncate">{song.title}</h3>
                  <p className="text-xs text-white/45 mt-1.5 font-mono truncate">
                    {fmtTime(song.duration)} · added {addedLabel}
                    {song.took ? ` · split in ${fmtTime(song.took)}` : ''}
                  </p>
                </div>
                <span className="shrink-0 text-xs px-3 py-1.5 rounded-full bg-white/5 text-white/50 font-medium">
                  {stemMeta.length} stems
                </span>
              </div>

              {!showVideo && decodeError && (
                <div className="rounded-xl bg-rose-500/10 border border-rose-400/20 px-3 py-2 text-xs text-rose-200 break-words">
                  {decodeError}
                </div>
              )}

              <div className="flex items-center gap-x-6 gap-y-2 flex-wrap">
                {stemMeta.map((meta) => (
                  <span key={meta.id} className="flex items-center gap-2 text-[14px] text-white/75">
                    <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: meta.color }} />
                    <span className="capitalize">{meta.label}</span>
                  </span>
                ))}
              </div>

              <div className="flex items-center gap-3">
                <button
                  onClick={() => setExportOpen(true)}
                  disabled={decoding || !!decodeError || stemMeta.length === 0}
                  className="no-drag glass rounded-xl px-5 py-3 text-[13px] font-medium text-white/70 hover:text-white hover:bg-white/10 transition-colors flex items-center gap-2 disabled:opacity-40"
                >
                  <DownloadIcon className="w-4 h-4" />
                  Export
                </button>
                {youtubeUrl && (
                  <button
                    onClick={() => window.stemkit.openExternal(youtubeUrl)}
                    className="no-drag glass rounded-xl px-5 py-3 text-[13px] font-medium text-white/70 hover:text-white hover:bg-white/10 transition-colors"
                  >
                    Open on YouTube
                  </button>
                )}
              </div>
            </aside>
          </div>

          <Transport
            playing={playing}
            duration={duration}
            getPosition={getPosition}
            onTogglePlay={togglePlay}
            onSeek={seekTo}
            preset={preset === 'custom' ? 'all' : preset}
            onPreset={applyPreset}
            master={master}
            onMaster={setMaster}
            songKey={songKey}
            semitones={semitones}
            onSemitones={(n) => {
              const id = song.videoId
              setSemitones(n)
              void engine
                .setPitch(n)
                .catch(() => {})
                .then(() => {
                  if (songIdRef.current === id) setPitchError(engine.pitchError)
                })
              void window.stemkit.setPitch(id, n).catch(() => {})
            }}
            onKeyOverride={(key) => {
              const id = song.videoId
              window.stemkit
                .setKeyOverride(id, key)
                .then((k) => {
                  if (songIdRef.current === id) setSongKey(k)
                })
                .catch(() => {})
            }}
            onKeyRedetect={() => {
              const id = song.videoId
              const previous = songKey
              // '…' while it runs, like the first detection
              setSongKey(undefined)
              window.stemkit
                .detectKey(id, true)
                .then((k) => {
                  if (songIdRef.current === id) setSongKey(k)
                })
                .catch(() => {
                  if (songIdRef.current === id) setSongKey(previous)
                })
            }}
            youtubeUrl={youtubeUrl ?? undefined}
          />

          {panError && <p role="status" className="mt-3 text-xs text-amber-300">{panError}</p>}
          {pitchError && <p role="status" className="mt-3 text-xs text-amber-300">{pitchError}</p>}
          {exportNotice && (
            <p role="status" className="mt-3 flex items-center gap-2 text-xs text-emerald-300">
              <span className="min-w-0 break-all">{exportNotice.text}</span>
              <button
                onClick={() => void window.stemkit.exportReveal(exportNotice.path).catch(() => {})}
                className="no-drag shrink-0 rounded-md px-2 py-0.5 text-white/70 hover:text-white hover:bg-white/10 transition-colors"
              >
                Show in folder
              </button>
            </p>
          )}
          {songBpm !== undefined && songBpm > 0 && (
            <MetronomeToggle
              bpm={songBpm}
              phase={songBpmPhase}
              confidence={songBpmConfidence}
              playing={playing}
              duration={duration}
              getPosition={getPosition}
            />
          )}
          <div className="mt-4 space-y-2">
            {decoding
              ? [...Array(4)].map((_, i) => (
                  <div
                    key={i}
                    className="glass rounded-xl h-16 animate-pulse"
                    style={{ animationDelay: `${i * 120}ms` }}
                  />
                ))
              : stemMeta.map((meta) => (
              <StemLane
                key={meta.id}
                meta={meta}
                buffer={buffers[meta.id] ?? null}
                duration={duration}
                getPosition={getPosition}
                audible={!mutes.has(meta.id) && (solos.size === 0 || solos.has(meta.id))}
                volume={vols[meta.id] ?? 1}
                pan={pans[meta.id] ?? 0}
                onPan={(value) => changePan(meta.id, value)}
                muted={mutes.has(meta.id)}
                soloed={solos.has(meta.id)}
                onToggleMute={() => toggleMute(meta.id)}
                onToggleSolo={() => toggleSolo(meta.id)}
                onVolume={(v) => setVols((prev) => ({ ...prev, [meta.id]: v }))}
                onSeek={seekTo}
                onExport={() => exportStem(meta.id)}
              />
            ))}
          </div>
        </div>
      </div>
      {exportOpen && (
        <ExportDialog
          stems={stemMeta}
          initial={initialSelection(stemMeta.map((s) => s.id), mutes, solos)}
          semitones={semitones}
          originalKey={songKey?.override ?? songKey?.detected ?? null}
          onClose={() => setExportOpen(false)}
          onExport={runExport}
        />
      )}
    </div>
  )
}
