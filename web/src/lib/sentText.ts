const IMAGE_MARK = /\[Image #\d+\]/gu

const plain = (text: string) => text.replace(IMAGE_MARK, ' ').replace(/\s+/gu, ' ').trim()

export function sameSentText(recorded: string, sent: string): boolean {
  if (recorded === sent) return true
  return recorded.search(IMAGE_MARK) >= 0 && plain(recorded) === plain(sent)
}
