export const nextComboboxActiveIndex = (prev: number, delta: number, itemCount: number): number => {
  if (itemCount <= 0) return -1
  if (prev < 0 || prev >= itemCount) return delta > 0 ? 0 : itemCount - 1
  return (prev + delta + itemCount) % itemCount
}
