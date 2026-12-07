import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { releasePage } from './update-status'

test('releasePage opens only the Release of a plain version on a configured GitHub repo', () => {
  expect(releasePage('9.9.9', '')).toBeNull()
  expect(releasePage('9.9.9', 'dome/dome')).toBe('https://github.com/dome/dome/releases/tag/v9.9.9')
  expect(releasePage('1.2.3-beta.1', 'dome/dome')).toBe('https://github.com/dome/dome/releases/tag/v1.2.3-beta.1')
  for (const bad of ['', '9.9', 'v9.9.9', '9.9.9/../../evil', '9.9.9?x=1', '9.9.9#a', 'https://evil.example', '9.9.9\n'])
    expect(releasePage(bad, 'dome/dome'), bad).toBeNull()
  for (const badRepo of ['dome', 'dome/a/b', 'https://evil.example/a/b', 'dome/repo?x=1'])
    expect(releasePage('1.0.0', badRepo), badRepo).toBeNull()
})

test('package.json publish does not point at upstream KapeCut', () => {
  const publish = JSON.parse(readFileSync('package.json', 'utf8')).build.publish
  if (publish) {
    expect(publish.owner).not.toBe('brewed-ops')
    expect(releasePage('1.0.0', `${publish.owner}/${publish.repo}`)).toBe(`https://github.com/${publish.owner}/${publish.repo}/releases/tag/v1.0.0`)
  }
})
