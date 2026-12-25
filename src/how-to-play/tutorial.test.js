import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const page = readFileSync(new URL('../../how-to-play/index.html', import.meta.url), 'utf8')
const captions = readFileSync(new URL('../../public/tutorial/captions-en.vtt', import.meta.url), 'utf8')
const recordingScript = readFileSync(new URL('../../how-to-play/vo-script.md', import.meta.url), 'utf8')
const normalize = (text) => text.replace(/\s+/g, ' ').trim()
const cueTimes = [...captions.matchAll(/^(\S+) --> (\S+)$/gm)].map(([, start, end]) =>
  [start, end].map((time) => time.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0)))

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
    expect(transcript[0][1]).toBe("Which train should we take? First, match the service day to when you're playing. Every dot is a station. Open Controls, then Ask, and pick a question type. For example, choose Radar, set five miles, and center it on the seekers. The preview will show us how many stations a yes or no would leave. So either answer tells us where to look next. Let's ask.")
    expect(script.map((scene) => scene[1])).toEqual(transcript.map((scene) => scene[1]))
    expect(cues.length).toBeGreaterThan(10)
    expect(normalize(cues.map((cue) => cue.split('\n').slice(1).join(' ')).join(' ')))
      .toBe(normalize(transcript.map((scene) => scene[1]).join(' ')))
  })

  it.each([
    ['ask', 0, '0:00', '0:23'],
    ['log', 23, '0:23', '0:46'],
    ['hider', 46, '0:46', '1:07'],
    ['endgame', 67, '1:07', '1:31'],
    ['review', 91, '1:31', '1:45'],
    ['play', 105, '1:45', '1:56'],
  ])('links the %s chapter to the matching transcript, recording script and video start', (chapter, seconds, time, end) => {
    expect(page).toContain(`href="#${chapter}" data-start="${seconds}"`)
    expect(page).toContain(`id="${chapter}">\n            <h3><span>${time}</span>`)
    expect(cueTimes.some(([start]) => start >= seconds && start < seconds + 0.5)).toBe(true)
    expect(recordingScript).toContain(`## ${time}–${end} ·`)
  })

  it('keeps captions ordered and within the edited walkthrough', () => {
    for (const [[start, end], i] of cueTimes.map((times, index) => [times, index])) {
      expect(start).toBeGreaterThanOrEqual(cueTimes[i - 1]?.[1] ?? 0)
      expect(end).toBeGreaterThan(start)
    }
    expect(cueTimes.at(-1)[1]).toBeLessThan(115.6)
  })
})
