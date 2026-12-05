import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync, openSync, readSync, closeSync } from 'fs'
import { readFile, cp } from 'fs/promises'
import { spawn } from 'child_process'
import { join } from 'path'
import { userDataDir } from './env'
import { KEY_NAMES } from '../shared/keys'
import { clampPitch } from '../shared/pitch-range'
import { DEFAULT_STEMS, type Song, type SongKey, type StemPanMap, type StemId } from '../shared/types'

function libraryFile(): string {
  return join(userDataDir(), 'library.json')
}

function songsRoot(): string {
  return join(userDataDir(), 'songs')
}

export function songDir(videoId: string): string {
  return join(songsRoot(), videoId)
}

export function stemsDir(videoId: string): string {
  return join(songDir(videoId), 'stems')
}

export function mixWavPath(videoId: string): string {
  return join(songDir(videoId), 'mix.wav')
}

export function rawDownloadPath(videoId: string): string {
  return join(songDir(videoId), 'raw.%(ext)s')
}

export function loadSongs(): Song[] {
  try {
    const raw = readFileSync(libraryFile(), 'utf8')
    const data = JSON.parse(raw)
    return Array.isArray(data.songs) ? data.songs : []
  } catch {
    return []
  }
}

export function saveSongs(songs: Song[]): void {
  mkdirSync(userDataDir(), { recursive: true })
  writeFileSync(libraryFile(), JSON.stringify({ songs }, null, 2))
}

export function upsertSong(song: Song): Song[] {
  const songs = loadSongs().filter((s) => s.videoId !== song.videoId)
  songs.unshift(song)
  saveSongs(songs)
  return songs
}

// rewrites only this song's entry, keeping its place in the list; a song
// removed while detection ran must not be resurrected, hence null + no write
export function patchSongKey(videoId: string, key: SongKey): Song | null {
  const songs = loadSongs()
  const song = songs.find((s) => s.videoId === videoId)
  if (!song) return null
  song.key = key
  saveSongs(songs)
  return song
}

export function setKeyOverride(videoId: string, override: string | null): SongKey {
  if (override !== null && !KEY_NAMES.includes(override)) throw new Error('Unknown key')
  const song = loadSongs().find((s) => s.videoId === videoId)
  if (!song) throw new Error('Unknown song')
  const { override: _old, ...rest } = song.key ?? { detected: null }
  const key: SongKey = override === null ? rest : { ...rest, override }
  patchSongKey(videoId, key)
  return key
}

export function removeSong(videoId: string): Song[] {
  const songs = loadSongs().filter((s) => s.videoId !== videoId)
  saveSongs(songs)
  // songDir('') would point at the songs root itself and take every other
  // song with it, so only ever delete a real single-segment id
  if (videoId && !videoId.includes('/') && !videoId.includes('\\') && videoId !== '.') {
    rmSync(songDir(videoId), { recursive: true, force: true })
  }
  return songs
}

// wipes the whole library off the disk; running jobs are cancelled by the
// caller first, otherwise they would keep writing into a deleted folder
export function clearLibrary(): void {
  saveSongs([])
  rmSync(songsRoot(), { recursive: true, force: true })
}

