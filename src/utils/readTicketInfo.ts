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

import type { SpinalNode } from 'spinal-env-viewer-graph-service';
import { getTicketInfo } from 'spinal-service-ticket';

export interface TicketInfoResult {
  info: Record<string, string | undefined>;
  /** False when the ticket has no 'default' attribute category (old ticket, or created by another tool). */
  hasAttributes: boolean;
}

/**
 * Reads ticket fields from the attributes (category 'default').
 * getTicketInfo returns undefined when the ticket does not have that category, which used to stop the whole sync.
 * A missing field is read from node.info, where tickets were stored before the June 2026 version of
 * spinal-service-ticket: a ticket already linked to MerciYanis must be recognised, or it would be imported twice.
 */
export async function readTicketInfo(ticket: SpinalNode<any>, fields: string[]): Promise<TicketInfoResult> {
  const attrs: Record<string, string> | undefined = await getTicketInfo(ticket, fields);
  const info: Record<string, string | undefined> = {};
  for (const field of fields) {
    info[field] = attrs?.[field] ?? ticket.info[field]?.get();
  }
  return { info, hasAttributes: attrs !== undefined };
}
