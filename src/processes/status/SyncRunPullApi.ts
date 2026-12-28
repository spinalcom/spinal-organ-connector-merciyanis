/*
 * Copyright 2021 SpinalCom - www.spinalcom.com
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

import moment = require('moment');
import {
  SpinalGraph,
  SpinalGraphService,
  SpinalNode,
  SpinalNodeRef,
} from 'spinal-env-viewer-graph-service';

import type OrganConfigModel from '../../model/OrganConfigModel';

import serviceDocumentation from 'spinal-env-viewer-plugin-documentation-service';

import { bus, WebhookEvent } from '../../utils/bus';

import { ClientApi } from '../../services/client/ClientAuth';

import { spinalServiceTicket, updateTicketAttributes } from 'spinal-service-ticket';
import { ITicket } from '../../interfaces/api/ITicket';
import { TicketWebhookPayload } from '../../interfaces/api/IWebhook';
import { envFlag } from '../../utils/envFlag';
import { envDate } from '../../utils/envDate';
import { envAttribute } from '../../utils/envAttribute';
import { Counts } from '../../utils/counts';
import { readTicketInfo } from '../../utils/readTicketInfo';

const COMPTAGE_PASSAGE_TITLE = 'Comptage de passage';

/** MerciYanis statuses, in workflow order (for the logs). */
const MY_STATUSES = ['NEW', 'PENDING', 'IN_PROGRESS', 'COMPLETED'];

/**
 * MerciYanis ticket titles that get gmaoId = -1 on node.info when imported,
 * so that the Mission connector does not push them (MLS tickets).
 */
const TITLES_BLOCKED_FOR_MISSION = ['Propreté', 'Consommables', COMPTAGE_PASSAGE_TITLE];

/**
 * Without MERCIYANIS_START_DATE, MerciYanis tickets missing from the hub at start-up are imported only if they
 * were created after the previous lastSync minus this margin (the margin covers the end of the previous run).
 */
const IMPORT_CUTOFF_MARGIN_MS = 60 * 60 * 1000;

/**
 * Title used to find the domain (process) of a ticket. ICV titles have a prefix and sometimes a final number:
 * "MerciYanis - Fuite d'eau" -> "Fuite d'eau", "MerciYanis - Besoin de nettoyage (25)" -> "Besoin de nettoyage".
 */
const titleKey = (title: string) => title.trim().replace(/^MerciYanis - /, '').replace(/ \(\d+\)$/, '');

/** Location names are compared without regard to case or surrounding spaces. */
const locationKey = (name: string) => name.trim().toLowerCase();

/**
 * Main purpose of this class is to pull data from client.
 *
 * @export
 * @class SyncRunPull
 */
export class SyncRunPullApi {
  graph: SpinalGraph<any>;
  config: OrganConfigModel;
  interval!: number;
  running: boolean;
  private apiClient: ClientApi;
  private spatialContextNode!: SpinalNode<any>;
  private ticketContextNode!: SpinalNode<any>;
  private ticketProcessNodeProprete!: SpinalNode<any>;
  private ticketProcessNodePlomberie!: SpinalNode<any>;
  private ticketProcessNodeElectricite!: SpinalNode<any>;
  private ticketPropreteStepNodes!: SpinalNodeRef[];
  private ticketPlomberieStepNodes!: SpinalNodeRef[];
  private ticketElectriciteStepNodes!: SpinalNodeRef[];

  private seenDeliveries = new Set<string>(); // basic idempotency
  private mappingSteps = new Map<string, 'NEW' | 'PENDING' | 'IN_PROGRESS' | 'COMPLETED'>(); // map<stepName, clientStepName>
  private mappingTicketNames = new Map<string, { ticketName?: string, processName: string }>(); // map<titleKey, ...>; without ticketName, the hub ticket keeps the MerciYanis title
  private mappingTicketNameToMYCategoryId = new Map<string, string>(); // map<MY ticket name, MY category id>
  private allStepNames = ['Attente de lect.avant Execution', 'Attente de réalisation', 'Réalisation partielle', 'Clôturée', 'Refusée']
  private allClientStepNames = ['NEW', 'PENDING', 'IN_PROGRESS', 'COMPLETED', 'COMPLETED']
  private ticketNamesPlomberie = ["Fuite d'eau / Robinetterie", "Fuite d'eau"]
  private ticketNamesElectricite = ["Eclairage"]

  private roomNodes: SpinalNode<any>[] = [];

  /** Hub rooms by locationKey, only with ROOM_LOCATION_ATTRIBUTE. */
  private roomsByLocation = new Map<string, SpinalNode<any>>();

  private MYLocations: any[] = [];

  private currentlyPushingTickets = new Set<string>(); // guards against webhook race during syncPush

  // DEBUG_MODE=1 turns the connector into a dry-run: every write (Spinal graph + MerciYanis API)
  // is replaced by a clear `[DEBUG_MODE]` log of what would happen. Nothing is actually modified.
  // An unrecognised value (e.g. "oui") also means dry-run: when in doubt, write nothing.
  private debugMode = envFlag('DEBUG_MODE', false, true);

  // IGNORE_COMPTAGE_PASSAGE (default 1): "Comptage de passage" tickets from MerciYanis are neither
  // imported into the hub nor updated. 0 = they are handled like the other propreté tickets.
  private ignoreComptagePassage = envFlag('IGNORE_COMPTAGE_PASSAGE', true);

  // CREATE_TICKETS_IN_MERCIYANIS (default 1): the hub propreté tickets that do not come from
  // MerciYanis are created there (syncPush). 0 = no ticket is ever created in MerciYanis.
  private createInMerciYanis = envFlag('CREATE_TICKETS_IN_MERCIYANIS', true);

  // UPDATE_TICKETS_IN_MERCIYANIS (default 1): when a hub ticket linked to MerciYanis (MYId) is at a
  // more advanced step than its MerciYanis status, the status is pushed to MerciYanis, whatever
  // handles the ticket (Mission, SPIE, Challancin...). 0 = MerciYanis statuses are never changed.
  private updateInMerciYanis = envFlag('UPDATE_TICKETS_IN_MERCIYANIS', true);

  // IMPORT_COMPLETED_TICKETS (default 1): MerciYanis tickets missing from the hub are imported whatever
  // their status. 0 = the ones already COMPLETED in MerciYanis are not imported (no new ticket in Clôturée).
  private importCompleted = envFlag('IMPORT_COMPLETED_TICKETS', true);

  // MERCIYANIS_START_DATE (default: none): MerciYanis tickets created before this date are never imported.
  // It replaces lastSync as the import limit, so a ticket whose import failed is retried at each start-up.
  // NaN when the value is invalid: nothing is imported.
  private startDate = envDate('MERCIYANIS_START_DATE');

  // ROOM_LOCATION_ATTRIBUTE (default: none): "CATEGORY/attribute" of the hub rooms that holds the name of their
  // MerciYanis (parent) location. Unset = the room name contains the location name (ACV).
  private roomLocationAttribute = envAttribute('ROOM_LOCATION_ATTRIBUTE');

  /** Per-title counts of the previous fetch, to log them only when they change. */
  private lastFetchCounts?: string;
  /** Tickets syncPush could not send at the previous run, to log them only when they change. */
  private lastPushProblems = '|';
  /** Hub tickets without 'default' attributes at the previous run, to log them only when the count changes. */
  private lastWithoutAttributes = 0;

