import { test } from 'node:test'
import assert from 'node:assert/strict'
import { foldForSearch, filterSongs } from '../src/renderer/src/lib/library-search.ts'

const song = (videoId, title) => ({ videoId, title, duration: 200, addedAt: 0 })

const songs = [
  song('aaaaaaaaaaa', 'Daft Punk - Get Lucky (Official Audio)'),
  song('bbbbbbbbbbb', 'Sezen Aksu - Şarkı Söylemek Lazım'),
  song('ccccccccccc', 'Beyoncé - Halo'),
  song('ddddddddddd', 'İstanbul Sokakları'),
  song('eeeeeeeeeee', '')
]

test('an empty or blank query keeps every song in order', () => {
  assert.deepEqual(filterSongs(songs, ''), songs)
  assert.deepEqual(filterSongs(songs, '   '), songs)
})

test('matching ignores case', () => {
  assert.deepEqual(filterSongs(songs, 'daft').map((s) => s.videoId), ['aaaaaaaaaaa'])
  assert.deepEqual(filterSongs(songs, 'LUCKY').map((s) => s.videoId), ['aaaaaaaaaaa'])
})

test('matching ignores accents and Turkish letters both ways', () => {
  assert.deepEqual(filterSongs(songs, 'beyonce').map((s) => s.videoId), ['ccccccccccc'])
  assert.deepEqual(filterSongs(songs, 'sarki soylemek').map((s) => s.videoId), ['bbbbbbbbbbb'])
  assert.deepEqual(filterSongs(songs, 'şarkı').map((s) => s.videoId), ['bbbbbbbbbbb'])
  assert.deepEqual(filterSongs(songs, 'istanbul').map((s) => s.videoId), ['ddddddddddd'])
  assert.deepEqual(filterSongs(songs, 'ISTANBUL').map((s) => s.videoId), ['ddddddddddd'])
})

test('every word has to match, in any order', () => {
  assert.deepEqual(filterSongs(songs, 'lucky daft').map((s) => s.videoId), ['aaaaaaaaaaa'])
  assert.deepEqual(filterSongs(songs, 'daft halo'), [])
})

test('a song without a title is found by its video id', () => {
  assert.deepEqual(filterSongs(songs, 'eeeee').map((s) => s.videoId), ['eeeeeeeeeee'])
})

test('foldForSearch lowercases and strips marks', () => {
  assert.equal(foldForSearch('ÇĞİÖŞÜ çğıöşü'), 'cgiosu cgiosu')
})
