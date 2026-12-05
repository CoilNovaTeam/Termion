// Подсветка ошибок и предупреждений в выводе и распознавание приглашения оболочки.

import { describe, expect, it } from 'vitest'
import { alertsInText, looksLikePrompt } from '../src/shared/termText'

const words = (text: string) => alertsInText(text).map((a) => [a.kind, text.slice(a.start, a.end)])

describe('подсветка в выводе', () => {
  it('ошибки и предупреждения — целыми словами, без учёта регистра', () => {
    expect(words('npm ERR! code E404')).toEqual([['error', 'ERR']])
    expect(words('Job for nginx.service failed because the control process exited')).toEqual([['error', 'failed']])
    expect(words('warning: LF will be replaced by CRLF')).toEqual([['warn', 'warning']])
    expect(words('Permission denied (publickey).')).toEqual([['error', 'denied']])
    expect(words('bash: kubectl: command not found')).toEqual([['error', 'command not found']])
    expect(words('DeprecationWarning: Buffer() is deprecated')).toEqual([['warn', 'deprecated']])
  })

  it('по-русски тоже', () => {
    expect(words('Ошибка: не удалось открыть файл')).toEqual([
      ['error', 'Ошибка'],
      ['error', 'не удалось']
    ])
    expect(words('Предупреждение: диск почти заполнен')).toEqual([['warn', 'Предупреждение']])
  })

  it('не цепляется за части слов и обычный вывод', () => {
    expect(words('stderr redirected to /dev/null')).toEqual([])
    expect(words('terraform plan: 0 to add, 0 to change')).toEqual([])
    expect(words('Errata page and preferred settings')).toEqual([])
    expect(words('total 48 drwxr-xr-x 5 root root 4096 Dec  5 12:00 .')).toEqual([])
  })
})

describe('приглашение оболочки', () => {
  it('узнаёт типичные приглашения', () => {
    expect(looksLikePrompt('deploy@web-01:~/app$ ')).toBe(true)
    expect(looksLikePrompt('root@db:/# ')).toBe(true)
    expect(looksLikePrompt('PS C:\Users\demo> ')).toBe(true)
    expect(looksLikePrompt('~/projects ❯ ')).toBe(true)
    expect(looksLikePrompt('$ ')).toBe(true)
  })

  it('не принимает за приглашение прогресс и обычные строки', () => {
    expect(looksLikePrompt('######################################## 100.0%')).toBe(false)
    expect(looksLikePrompt('Downloading 45%')).toBe(false)
    expect(looksLikePrompt('deploy@web-01:~/app$ ls')).toBe(false)
    expect(looksLikePrompt('Building...')).toBe(false)
  })
})
