import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const page = readFileSync(new URL('../../how-to-play/index.html', import.meta.url), 'utf8')
const captions = readFileSync(new URL('../../public/tutorial/captions-en.vtt', import.meta.url), 'utf8')
const recordingScript = readFileSync(new URL('../../how-to-play/vo-script.md', import.meta.url), 'utf8')
const normalize = (text) => text.replace(/\s+/g, ' ').trim()

describe('the public tutorial', () => {
  it('links the three official rules intros in the agreed order before the walkthrough', () => {
    const episodes = [...page.matchAll(/href="https:\/\/www\.youtube\.com\/watch\?v=([^"]+)"/g)]
    expect(episodes.map((episode) => episode[1])).toEqual(['Zftv6Kh2zi4', 'giE5-sKMa4Q', 'PHjkSKQSzv4'])
    expect(page.indexOf('New to Hide + Seek? Watch the rules')).toBeLessThan(page.indexOf('<video '))
  })

  it('recommends the NYC medium game and identifies the two large games', () => {
    expect(page).toContain('We recommend the NYC Home Game intro: it shows a medium game, like the app’s maps.')
    const episodes = [...page.matchAll(/<li><a[^>]*>([^<]+) <span>([^<]+)<\/span><\/a><\/li>/g)]
    expect(episodes.map(([, title, details]) => [title, details.split(' · ').at(-1)])).toEqual([
      ['NYC Home Game', 'Medium game ↗'],
      ['UK', 'Large game ↗'],
      ['Japan', 'Large game ↗'],
    ])
  })

  it('provides the full walkthrough narration in the captions, transcript and recording script', () => {
    const transcript = [...page.matchAll(/<section id="[^"]+">\s*<h3>.*?<\/h3>\s*<p>(.*?)<\/p>/g)]
    const cues = captions.trim().split(/\n\n+/).slice(1)
    const script = [...recordingScript.matchAll(/^## \d:\d\d–\d:\d\d · .+\n\n(.+)$/gm)]
    expect(transcript).toHaveLength(6)
    expect(transcript[0][1]).toBe("Which train should we take? First, match the service day to when you're playing. Every dot is a station. Open Controls, then Ask, and pick a question type. For example, choose Radar, set five miles, and center it on the seekers. The preview shows how many stations a yes or a no would leave, so either answer tells us where to look next. Let's ask.")
    expect(script.map((scene) => scene[1])).toEqual(transcript.map((scene) => scene[1]))
    expect(cues.length).toBeGreaterThan(10)
    expect(normalize(cues.map((cue) => cue.split('\n').slice(1).join(' ')).join(' ')))
      .toBe(normalize(transcript.map((scene) => scene[1]).join(' ')))
  })

  it.each([
    ['ask', 0, '0:00', '0:29'],
    ['log', 29, '0:29', '0:56'],
    ['hider', 56, '0:56', '1:22'],
    ['endgame', 82, '1:22', '1:58'],
    ['review', 118, '1:58', '2:24'],
    ['play', 144, '2:24', '2:40'],
  ])('links the %s chapter to the matching transcript, recording script and video start', (chapter, seconds, time, end) => {
    expect(page).toContain(`href="#${chapter}" data-start="${seconds}"`)
    expect(page).toContain(`id="${chapter}">\n            <h3><span>${time}</span>`)
    expect(captions).toContain(`00:0${time}.220 -->`)
    expect(recordingScript).toContain(`## ${time}–${end} ·`)
  })
})
