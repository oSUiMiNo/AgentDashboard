export function stepKey<T>(items: readonly T[], index: number, delta: 1 | -1): T | undefined {
  if (index < 0) {
    return delta > 0 ? items[0] : items[items.length - 1]
  }
  return items[index + delta]
}
