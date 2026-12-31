// 一组中选一项时，Tab 停在哪里、方向键移到哪里。不可选的项都跳过。

interface PickItem { key: string; disabled?: boolean }

/** 选中且可选的一项；没有时是第一个可选的，都不可选时为 -1。 */
export function tabStop(items: readonly PickItem[], selected: string | undefined): number {
  const chosen = items.findIndex(({ key, disabled }) => key === selected && !disabled);
  return chosen >= 0 ? chosen : items.findIndex(({ disabled }) => !disabled);
}

/** 从 from 起（含它自己）朝 step 的方向找第一个可选的，首尾相接；都不可选时为 -1。 */
export function nextEnabled(items: ReadonlyArray<Pick<PickItem, "disabled">>, from: number, step: 1 | -1): number {
  const count = items.length;
  for (let moved = 0; moved < count; moved += 1) {
    const index = (from + step * moved + count * 2) % count;
    if (!items[index].disabled) return index;
  }
  return -1;
}
