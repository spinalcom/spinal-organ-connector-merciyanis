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

/**
 * Reads a date from the environment, in ms (e.g. `2027-01-05T00:00`, local time; a date without time is UTC).
 * An end-of-line comment is ignored, as in envFlag.
 * Unset or empty -> undefined; invalid -> NaN with an error: the caller must then write nothing.
 */
export function envDate(name: string): number | undefined {
  const raw = process.env[name]?.replace(/#.*$/, '').trim();
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) console.error(`${name}="${process.env[name]}" is not a valid date (expected e.g. 2027-01-05T00:00)`);
  return ms;
}