  constructor(graph: SpinalGraph<any>, config: OrganConfigModel) {
    this.graph = graph;
    this.config = config;
    this.running = false;
    this.apiClient = ClientApi.getInstance();
    this.mappingSteps.set('Attente de lect.avant Execution', 'NEW');
    this.mappingSteps.set('Attente de réalisation', 'PENDING');
    this.mappingSteps.set('Réalisation partielle', 'IN_PROGRESS');
    this.mappingSteps.set('Clôturée', 'COMPLETED');
    this.mappingSteps.set('Refusée', 'COMPLETED');

    this.mappingTicketNames.set('Consommables', { ticketName: 'CNP-Consommable sanitaires', processName: process.env.TICKET_PROCESS_PROPRETE! });
    this.mappingTicketNames.set('Propreté', { ticketName: 'CNP-Problème propreté', processName: process.env.TICKET_PROCESS_PROPRETE! });
    this.mappingTicketNames.set('Comptage de passage', { ticketName: 'CNP-Comptage de passage', processName: process.env.TICKET_PROCESS_PROPRETE! });
    this.mappingTicketNames.set("Fuite d'eau / Robinetterie", { ticketName: "CNP-Fuite d'eau", processName: process.env.TICKET_PROCESS_PLOMBERIE! });
    this.mappingTicketNames.set('Eclairage', { ticketName: "CNP-Défaut d'éclairage", processName: process.env.TICKET_PROCESS_ELEC! });
    this.mappingTicketNames.set('Problème tablettes sanitaires', { ticketName: "CNP-Problème tablettes sanitaires", processName: process.env.TICKET_PROCESS_PROPRETE! });
    //  This should not really be used since these tickets will never be created from MY but rather from Spinal, but we put it here for consistency and in case we want to create them from MY in the future
    this.mappingTicketNames.set('Poubelles - traitement des déchets', { ticketName: "CNP-Poubelles - traitement des déchets", processName: process.env.TICKET_PROCESS_PROPRETE! });

    // ICV titles
    for (const title of ['Besoin de nettoyage', 'Incident propreté', "Plus d'essuie main", 'Plus de papier toilette', 'Plus de savon']) {
      this.mappingTicketNames.set(title, { processName: process.env.TICKET_PROCESS_PROPRETE! });
    }
    this.mappingTicketNames.set("Fuite d'eau", { processName: process.env.TICKET_PROCESS_PLOMBERIE! });

    this.mappingTicketNameToMYCategoryId.set('Consommables sanitaires', '019a0b26-e3b3-71fc-98b7-991a1228178c');
    this.mappingTicketNameToMYCategoryId.set('Problème propreté', '019a0b27-0e95-708c-b91a-9a36f6855712');
    // this.mappingTicketNameToMYCategoryId.set('Comptage de passage', '019a0b27-0e95-708c-b91a-9a36f6855712');
    // this.mappingTicketNameToMYCategoryId.set("Fuite d'eau / Robinetterie", '019a0b27-6cdb-700b-a505-29b35a59aaf5');
    // this.mappingTicketNameToMYCategoryId.set('Eclairage', '019a0b27-a18f-7038-987f-3481e854da9e');
    this.mappingTicketNameToMYCategoryId.set('Poubelles - traitement des déchets', '019d956d-98b0-76c9-8f75-3d5d238fde54')



  }


  async getNodeFromTicket(
    ticketNode: SpinalNode
  ): Promise<SpinalNode | undefined> {
    const parentNodes = await ticketNode.getParents([
      'SpinalSystemServiceTicketHasTicket',
    ]);
    for (const parent of parentNodes) {
      if (
        !['SpinalSystemServiceTicketTypeStep', 'analyticOutputs'].includes(
          parent.info.type.get()
        )
      ) {
        return parent;
      }
    }

    return undefined;
  }


  async getSpatialContext(): Promise<SpinalNode<any>> {
    const contexts = await this.graph.getChildren();
    for (const context of contexts) {
      if (context.info.name.get() === 'spatial') {
        // @ts-ignore
        SpinalGraphService._addNode(context);
        return context;
      }
    }
    throw new Error('Spatial Context Not found');
  }

