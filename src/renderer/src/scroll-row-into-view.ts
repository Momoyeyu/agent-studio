export const scrollRowIntoView = (
  container: Pick<
    HTMLElement,
    'clientHeight' | 'clientTop' | 'getBoundingClientRect' | 'scrollTop'
  >,
  row: Pick<HTMLElement, 'getBoundingClientRect'>
): void => {
  const viewportTop = container.getBoundingClientRect().top + container.clientTop
  const viewportBottom = viewportTop + container.clientHeight
  const { top, bottom } = row.getBoundingClientRect()
  if (top < viewportTop) container.scrollTop += top - viewportTop
  else if (bottom > viewportBottom) container.scrollTop += bottom - viewportBottom
}
