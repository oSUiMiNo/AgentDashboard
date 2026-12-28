import { hasSentMarks } from '@/lib/inlineImages'

const IMAGE_MARK = /\[Image #\d+\]/gu

const bare = (text: string) => text.replace(IMAGE_MARK, '').replace(/\s+/gu, '')

export function sameSentText(recorded: string, sent: string): boolean {
  if (recorded === sent) return true
  return hasSentMarks(recorded) && bare(recorded) === bare(sent)
}