export function sanitizeName(name: string): string {
  const clean = name.replace(/[\\/:*?"<>|]/g, '-').trim()
  // joined under the export root: '..' would land in its parent
  if (clean === '.' || clean === '..') return 'stems'
  return clean.length > 0 ? clean.slice(0, 120) : 'stems'
}

// the bundled ffmpeg is a minimal static build without libmp3lame, so mp3 isn't
// an option — aac is a native encoder that needs no extra library
export function transcodeToAac(ffmpeg: string, input: string, output: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ['-y', '-i', input, '-c:a', 'aac', '-b:a', '256k', output])
    child.on('error', reject)
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code} writing ${output}`))
    )
  })
}

// aac needs the bundled ffmpeg passed in; a null ffmpeg copies the lossless wav
async function writeTo(
  src: string,
  dest: string,
  format: 'wav' | 'aac',
  ffmpeg: string | null
): Promise<void> {
  if (format === 'wav' || !ffmpeg) await cp(src, dest)
  else await transcodeToAac(ffmpeg, src, dest)
}

export async function exportStems(
  videoId: string,
  title: string,
  stems: string[],
  root: string,
  format: 'wav' | 'aac' = 'wav',
  ffmpeg: string | null = null
): Promise<{ path: string; count: number }> {
  const dir = stemsDir(videoId)
  const ext = format === 'aac' ? 'm4a' : 'wav'
  const target = join(root, sanitizeName(title || videoId))
  mkdirSync(target, { recursive: true })
  const names = stems.filter((name) => existsSync(join(dir, `${name}.wav`)))
  await Promise.all(
    names.map((name) => writeTo(join(dir, `${name}.wav`), join(target, `${name}.${ext}`), format, ffmpeg))
  )
  const mix = mixWavPath(videoId)
  if (existsSync(mix)) {
    await writeTo(mix, join(target, `${sanitizeName(title || 'full track')}.${ext}`), format, ffmpeg)
  }
  return { path: target, count: names.length + (existsSync(mix) ? 1 : 0) }
}

export function stemsFor(song?: Song | null): string[] {
  return song?.stems?.length ? song.stems : DEFAULT_STEMS
}

// the renderer may ask for a subset (export reads only the checked stems);
// anything not among the song's own stems is dropped, never read from disk
export function requestedStems(song: Song | null | undefined, requested: unknown): string[] {
  const all = stemsFor(song)
  if (!Array.isArray(requested)) return all
  return all.filter((id) => requested.includes(id))
}

function panSong(videoId: string): Song {
  const song = loadSongs().find((s) => s.videoId === videoId)
  if (!song || typeof videoId !== 'string' || !/^[\w-]+$/.test(videoId)) {
    throw new Error('Unknown song')
  }
  return song
}

function normalizePan(song: Song, value: unknown): StemPanMap {
  const pans: StemPanMap = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return pans
  const allowed = new Set<StemId>(['vocals', 'drums', 'bass', 'other', 'piano', 'guitar'])
  for (const id of stemsFor(song)) {
    if (!allowed.has(id as StemId)) continue
    const pan = (value as Record<string, unknown>)[id]
    if (typeof pan === 'number' && Number.isFinite(pan)) {
      pans[id as StemId] = Math.max(-1, Math.min(1, pan))
    }
  }
  return pans
}

// the rendered mix, or null while it hasn't been produced
export function loadMix(videoId: string): Buffer | null {
  panSong(videoId)
  const file = mixWavPath(videoId)
  return existsSync(file) ? readFileSync(file) : null
}

export function loadStemPan(videoId: string): StemPanMap {
  const song = panSong(videoId)
  try {
    return normalizePan(song, JSON.parse(readFileSync(join(songDir(videoId), 'pan.json'), 'utf8')))
  } catch {
    return {}
  }
}

export function saveStemPan(videoId: string, pans: unknown): void {
  const song = panSong(videoId)
  // Do not recreate a deleted song directory for a late player save.
  writeFileSync(join(songDir(videoId), 'pan.json'), JSON.stringify(normalizePan(song, pans), null, 2))
}

export function loadPitch(videoId: string): number {
  panSong(videoId)
  try {
    return clampPitch(JSON.parse(readFileSync(join(songDir(videoId), 'pitch.json'), 'utf8')).semitones)
  } catch {
    return 0
  }
}

export function savePitch(videoId: string, semitones: unknown): void {
  panSong(videoId)
  // Do not recreate a deleted song directory for a late player save.
  writeFileSync(join(songDir(videoId), 'pitch.json'), JSON.stringify({ semitones: clampPitch(semitones) }, null, 2))
}

// The renderer detects tempo from the decoded stems; cache the result on the
// song so re-opening it has the metronome ready without another analysis pass.
export function saveBpm(
  videoId: string,
  bpm: unknown,
  phase: unknown,
  confidence: unknown
): void {
  if (typeof bpm !== 'number' || !Number.isFinite(bpm) || bpm <= 0 || bpm > 400) return
  const songs = loadSongs()
  const song = songs.find((s) => s.videoId === videoId)
  if (!song) return
  song.bpm = Math.round(bpm * 100) / 100
  if (typeof phase === 'number' && Number.isFinite(phase)) song.bpmPhase = Math.max(0, phase)
  if (typeof confidence === 'number' && Number.isFinite(confidence)) {
    song.bpmConfidence = Math.max(0, Math.min(1, confidence))
  }
  saveSongs(songs)
}

export function stemsPresent(videoId: string, stems: string[]): boolean {
  const dir = stemsDir(videoId)
  if (!existsSync(dir)) return false
  return stems.every((name) => existsSync(join(dir, `${name}.wav`)))
}

// duration of a PCM wav by walking its RIFF chunks — used for local files,
// which have no yt-dlp metadata to read the length from. Returns 0 when the
// header can't be parsed (the player recovers from the decoded buffers)
export function wavDuration(path: string): number {
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    const header = Buffer.alloc(4096)
    const read = readSync(fd, header, 0, header.length, 0)
    if (
      read < 44 ||
      header.toString('ascii', 0, 4) !== 'RIFF' ||
      header.toString('ascii', 8, 12) !== 'WAVE'
    ) {
      return 0
    }
    let sampleRate = 0
    let channels = 0
    let bits = 0
    let off = 12
    while (off + 8 <= read) {
      const id = header.toString('ascii', off, off + 4)
      const size = header.readUInt32LE(off + 4)
      if (id === 'fmt ' && off + 24 <= read) {
        channels = header.readUInt16LE(off + 10)
        sampleRate = header.readUInt32LE(off + 12)
        bits = header.readUInt16LE(off + 22)
      } else if (id === 'data') {
        if (!sampleRate || !channels || !bits || size === 0) return 0
        return Math.round(size / ((sampleRate * channels * bits) / 8))
      }
      if (size === 0) return 0
      off += 8 + size + (size % 2)
    }
    return 0
  } catch {
    return 0
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

export async function stemBuffers(videoId: string, stems?: string[]): Promise<Record<string, Uint8Array>> {
  const list = stems ?? stemsFor(loadSongs().find((s) => s.videoId === videoId))
  const dir = stemsDir(videoId)
  const out: Record<string, Uint8Array> = {}
  // async parallel reads so ~400MB of WAV doesn't block the main process
  await Promise.all(
    list.map(async (name) => {
      const file = join(dir, `${name}.wav`)
      if (!existsSync(file)) throw new Error(`Missing stem ${name} for ${videoId}`)
      out[name] = new Uint8Array(await readFile(file))
    })
  )
  return out
}
