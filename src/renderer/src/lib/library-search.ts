import type { Song } from '../../../shared/types'

// lowercase and drop accents so "beyonce" finds "Beyoncé" and "sarki" finds
// "Şarkı". NFD splits İ into I + a combining dot, which the mark strip removes;
// the dotless ı has no decomposition, so it's mapped by hand
export function foldForSearch(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/ı/g, 'i')
}

// every word of the query has to appear somewhere in the title, in any order.
// The video id is searched too, so an untitled song can still be found
export function filterSongs<T extends Pick<Song, 'videoId' | 'title'>>(songs: T[], query: string): T[] {
  const words = foldForSearch(query).split(/\s+/).filter(Boolean)
  if (words.length === 0) return songs
  return songs.filter((song) => {
    const haystack = foldForSearch(`${song.title ?? ''} ${song.videoId}`)
    return words.every((word) => haystack.includes(word))
  })
}