  private waitFct(nb: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(
        () => {
          resolve();
        },
        nb >= 0 ? nb : 0
      );
    });
  }

  async getTicketContext(): Promise<SpinalNode<any>> {
    const contexts = await this.graph.getChildren();
    for (const context of contexts) {
      if (context.info.name.get() === process.env.TICKET_CONTEXT_NAME) {
        // @ts-ignore
        SpinalGraphService._addNode(context);
        return context;
      }
    }
    throw new Error('Ticket Context Not found');
  }

  async getTicketProcess(processName: string): Promise<SpinalNode<any>> {
    const context = await this.getTicketContext();
    const processes = await context.getChildren(
      'SpinalSystemServiceTicketHasProcess'
    );
    const ticketProcess = processes.find((proc) => {
      // @ts-ignore
      SpinalGraphService._addNode(proc);
      return proc.getName().get() === processName;
    });
    if (!ticketProcess) {
      throw new Error('Ticket Process Not found');
    }
    return ticketProcess;
  }

  async getRoomNodes(): Promise<SpinalNode<any>[]> {
    const contexts = await this.graph.getChildren();
    const context = contexts.find((context) => {
      return context.getName().get() === process.env.ROOM_CONTEXT_NAME;
    })
    if (!context) {
      throw new Error('Room Context Not found');
    }
    const categories = await context.getChildren('hasCategory')
    const category = categories.find((cat) => {
      return cat.getName().get() === process.env.ROOM_CATEGORY_NAME;
    });
    if (!category) {
      throw new Error('Room Category Not found');
    }
    const groups = await category.getChildren('hasGroup');
    const group = groups.find((grp) => {
      return grp.getName().get() === process.env.ROOM_GROUP_NAME;
    });
    if (!group) {
      throw new Error('Room Group Not found');
    }

    const rooms = await group.getChildren('groupHasgeographicRoom')

    for (const room of rooms) {
      SpinalGraphService._addNode(room);
    }
    return rooms;


  }

  /** Name of the MerciYanis (parent) location of a hub room, undefined when the room has no value in ROOM_LOCATION_ATTRIBUTE. */
  private async getLocationNameOfRoom(room: SpinalNode<any>): Promise<string | undefined> {
    if (!this.roomLocationAttribute) return room.getName().get().substring(0, 8);
    const { category, label } = this.roomLocationAttribute;
    // Unlike findOneAttributeInCategory, this never writes to the hub (no upgradeDate), so it is safe in DEBUG_MODE.
    const [attribute] = await serviceDocumentation.getAttributesByCategory(room, category, label);
    return attribute?.value.get()?.toString().trim() || undefined;
  }

  /** Fills roomsByLocation (ROOM_LOCATION_ATTRIBUTE). When several rooms share a location, the first one gets its tickets. */
  private async indexRoomsByLocation(): Promise<void> {
    this.roomsByLocation.clear();
    if (!this.roomLocationAttribute) return;
    for (const room of this.roomNodes) {
      const locationName = await this.getLocationNameOfRoom(room);
      if (!locationName) continue;
      const first = this.roomsByLocation.get(locationKey(locationName));
      if (first) {
        console.warn(`Hub rooms "${first.getName().get()}" and "${room.getName().get()}" have the same MerciYanis location "${locationName}": its tickets go to the first one`);
      } else {
        this.roomsByLocation.set(locationKey(locationName), room);
      }
    }
  }

  /** Start-up check of ROOM_LOCATION_ATTRIBUTE, both ways: hub rooms unknown in MerciYanis, and MerciYanis locations without a hub room. */
  private logRoomLocations(): void {
    if (!this.roomLocationAttribute) return;
    const { category, label } = this.roomLocationAttribute;
    const known = new Set(this.MYLocations.map((loc) => locationKey(loc.name ?? '')));
    const unknown = [...this.roomsByLocation].filter(([key]) => !known.has(key)).map(([key, room]) => `"${key}" (${room.getName().get()})`);
    console.log(
      `Rooms matched by ${category}/${label}: ${this.roomsByLocation.size} location(s) for ${this.roomNodes.length} hub room(s), ` +
      `${this.roomsByLocation.size - unknown.length} found in MerciYanis`
    );
    if (unknown.length) console.warn(`  - not in MerciYanis: ${unknown.slice(0, 10).join(', ')}${unknown.length > 10 ? ', ...' : ''}`);

    // A ticket is on a final location, and its room is found with the parent of that location.
    const locations = this.MYLocations.filter((loc) => !loc._isDeleted);
    const parentIds = new Set(locations.map((loc) => loc.parent).filter(Boolean));
    const ticketParentIds = new Set(locations.filter((loc) => loc.parent && !parentIds.has(loc._id)).map((loc) => loc.parent));
    const withoutRoom = locations.filter((loc) => ticketParentIds.has(loc._id) && !this.roomsByLocation.has(locationKey(loc.name ?? '')));
    if (withoutRoom.length) {
      const names = withoutRoom.map((loc) => loc.name).sort();
      console.warn(`  - ${names.length} MerciYanis location(s) without a hub room, their tickets are not imported: ${names.slice(0, 50).join(', ')}${names.length > 50 ? ', ...' : ''}`);
    }
  }

  getRoomNodeFromLocationName(locationName: string): SpinalNode<any> | null {
    if (this.roomLocationAttribute) {
      return this.roomsByLocation.get(locationKey(locationName)) ?? null;
    }
    const roomNode = this.roomNodes.find((room) => {
      return room.getName().get().includes(locationName);
    });
    if (!roomNode) {
      //console.warn(`Room node not found for location name: ${locationName}`);
      return null;
    }
    return roomNode;
  }

  private getProcessNodeFromTicketName(ticketName: string): SpinalNode<any> {
    const processNode = [this.ticketProcessNodeProprete, this.ticketProcessNodePlomberie, this.ticketProcessNodeElectricite].find((node) => {
      return node.getName().get() === this.mappingTicketNames.get(titleKey(ticketName))?.processName
    });

    if (!processNode) {
      console.warn(`Process node not found for ticket name: ${ticketName}, defaulting to Proprete process node.`);
      return this.ticketProcessNodeProprete;
    }

    return processNode;
  }

  private getStepsFromTicketName(ticketName: string): SpinalNodeRef[] {
    if (this.ticketNamesPlomberie.includes(titleKey(ticketName))) {
      return this.ticketPlomberieStepNodes;
    }
    else if (this.ticketNamesElectricite.includes(titleKey(ticketName))) {
      return this.ticketElectriciteStepNodes;
    }
    // default
    else {
      return this.ticketPropreteStepNodes;
    }
  }

  /**
   * gmaoId is the one ticket field intentionally kept on node.info (not migrated to attributes),
   * because it is read synchronously (e.g. the `=== -1` discard test). addTicket only stores fields
   * in attributes, so we write gmaoId to node.info ourselves after the ticket node is created.
   */
  private setGmaoIdOnNodeInfo(ticketNodeId: string, gmaoId: number): void {
    if (this.debugMode) {
      console.log(`[DEBUG_MODE] Would set gmaoId=${gmaoId} on node.info of ticket ${ticketNodeId}`);
      return;
    }
    const ticketNode = SpinalGraphService.getRealNode(ticketNodeId);
    if (!ticketNode) {
      console.warn(`setGmaoIdOnNodeInfo: ticket node not found for id ${ticketNodeId}`);
      return;
    }
    if (ticketNode.info.gmaoId === undefined) {
      ticketNode.info.add_attr({ gmaoId });
    } else {
      ticketNode.info.gmaoId.set(gmaoId);
    }
  }


  /**
   * Finds a Spinal ticket node that already carries the given MerciYanis id (MYId attribute), used for
   * durable idempotency so a ticket pushed by syncPush is not re-created when MerciYanis echoes back its
   * CREATE_TICKET webhook.
   *
   * Only the propreté process is scanned: MerciYanis only ever creates propreté tickets, so a CREATE_TICKET
   * echo can only match a propreté ticket. And a newly created/pushed ticket always lands in the process's
   * first step (order 0), so we scan just that step rather than every ticket — closed/in-progress tickets can
   * never match a just-created CREATE_TICKET, so scanning them would be wasteful.
   */
  private async findSpinalTicketByMYId(myId: string): Promise<SpinalNode<any> | undefined> {
    const processes = [
      { steps: this.ticketPropreteStepNodes, processNode: this.ticketProcessNodeProprete }
    ];

    for (const { steps, processNode } of processes) {
      const firstStep = steps.find((step) => step.order?.get() === 0);

      let ticketNodes: SpinalNode<any>[];
      if (firstStep) {
        const firstStepNode = SpinalGraphService.getRealNode(firstStep.id.get());
        if (!firstStepNode) continue;
        ticketNodes = await firstStepNode.getChildren(['SpinalSystemServiceTicketHasTicket']);
      } else {
        // First step not identifiable — fall back to a full process scan to stay correct.
        console.warn('findSpinalTicketByMYId: first step (order 0) not found, falling back to full process scan.');
        ticketNodes = await processNode.findInContextByType(this.ticketContextNode, 'SpinalSystemServiceTicketTypeTicket');
      }

      for (const ticketNode of ticketNodes) {
        const { info } = await readTicketInfo(ticketNode, ['MYId']);
        if (info.MYId === myId) {
          return ticketNode;
        }
      }
    }
    return undefined;
  }

  private onCreateTicket = async (evt: WebhookEvent<TicketWebhookPayload>) => {
    if (this.seenDeliveries.has(evt.deliveryId)) return;
    this.seenDeliveries.add(evt.deliveryId);
    const ticketMerciYanis: ITicket = evt.payload.data as ITicket; // full ticket on creation

    try {
      const label = `MY #${ticketMerciYanis._number} "${ticketMerciYanis.title?.trim()}" (${ticketMerciYanis.status})`;
      if (this.isIgnoredTitle(ticketMerciYanis.title)) {
        console.log(`CREATE_TICKET ${label}: ignored (IGNORE_COMPTAGE_PASSAGE=1)`);
        return;
      }
      if (!this.importCompleted && ticketMerciYanis.status === 'COMPLETED') {
        console.log(`CREATE_TICKET ${label}: already completed, not imported (IMPORT_COMPLETED_TICKETS=0)`);
        return;
      }

      if (this.startDate !== undefined) {
        const { cutoff, reason } = this.getImportCutoff();
        if (this.isBefore(ticketMerciYanis._createdAt, cutoff)) {
          console.log(`CREATE_TICKET ${label}: ignored, ${reason}`);
          return;
        }
      }

      // Fast-path guard: skip if this ticket is being pushed by syncPush right now (sub-second window).
      const pushKey = `${ticketMerciYanis.title.trim()}|${ticketMerciYanis.location}`;
      if (this.currentlyPushingTickets.has(pushKey)) {
        console.log(`Ignoring CREATE_TICKET webhook for "${ticketMerciYanis.title}" — already being pushed by syncPush`);
        return;
      }

      // Durable guard: if a Spinal ticket already carries this MerciYanis id, this webhook is either our
      // own syncPush push echoing back, or a ticket already imported — do not create a duplicate.
      const existingTicket = await this.findSpinalTicketByMYId(ticketMerciYanis._id);
      if (existingTicket) {
        console.log(`Ignoring CREATE_TICKET webhook for MY ticket ${ticketMerciYanis._id} — a Spinal ticket with this MYId already exists.`);
        return;
      }

      const location_child = this.MYLocations.find(loc => loc._id === ticketMerciYanis.location);
      if (!location_child) {
        console.error(`Location with id ${ticketMerciYanis.location} not found in MYLocations.`);
        return;
      }

      const parent_location = this.MYLocations.find(loc => loc._id === location_child.parent);

      const ticketInfo = {
        name: this.mappingTicketNames.get(titleKey(ticketMerciYanis.title))?.ticketName || ticketMerciYanis.title.trim(),
        description: ticketMerciYanis.description || '',
        MYId: ticketMerciYanis._id,
        MYNumber: ticketMerciYanis._number,
        date: moment(ticketMerciYanis._createdAt).format('YYYY-MM-DD HH:mm:ss'),
        location: parent_location?.name,
        declarer_id: 'MerciYanis'
      };

      // gmaoId stays on node.info (the one field not in attributes); we write it after creation.
      const needsGmaoId = TITLES_BLOCKED_FOR_MISSION.includes(ticketMerciYanis.title.trim());

      const roomNode = ticketInfo.location ? this.getRoomNodeFromLocationName(ticketInfo.location) : null;
      if (!roomNode) {
        console.warn(`CREATE_TICKET ${label}: no hub room for MerciYanis location "${ticketInfo.location ?? '-'}", not imported`);
        return;
      }

      const processName = this.getProcessNodeFromTicketName(ticketMerciYanis.title.trim()).getName().get();
      if (this.debugMode) {
        console.log(`[DEBUG_MODE] CREATE_TICKET ${label}: would import "${ticketInfo.name}" into "${processName}" at room "${roomNode.getName().get()}"${needsGmaoId ? ' (+ gmaoId=-1)' : ''}`);
        return;
      }

      const ticketNodeId = await spinalServiceTicket.addTicket(
        ticketInfo,
        this.getProcessNodeFromTicketName(ticketMerciYanis.title.trim()).getId().get(),
        this.ticketContextNode.getId().get(),
        roomNode.getId().get()
      );
      if (needsGmaoId && typeof ticketNodeId === 'string') {
        this.setGmaoIdOnNodeInfo(ticketNodeId, -1);
      }
      console.log(`CREATE_TICKET ${label}: imported as "${ticketInfo.name}" into "${processName}" at room "${roomNode.getName().get()}"`);
    } catch (e) {
      console.error('CREATE_TICKET handler failed:', e);
      // optional: remove from seenDeliveries to allow retry logic
    }
  };

  /**
   * This function handles the UPDATE_TICKET webhook event.
   * It updates the corresponding ticket in Spinal if the status has changed
   */
  private onUpdateTicket = async (evt: WebhookEvent<TicketWebhookPayload>) => {
    if (this.seenDeliveries.has(evt.deliveryId)) return;
    this.seenDeliveries.add(evt.deliveryId);
    const payload: TicketWebhookPayload = evt.payload;
    const ticketMerciYanis: Partial<ITicket> = evt.payload.data; // only contains updated fields

    try {
      console.log(
        'Handling UPDATE_TICKET from bus:',
        evt.deliveryId,
        '| ID ticket :',
        payload._ticket
      );
      // console.log("CHANGED FIELDS:", ticketMerciYanis);
      const ticketStatus = ticketMerciYanis.status;
      if (!ticketStatus) {
        console.log('No status change detected, skipping update.');
        return;
      }
      const allTicketNodes = await this.ticketProcessNodeProprete.findInContextByType(this.ticketContextNode, 'SpinalSystemServiceTicketTypeTicket');
      // Ticket data now lives in attributes (category 'default'), not node.info, so we read each node's attributes to match by MYId.
      let matchingNode: SpinalNode<any> | undefined;
      let matchingInfo: Record<string, string | undefined> | undefined;
      for (const ticketNode of allTicketNodes) {
        const { info } = await readTicketInfo(ticketNode, ['MYId', 'stepId']);
        if (info.MYId === payload._ticket) {
          matchingNode = ticketNode;
          matchingInfo = info;
          break;
        }
      }
      if (!matchingNode || !matchingInfo) {
        // Not an error: tickets that were never imported (history, ignored title, IMPORT_COMPLETED_TICKETS=0...).
        console.log(`UPDATE_TICKET ${payload._ticket}: no hub ticket with this MYId, ignored.`);
        return;
      }
      if (this.ignoreComptagePassage && matchingNode.getName().get().includes(COMPTAGE_PASSAGE_TITLE)) {
        return;
      }
      SpinalGraphService._addNode(matchingNode);

      const currentStepId = matchingInfo.stepId;
      if (!currentStepId) {
        throw new Error(`Step information not found for ticket with MYId ${payload._ticket}.`);
      }
      const currentStep = this.ticketPropreteStepNodes.find((step) => {
        return step.id.get() === currentStepId;
      });

      if (!currentStep) {
        throw new Error(`Current step node not found for ticket with MYId ${payload._ticket}.`);
      }

      const targetStep = this.ticketPropreteStepNodes.find((step) => {
        return step.name.get() === this.getSpinalStepFromClientStep(ticketStatus);
      });

      if (!targetStep) {
        throw new Error(`Target step node not found for ticket with MYId ${payload._ticket} and status ${ticketStatus}.`);
      }

      // Only move forward, like the periodic catch-up: MerciYanis must never move a hub ticket back,
      // e.g. when it echoes the status the hub has just pushed to it (Refusée -> COMPLETED -> Clôturée).
      if (this.allStepNames.indexOf(targetStep.name.get()) <= this.allStepNames.indexOf(currentStep.name.get())) {
        console.log(`UPDATE_TICKET ${payload._ticket}: MerciYanis status ${ticketStatus} is not ahead of hub step "${currentStep.name.get()}", nothing to do.`);
        return;
      }

      if (this.debugMode) {
        console.log(`[DEBUG_MODE] onUpdateTicket: Would move Spinal ticket ${payload._ticket} from "${currentStep.name.get()}" to "${targetStep.name.get()}" (MerciYanis status: ${ticketStatus})`);
        return;
      }

      await spinalServiceTicket.moveTicket(
        matchingNode.getId().get(),
        currentStep.id.get(),
        targetStep.id.get(),
        this.ticketContextNode.getId().get()
      );

      console.log(
        'Ticket updated:',
        payload._ticket,
        ' to status:',
        targetStep.name.get()
      );
    } catch (e) {
      console.error('UPDATE_TICKET handler failed:', e);
      // optional: remove from seenDeliveries to allow retry logic
    }
  };

  /** Creation date (ms) under which a MerciYanis ticket missing from the hub is not imported at start-up, and its origin for the logs. */
  private getImportCutoff(): { cutoff: number, reason: string } {
    if (this.startDate !== undefined) {
      return Number.isNaN(this.startDate)
        ? { cutoff: Infinity, reason: 'blocked: MERCIYANIS_START_DATE is invalid' }
        : { cutoff: this.startDate, reason: `created before ${new Date(this.startDate).toISOString()} (MERCIYANIS_START_DATE)` };
    }
    const lastSync = this.config.lastSync.get();
    // lastSync = 0 on the very first start: everything is imported.
    if (!(lastSync > 0)) return { cutoff: 0, reason: '' };
    const cutoff = lastSync - IMPORT_CUTOFF_MARGIN_MS;
    return { cutoff, reason: `created before ${new Date(cutoff).toISOString()} (last sync - 1h)` };
  }

  /** True when the ticket was created before `cutoff`. An unreadable creation date only counts when nothing may be imported. */
  private isBefore(createdAt: Date | string, cutoff: number): boolean {
    return cutoff === Infinity || new Date(createdAt).getTime() < cutoff;
  }

  /** True for MerciYanis tickets that must be skipped ("Comptage de passage" while IGNORE_COMPTAGE_PASSAGE=1). */
  private isIgnoredTitle(title: string): boolean {
    return this.ignoreComptagePassage && title.trim() === COMPTAGE_PASSAGE_TITLE;
  }

  /**
   * Fetches every MerciYanis ticket, minus the ignored ones.
   * Logs the count per title and status, in full only when it changed since the previous fetch.
   */
  private async fetchMerciYanisTickets(): Promise<ITicket[]> {
    const tickets = await this.apiClient.getAllTickets();
    const kept = tickets.filter((ticket) => !this.isIgnoredTitle(ticket.title));

    const byTitle = new Map<string, Counts>();
    for (const ticket of tickets) {
      // On ICV the title ends with a number that changes ("Besoin de nettoyage (25)"): one line for all of them, not hundreds.
      const title = ticket.title?.trim().replace(/ \(\d+\)$/, ' (N)') || '(no title)';
      if (!byTitle.has(title)) byTitle.set(title, new Counts());
      byTitle.get(title)!.add(ticket.status);
    }
    const lines = [...byTitle]
      .sort(([a, ca], [b, cb]) => cb.total - ca.total || a.localeCompare(b))
      .map(([title, counts]) => `  - ${title}: ${counts.total} (${counts.format(MY_STATUSES)})${this.isIgnoredTitle(title) ? ', ignored (IGNORE_COMPTAGE_PASSAGE=1)' : ''}`);
    const all = new Counts();
    for (const ticket of kept) all.add(ticket.status);

    const ignored = tickets.length - kept.length;
    const head = `MerciYanis: ${tickets.length} ticket(s) fetched${ignored ? `, ${ignored} ignored` : ''}`;
    const counts = lines.join('\n');
    if (counts === this.lastFetchCounts) {
      console.log(`${head}, same counts as the previous fetch`);
    } else {
      console.log(`${head}, ${kept.length} kept (${all.format(MY_STATUSES)}). Per title:`);
      for (const line of lines) console.log(line);
      this.lastFetchCounts = counts;
    }
    return kept;
  }

  private getSpinalStepFromClientStep(clientStepName: string): string | undefined {
    for (const [spinalStep, clientStep] of this.mappingSteps.entries()) {
      if (clientStep === clientStepName) return spinalStep;
    }
    return undefined;
  }

  checkTicketInfoObject(obj: { [key: string]: string }): boolean {
    return obj.hasOwnProperty('clientId') && obj.hasOwnProperty('stepId');
  }


  /**
   * This function updates MerciYanis when the ticket in hub is more up-to-date than in MY.
   * Requirement 1 : We have to be sure that the clientTicket recieved by this function is the most up-to-date
   * MY status for this ticket
   * @returns true if the MerciYanis status was updated (or would be, in DEBUG_MODE)
   */
  private async updateMerciYanisTicketToCorrectStep(clientTicket: ITicket, matchingNode: SpinalNode<any>): Promise<boolean> {
    if (!this.updateInMerciYanis) return false;
    const { info: ticketInfo } = await readTicketInfo(matchingNode, ['stepId']);
    const stepId = ticketInfo.stepId;

    const currentStep = this.getStepsFromTicketName(clientTicket.title.trim()).find((step) => {
      return step.id.get() === stepId;
    });

    if (!currentStep) {
      // Warn instead of throwing: a throw here aborted the whole fetch pass for every other ticket.
      console.warn(`[updateMerciYanisTicketToCorrectStep] Current step node not found for ticket with MYId ${clientTicket._id}, skipped.`);
      return false;
    }

    // Check if client status is inferior to current step
    const currentStepIndex = this.allStepNames.indexOf(currentStep.name.get());
    const currentClientStepIndex = this.allClientStepNames.lastIndexOf(clientTicket.status);
    if (currentClientStepIndex === -1) {
      console.error(`Unknown client ticket status: ${clientTicket.status} for ticket ID: ${clientTicket._id}`);
      return false;
    }

    if (currentClientStepIndex >= currentStepIndex) return false;

    const targetStatus = this.mappingSteps.get(currentStep.name.get());
    const label = `MY #${clientTicket._number} (${clientTicket._id}), hub ticket ${matchingNode._server_id ?? '?'}` +
      `${matchingNode.info.gmaoId?.get() !== undefined ? ` gmaoId ${matchingNode.info.gmaoId.get()}` : ''}`;
    if (this.debugMode) {
      console.log(`[DEBUG_MODE] ${label}: would update the MerciYanis status ${clientTicket.status} -> ${targetStatus} (hub step "${currentStep.name.get()}")`);
      return true;
    }
    // Awaited and caught: an unhandled rejection here used to crash the process.
    try {
      await this.apiClient.updateTicket(clientTicket._id, { status: targetStatus });
      console.log(`${label}: MerciYanis status ${clientTicket.status} -> ${targetStatus} (hub step "${currentStep.name.get()}")`);
      return true;
    } catch (e) {
      console.error(`[updateMerciYanisTicketToCorrectStep] Failed to update MerciYanis ticket ${clientTicket._id} to status ${targetStatus}:`, e);
      return false;
    }
  }

  /**
   * Syncs a Spinal ticket's step to match MerciYanis, used when MerciYanis is the source of truth
   * (propreté tickets). Acts as a catch-up for UPDATE_TICKET webhooks missed while the program was down.
   * Only moves the ticket FORWARD: if MerciYanis appears behind Spinal's current step, Spinal is left untouched.
   * @returns true if the hub ticket was moved (or would be, in DEBUG_MODE)
   */
  private async updateSpinalTicketToCorrectStep(clientTicket: ITicket, matchingNode: SpinalNode<any>): Promise<boolean> {
    SpinalGraphService._addNode(matchingNode); // without this the spinalServiceTicket.moveTicket will not do anything ( matchingNode undefined )
    const { info } = await readTicketInfo(matchingNode, ['stepId']);
    const stepId = info.stepId;

    const steps = this.ticketPropreteStepNodes;
    const currentStep = steps.find((step) => step.id.get() === stepId);
    if (!currentStep) {
      console.warn(`[updateSpinalTicketToCorrectStep] Current step node not found for ticket with MYId ${clientTicket._id}.`);
      return false;
    }

    const targetStepName = this.getSpinalStepFromClientStep(clientTicket.status);
    if (!targetStepName) {
      console.error(`[updateSpinalTicketToCorrectStep] Unknown client ticket status: ${clientTicket.status} for ticket ID: ${clientTicket._id}`);
      return false;
    }
    const targetStep = steps.find((step) => step.name.get() === targetStepName);
    if (!targetStep) {
      console.warn(`[updateSpinalTicketToCorrectStep] Target step "${targetStepName}" not found for ticket with MYId ${clientTicket._id}.`);
      return false;
    }

    // Only move forward: skip if the MerciYanis status maps to the same or an earlier step than the current one.
    const currentStepIndex = this.allStepNames.indexOf(currentStep.name.get());
    const targetStepIndex = this.allStepNames.indexOf(targetStepName);
    if (targetStepIndex <= currentStepIndex) {
      return false;
    }

    const label = `MY #${clientTicket._number} (${clientTicket._id}), hub ticket ${matchingNode._server_id ?? '?'}`;
    if (this.debugMode) {
      console.log(`[DEBUG_MODE] ${label}: would move the hub ticket "${currentStep.name.get()}" -> "${targetStep.name.get()}" (MerciYanis status ${clientTicket.status})`);
      return true;
    }

    await spinalServiceTicket.moveTicket(
      matchingNode.getId().get(),
      currentStep.id.get(),
      targetStep.id.get(),
      this.ticketContextNode.getId().get()
    );

    console.log(`${label}: hub ticket moved "${currentStep.name.get()}" -> "${targetStep.name.get()}" (MerciYanis status ${clientTicket.status})`);
    return true;
  }

  private getMYLocationIdFromRoomName(locationName: string): string | undefined {
    const parentLocation = this.MYLocations.find(loc => this.roomLocationAttribute
      ? locationKey(loc.name ?? '') === locationKey(locationName)
      : loc.name?.includes(locationName));
    if (!parentLocation) return undefined;
    // We need a child location under this parent to match the MY ticket structure
    const childLocation = this.MYLocations.find(loc => loc.parent === parentLocation._id);
    return childLocation?._id || parentLocation._id;
  }

  /**
   * Creates in MerciYanis the open hub propreté tickets that are not linked to it (CREATE_TICKETS_IN_MERCIYANIS).
   * Logs a summary at start-up, and afterwards only when a ticket was created, failed or could not be sent.
   */
  private async syncPush(isInit = false) {
    if (!this.createInMerciYanis) return;
    const propreteTickets = await this.ticketProcessNodeProprete.findInContext(this.ticketContextNode, (node) => {
      return (node.getType().get() === 'SpinalSystemServiceTicketTypeTicket');
    });

    const stats = { linked: 0, closed: 0, otherName: 0, created: 0, failed: 0 };
    const problems = new Counts(); // tickets that should go to MerciYanis but cannot, by reason
    const samples: string[] = [];
    const problem = (reason: string, ticket: SpinalNode<any>, detail = '') => {
      problems.add(reason);
      if (samples.length < 5) samples.push(`"${ticket.getName().get()}" (${ticket._server_id}): ${reason}${detail ? ` ${detail}` : ''}`);
    };

    for (const ticket of propreteTickets) {
      // Ticket data now lives in attributes (category 'default'), not node.info.
      const { info: ticketAttrs } = await readTicketInfo(ticket, ['MYId', 'stepId', 'declarer_id', 'description']);
      const MYId = ticketAttrs.MYId;
      if (MYId) { stats.linked++; continue; } // ticket is already in MY

      //const creationDate = ticket.info.creationDate?.get();
      //if (creationDate && creationDate < Date.now() - (7 * 24 * 60 * 60 * 1000)) continue;

      const stepId = ticketAttrs.stepId;
      const stepNodeRef = this.ticketPropreteStepNodes.find((step) => {
        return step.id.get() === stepId;
      });
      const stepName = stepNodeRef?.name.get();
      if (!stepName || ['Clôturée', 'Refusée'].includes(stepName)) { stats.closed++; continue; }

      // Reverse the CNP ticket name back to the MY ticket name
      const spinalTicketName = ticket.info.name.get();
      if (!spinalTicketName.startsWith('CNP-')) { stats.otherName++; continue; } // only sync tickets that follow the CNP naming convention

      const myTicketName = spinalTicketName.substring(4); // remove 'CNP-' prefix to get the MY ticket name to push

      // Get category ID from the ticket name
      const categoryId = this.mappingTicketNameToMYCategoryId.get(myTicketName);
      if (!myTicketName || !categoryId) {
        problem('no MerciYanis category', ticket);
        continue;
      }

      const elementOfTicket = await this.getNodeFromTicket(ticket);
      // if ticket attached to room node we fetch the MY location from the room name
      // if ticket attached to BIM object, we fetch the parent room then get the MY location from the room name.

      let locationName = undefined;
      let libelle = undefined;
      if (elementOfTicket && elementOfTicket.info.type.get() === 'geographicRoom') {
        locationName = await this.getLocationNameOfRoom(elementOfTicket);
        libelle = locationName;
      }
      if (elementOfTicket && elementOfTicket.info.type.get() === 'BIMObject') {
        const attr = await serviceDocumentation.findOneAttributeInCategory(elementOfTicket, 'REFERENTIEL', 'libelle');
        if (attr != -1) {
          libelle = attr.value.get();
        }

        const parentNodes = await elementOfTicket.getParentsInContext(this.spatialContextNode, 'hasBimObject');
        const roomNode = parentNodes.find((node) => {
          return node.info.type.get() === 'geographicRoom';
        });

        if (roomNode) {
          locationName = await this.getLocationNameOfRoom(roomNode);
          // Without REFERENTIEL/libelle on the equipment (ICV), the description gives the location name.
          if (this.roomLocationAttribute) libelle = libelle || locationName;
        }
      }

      if (!locationName || !libelle) {
        problem('no room or libelle', ticket);
        continue;
      }

      // Get the MY location ID from the room name
      const locationId = this.getMYLocationIdFromRoomName(locationName);
      if (!locationId) {
        problem('no MerciYanis location', ticket, `for "${locationName}"`);
        continue;
      }

      // MY only allows ticket creation with status 'NEW' — we update to the target status right after
      const targetStatus = this.mappingSteps.get(stepName) || 'NEW';

      const ticketPayload = {
        title: myTicketName,
        category: categoryId,
        location: locationId,
        assignees: [],
        followers: [],
        externalFollowers: [],
        status: 'NEW',
        description: `${ticketAttrs.declarer_id || 'unknown declarer'} / Localisation : ${libelle} \n ${ticketAttrs.description}` || ''
      };

      if (this.debugMode) {
        console.log(`[DEBUG_MODE] syncPush: would create a MerciYanis ticket for hub ticket "${spinalTicketName}" (${ticket._server_id}, step "${stepName}") at "${locationName}"${targetStatus !== 'NEW' ? `, then set its status to ${targetStatus}` : ''}`);
        stats.created++;
        continue;
      }

      const pushKey = `${myTicketName}|${locationId}`;
      this.currentlyPushingTickets.add(pushKey);
      try {
        console.log(`syncPush: Creating ticket in MY for Spinal ticket "${spinalTicketName}" with payload:`, ticketPayload);
        const created = await this.apiClient.createTicket(ticketPayload);
        stats.created++;
        console.log(`syncPush: Ticket created in MY (ID: ${created._id} | #${created._number}) for Spinal ticket: ${spinalTicketName}`);
        // Ticket data is stored in attributes (category 'default') via the service helper.
        await updateTicketAttributes(ticket, {
          MYId: created._id,
          MYNumber: created._number,
          date: moment(created._createdAt).format('YYYY-MM-DD HH:mm:ss'),
          location: locationName
        });

        // If the Spinal ticket is already past 'NEW', update the MY ticket to the correct status
        if (targetStatus !== 'NEW') {
          try {
            await this.apiClient.updateTicket(created._id, { status: targetStatus });
            console.log(`syncPush: Updated MY ticket ${created._id} to status ${targetStatus}`);
          } catch (e) {
            console.error(`syncPush: Failed to update status on MY ticket ${created._id}:`, e);
          }
        }
      } catch (e) {
        stats.failed++;
        console.error(`syncPush: Failed to create ticket in MY for ${spinalTicketName}:`, e);
      } finally {
        this.currentlyPushingTickets.delete(pushKey);
      }
    }

    const problemKey = `${problems.format()}|${samples.join('|')}`;
    const problemsChanged = problemKey !== this.lastPushProblems;
    this.lastPushProblems = problemKey;
    if (isInit || stats.created || stats.failed || problemsChanged) {
      const tag = this.debugMode ? ' [DEBUG_MODE, nothing written]' : '';
      console.log(
        `syncPush${tag}: ${propreteTickets.length} hub propreté ticket(s): ${stats.linked} already linked to MerciYanis, ` +
        `${stats.closed} closed or refused, ${stats.otherName} not named "CNP-...", ` +
        `${stats.created} ${this.debugMode ? 'to create' : 'created'} in MerciYanis, ${stats.failed} failed` +
        `${problems.total ? `, ${problems.total} cannot be sent (${problems.format()})` : ''}`
      );
      for (const sample of samples) console.log(`  - ${sample}`);
    }
  }



  /**
   * Sync tickets from API fetch
   * This function should check if tickets already exist in the database
   * If they do, update them (if need be), or create them.
   * As I see it, this function should be called only once at init then the rest is handled by webhooks
   * @param tickets Array of tickets fetched from API
   */
  private async syncFromFetch(tickets: ITicket[], updateOnly = false) {
    const { cutoff: importCutoff, reason: cutoffReason } = this.getImportCutoff();
    const stats = { linked: 0, hubMoved: 0, myUpdated: 0, notInHub: 0, completed: 0, failed: 0 };
    const beforeCutoff = new Counts(); // by MerciYanis status
    const imported = new Counts(); // by MerciYanis status
    const noRoom = new Counts(); // by MerciYanis location

    const propreteTickets = await this.ticketProcessNodeProprete.findInContext(this.ticketContextNode, (node) => {
      return (node.getType().get() === 'SpinalSystemServiceTicketTypeTicket');
    });

    const plomberieTickets = await this.ticketProcessNodePlomberie.findInContext(this.ticketContextNode, (node) => {
      return (node.getType().get() === 'SpinalSystemServiceTicketTypeTicket');
    });

    const electriciteTickets = await this.ticketProcessNodeElectricite.findInContext(this.ticketContextNode, (node) => {
      return (node.getType().get() === 'SpinalSystemServiceTicketTypeTicket');
    });


    // MYId now lives in attributes (category 'default') and can't be read from the synchronous
    // findInContext predicate, so we read it per node here and keep only tickets already synced to MerciYanis.
    // We also tag each node with its category. Both directions only ever move a ticket forward, so they converge:
    //  - 'proprete' tickets: MY -> Spinal when MY is ahead (MY handled them), and Spinal -> MY when Spinal is ahead
    //    (another provider, e.g. Challancin, updates them through the hub; UPDATE_TICKETS_IN_MERCIYANIS)
    //  - 'gmao' tickets (plomberie/électricité) are handled by the GMAO via Spinal -> Spinal is the source of truth (sync Spinal -> MY)
    const syncedTicketNodes: { node: SpinalNode<any>, MYId: string, category: 'proprete' | 'gmao' }[] = [];
    const withoutAttributes: SpinalNode<any>[] = [];
    const propreteSet = new Set(propreteTickets);
    for (const node of [...propreteTickets, ...plomberieTickets, ...electriciteTickets]) {
      const { info, hasAttributes } = await readTicketInfo(node, ['MYId']);
      if (!hasAttributes) withoutAttributes.push(node);
      if (info.MYId != undefined) {
        syncedTicketNodes.push({ node, MYId: info.MYId, category: propreteSet.has(node) ? 'proprete' : 'gmao' });
      }
    }
    if (withoutAttributes.length !== this.lastWithoutAttributes) {
      this.lastWithoutAttributes = withoutAttributes.length;
      console.warn(`${withoutAttributes.length} hub ticket(s) without 'default' attributes, read from node.info instead`);
      for (const node of withoutAttributes.slice(0, 5)) console.warn(`  - "${node.getName().get()}" (${node._server_id})`);
    }

    for (const clientTicket of tickets) {
      const match = syncedTicketNodes.find((t) => t.MYId === clientTicket._id);
      if (match) {
        stats.linked++;
        if (match.category === 'proprete' && await this.updateSpinalTicketToCorrectStep(clientTicket, match.node)) {
          stats.hubMoved++;
        }
        if (await this.updateMerciYanisTicketToCorrectStep(clientTicket, match.node)) {
          stats.myUpdated++;
        }
        continue; // move to next ticket after handling the update
      }

      stats.notInHub++;
      if (updateOnly) {
        continue;
      }

      // Do not import the history: only tickets created since MERCIYANIS_START_DATE, else since the previous run.
      if (this.isBefore(clientTicket._createdAt, importCutoff)) {
        beforeCutoff.add(clientTicket.status);
        continue;
      }

      // IMPORT_COMPLETED_TICKETS=0: a ticket already completed in MerciYanis would land straight in Clôturée.
      if (!this.importCompleted && clientTicket.status === 'COMPLETED') {
        stats.completed++;
        continue;
      }

      // Ticket does not exist, create it
      const title = clientTicket.title.trim();
      const ticketInfo = {
        name: this.mappingTicketNames.get(titleKey(title))?.ticketName || title,
        description: clientTicket.description || '',
        MYId: clientTicket._id,
        MYNumber: clientTicket._number,
        date: moment(clientTicket._createdAt).format('YYYY-MM-DD HH:mm:ss'),
        location: clientTicket.location?.parent?.name,
        declarer_id: 'MerciYanis'
      };

      // gmaoId stays on node.info (the one field not in attributes); we write it after creation.
      const needsGmaoId = TITLES_BLOCKED_FOR_MISSION.includes(title);

      try {
        const roomNode = ticketInfo.location ? this.getRoomNodeFromLocationName(ticketInfo.location) : null;
        if (!roomNode) {
          noRoom.add(ticketInfo.location || '(no location)');
          continue;
        }

        const processName = this.getProcessNodeFromTicketName(title).getName().get();
        const steps = this.getStepsFromTicketName(title);
        const targetStep = steps.find(step => step.name.get() === this.getSpinalStepFromClientStep(clientTicket.status));
        const label = `MY #${clientTicket._number} "${title}" (${clientTicket.status}, created ${ticketInfo.date})`;
        const where = `into "${processName}"${targetStep ? `, step "${targetStep.name.get()}"` : ''}, room "${roomNode.getName().get()}"${needsGmaoId ? ' (+ gmaoId=-1)' : ''}`;

        if (this.debugMode) {
          console.log(`[DEBUG_MODE] ${label}: would be imported ${where}`);
          imported.add(clientTicket.status);
          continue;
        }

        const ticketNodeId = await spinalServiceTicket.addTicket(
          ticketInfo,
          this.getProcessNodeFromTicketName(title).getId().get(),
          this.ticketContextNode.getId().get(),
          roomNode.getId().get()
        );
        if (typeof ticketNodeId !== 'string') {
          throw new Error('The spinal ticket creation did not return a valid ticket node id');
        }
        if (needsGmaoId) {
          this.setGmaoIdOnNodeInfo(ticketNodeId, -1);
        }

        if (clientTicket.status != 'NEW') {
          await spinalServiceTicket.moveTicket(
            ticketNodeId,
            steps[0]?.id.get(),
            targetStep?.id.get(),
            this.ticketContextNode.getId().get()
          );
        }
        imported.add(clientTicket.status);
        console.log(`${label}: imported ${where}`);
      } catch (e) {
        stats.failed++;
        console.error(`Error importing MerciYanis ticket #${clientTicket._number} (${clientTicket._id}):`, e);
      }
    }

    // Summary of the pass
    const tag = this.debugMode ? ' [DEBUG_MODE, nothing written]' : '';
    const linked = `${stats.linked} linked to a hub ticket (hub moved forward: ${stats.hubMoved}, MerciYanis status updated: ${stats.myUpdated})`;
    if (updateOnly) {
      console.log(`syncFromFetch${tag}: ${tickets.length} MerciYanis ticket(s): ${linked}, ${stats.notInHub} not in the hub (imported only at start-up or by webhook)`);
      return;
    }
    console.log(`syncFromFetch${tag}: ${tickets.length} MerciYanis ticket(s): ${linked}, ${stats.notInHub} not in the hub`);
    console.log(`  - ${this.debugMode ? 'to import' : 'imported'}: ${imported.total}${imported.total ? ` (${imported.format(MY_STATUSES)})` : ''}`);
    const skipped: string[] = [];
    skipped.push(importCutoff > 0
      ? `${beforeCutoff.total} ${cutoffReason}${beforeCutoff.total ? ` (${beforeCutoff.format(MY_STATUSES)})` : ''}`
      : `none skipped by date: lastSync = 0 (first start${this.debugMode ? ', or only DEBUG_MODE runs so far' : ''}), so the whole MerciYanis history is imported`);
    if (stats.completed) skipped.push(`${stats.completed} already COMPLETED (IMPORT_COMPLETED_TICKETS=0)`);
    if (noRoom.total) skipped.push(`${noRoom.total} without a hub room (${noRoom.format([], 10)})`);
    if (stats.failed) skipped.push(`${stats.failed} failed`);
    console.log(`  - not imported: ${skipped.join(', ')}`);
  }

  async init(): Promise<void> {
    console.log('Initiating SyncRunPull');
    if (this.debugMode) {
      console.log('⚠️  [DEBUG_MODE] Dry-run enabled — no real modifications will be made; all writes are logged only.');
    }
    // The values actually used, after parsing (an invalid value is reported above it with a warning).
    console.log(
      `Options: DEBUG_MODE=${this.debugMode ? 1 : 0}, ` +
      `IGNORE_COMPTAGE_PASSAGE=${this.ignoreComptagePassage ? 1 : 0}, ` +
      `CREATE_TICKETS_IN_MERCIYANIS=${this.createInMerciYanis ? 1 : 0}, ` +
      `UPDATE_TICKETS_IN_MERCIYANIS=${this.updateInMerciYanis ? 1 : 0}, ` +
      `IMPORT_COMPLETED_TICKETS=${this.importCompleted ? 1 : 0}`
    );
    const lastSync = this.config.lastSync.get();
    if (this.startDate === undefined) {
      console.log(`lastSync: ${lastSync > 0 ? new Date(lastSync).toISOString() : '0 (never synced: every MerciYanis ticket missing from the hub will be imported)'}`);
    } else {
      console.log(`lastSync: ${lastSync > 0 ? new Date(lastSync).toISOString() : '0'} (not used for the import: MERCIYANIS_START_DATE is set)`);
      if (Number.isNaN(this.startDate)) console.error('MERCIYANIS_START_DATE is invalid: no MerciYanis ticket will be imported');
      else console.log(`MERCIYANIS_START_DATE: only MerciYanis tickets created from ${new Date(this.startDate).toISOString()} are imported`);
    }
    if (process.env.SYNC_HUB_TO_MERCIYANIS !== undefined) {
      console.warn('SYNC_HUB_TO_MERCIYANIS is no longer used: set CREATE_TICKETS_IN_MERCIYANIS and UPDATE_TICKETS_IN_MERCIYANIS instead.');
    }
    try {
      // Init useful nodes
      this.ticketContextNode = await this.getTicketContext();
      this.spatialContextNode = await this.getSpatialContext();
      this.ticketProcessNodeProprete = await this.getTicketProcess(
        process.env.TICKET_PROCESS_PROPRETE!
      );
      this.ticketProcessNodePlomberie = await this.getTicketProcess(
        process.env.TICKET_PROCESS_PLOMBERIE!
      );

      this.ticketProcessNodeElectricite = await this.getTicketProcess(
        process.env.TICKET_PROCESS_ELEC!
      );

      this.ticketPropreteStepNodes = await spinalServiceTicket.getStepsFromProcess(
        this.ticketProcessNodeProprete.getId().get(),
        this.ticketContextNode.getId().get()
      );
      this.ticketPlomberieStepNodes = await spinalServiceTicket.getStepsFromProcess(
        this.ticketProcessNodePlomberie.getId().get(),
        this.ticketContextNode.getId().get()
      );
      this.ticketElectriciteStepNodes = await spinalServiceTicket.getStepsFromProcess(
        this.ticketProcessNodeElectricite.getId().get(),
        this.ticketContextNode.getId().get()
      );

      this.roomNodes = await this.getRoomNodes();
      await this.indexRoomsByLocation();


      bus.on('CREATE_TICKET', this.onCreateTicket);
      bus.on('UPDATE_TICKET', this.onUpdateTicket);

      // bus.on("DELETE_TICKET", this.onDeleteTicket)


      this.MYLocations = await this.apiClient.getAllLocations();
      this.logRoomLocations();
      const tickets = await this.fetchMerciYanisTickets();
      await this.syncFromFetch(tickets);

      await this.syncPush(true);
      if (this.debugMode) {
        console.log('[DEBUG_MODE] Would update config.lastSync');
      } else {
        this.config.lastSync.set(Date.now());
      }
      console.log('Init DONE !');
    } catch (e) {
      console.error(e);
    }
  }

  async run(): Promise<void> {
    console.log('Starting run...');
    if (this.debugMode) {
      console.log('⚠️  [DEBUG_MODE] Dry-run enabled — no real modifications will be made; all writes are logged only.');
    }
    this.running = true;
    const timeout = parseInt(process.env.PULL_INTERVAL!);
    await this.waitFct(timeout);
    while (true) {
      if (!this.running) break;
      const before = Date.now();
      try {
        console.log('Run...');
        const tickets = await this.fetchMerciYanisTickets();
        await this.syncFromFetch(tickets, true);

        await this.syncPush();

        console.log(`... Run finished in ${((Date.now() - before) / 1000).toFixed(1)} s`);
        if (this.debugMode) {
          console.log('[DEBUG_MODE] Would update config.lastSync');
        } else {
          this.config.lastSync.set(Date.now());
        }
      } catch (e) {
        console.error(e);
        await this.waitFct(1000 * 60);
      } finally {
        const delta = Date.now() - before;
        const timeout = parseInt(process.env.PULL_INTERVAL!) - delta;
        await this.waitFct(timeout);
      }
    }
  }

  stop(): void {
    this.running = false;
  }
}
export default SyncRunPullApi;
