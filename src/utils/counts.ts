/*
 * Copyright 2026 SpinalCom - www.spinalcom.com
 *
 * This file is part of SpinalCore.
 *
 * Please read all of the following terms and conditions
 * of the Free Software license Agreement ("Agreement")
 * carefully.
 *
 * This Agreement is a legally binding contract between
 * the Licensee (as defined below) and SpinalCom that
 * sets forth the terms and conditions that govern your
 * use of the Program. By installing and/or using the
 * Program, you agree to abide by all the terms and
 * conditions stated or referenced herein.
 *
 * If you do not agree to abide by these terms and
 * conditions, do not demonstrate your acceptance and do
 * not install or use the Program.
 * You should have received a copy of the license along
 * with this file. If not, see
 * <http://resources.spinalcom.com/licenses.pdf>.
 */

/** Counters for log summaries, e.g. `NEW 2, COMPLETED 40`. */
export class Counts {
  private counts = new Map<string, number>();

  add(key: string, n = 1): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + n);
  }

  get total(): number {
    let total = 0;
    for (const n of this.counts.values()) total += n;
    return total;
  }

  /** Keys listed in `order` first, in that order, then the others by decreasing count. */
  format(order: string[] = [], max = Infinity): string {
    const rank = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
    const entries = [...this.counts].sort(
      ([a, na], [b, nb]) => rank(a) - rank(b) || nb - na || a.localeCompare(b)
    );
    const shown = entries.slice(0, max).map(([key, n]) => `${key} ${n}`);
    if (entries.length > max) shown.push(`+${entries.length - max} more`);
    return shown.join(', ');
  }
}
