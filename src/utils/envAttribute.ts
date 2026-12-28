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

export interface AttributePath {
  category: string;
  label: string;
}

/**
 * Reads the path of a node attribute from the environment, as `CATEGORY/attribute`.
 * An end-of-line comment is ignored, as in envFlag.
 * Unset or empty -> undefined; invalid -> throws: matching on the wrong thing would put tickets in the wrong rooms.
 */
export function envAttribute(name: string): AttributePath | undefined {
  const raw = process.env[name]?.replace(/#.*$/, '').trim();
  if (!raw) return undefined;
  const parts = raw.split('/').map((part) => part.trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`${name}="${process.env[name]}" is invalid (expected CATEGORY/attribute, e.g. MERCIYANIS/parent_position_name)`);
  }
  return { category: parts[0], label: parts[1] };
}
