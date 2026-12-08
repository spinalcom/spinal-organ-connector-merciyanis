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

const TRUE_VALUES = ['1', 'true', 'yes', 'on'];
const FALSE_VALUES = ['0', 'false', 'no', 'off'];

/**
 * Reads a boolean flag from the environment.
 * Accepts 1/0, true/false, yes/no, on/off (case-insensitive).
 * An end-of-line comment is ignored: dotenv 8 keeps `FLAG=0   # comment` as "0   # comment".
 * Unset or empty -> `defaultValue`; any other value -> `invalidValue` (default: `defaultValue`) with a warning.
 */
export function envFlag(name: string, defaultValue: boolean, invalidValue = defaultValue): boolean {
  const raw = process.env[name]?.replace(/#.*$/, '').trim().toLowerCase();
  if (!raw) return defaultValue;
  if (TRUE_VALUES.includes(raw)) return true;
  if (FALSE_VALUES.includes(raw)) return false;
  console.warn(`${name}="${process.env[name]}" is not a valid boolean, using ${invalidValue ? 1 : 0}`);
  return invalidValue;
}
