# spinal-organ-connector-merciyanis
Simple BOS-MERCIYANIS api connector to sync ticket events

https://merciyanis.notion.site/webhooks


https://merciyanis.notion.site/rest-api

## Getting Started

These instructions will guide you on how to install and make use of the spinal-organ-connector-merciyanis.

### Prerequisites

This module requires a `.env` file in the root directory with the following variables:

```bash
SPINAL_USER_ID=                             # The id of the user connecting to the spinalhub
SPINAL_PASSWORD=                            # The password of the user connecting to the spinalhub
SPINALHUB_IP=                               # The IP address of the spinalhub
SPINALHUB_PROTOCOL=                         # The protocol for connecting to the spinalhub (http or https)
SPINALHUB_PORT=                             # The port for connecting to the spinalhub
DIGITALTWIN_PATH=                           # The path of the digital twin in the spinalhub
SPINAL_ORGAN_NAME=                          # The name of the organ
SPINAL_CONFIG_PATH=                         # The path of the config file in the spinalhub exemple : /etc/Organs/{OrganName}
```

Optional flags (`1`/`0`, also `true`/`false`, `yes`/`no`, `on`/`off`). When unset, the connector keeps its historical behaviour:

```bash
# Dry-run: every write (hub and MerciYanis) is logged instead of executed.
# Any value other than 0/false/no/off also means dry-run.
DEBUG_MODE=1

# 1 (default): "Comptage de passage" tickets from MerciYanis are neither imported nor updated in the hub.
# 0: they are imported into the propreté process like the other propreté tickets
#    (with gmaoId = -1 so that the Mission connector does not push them).
IGNORE_COMPTAGE_PASSAGE=1

# 1 (default): hub propreté tickets that do not come from MerciYanis are created there.
# 0: no ticket is ever created in MerciYanis.
CREATE_TICKETS_IN_MERCIYANIS=1

# 1 (default): when a hub ticket linked to MerciYanis (MYId) is at a more advanced step than its
#    MerciYanis status, the status is pushed to MerciYanis, whoever handles the ticket
#    (Mission, SPIE, Challancin...), so MerciYanis tickets do not stay open forever.
# 0: MerciYanis statuses are never changed.
UPDATE_TICKETS_IN_MERCIYANIS=1

# 1 (default): MerciYanis tickets missing from the hub are imported whatever their status.
# 0: the ones already COMPLETED in MerciYanis are not imported (no new ticket straight in Clôturée).
IMPORT_COMPLETED_TICKETS=1

# Empty (default): the import limit is the previous lastSync (see "Status sync rules").
# Set: MerciYanis tickets created before this date are never imported, at start-up or by webhook.
#      Always give a time (local time): a date alone is read as UTC. An invalid date blocks every import.
MERCIYANIS_START_DATE=2027-01-05T00:00

# How the hub room of a MerciYanis ticket is found, from the name of the parent of the ticket's location.
# Empty (default, ACV): the room name contains that name.
# CATEGORY/attribute (ICV): this attribute of the room is equal to that name. An invalid value stops the connector.
ROOM_LOCATION_ATTRIBUTE=MERCIYANIS/parent_position_name
```

Put comments on their own line. The .env reader (dotenv) cuts an unquoted value at the first `#`: `FLAG=0   # comment` reads as `0`, and `PASSWORD=ab#cd` reads as `ab`. Put values that contain `#` in quotes (`PASSWORD="ab#cd"`).

Domain (process) of an imported ticket: it depends on its MerciYanis title, the names of the 3 processes come from the `.env`.

| MerciYanis title | Process | Hub ticket name |
|---|---|---|
| ACV: `Propreté`, `Consommables`, `Comptage de passage`, `Problème tablettes sanitaires`, `Poubelles - traitement des déchets` | `TICKET_PROCESS_PROPRETE` | `CNP-...` |
| ACV: `Fuite d'eau / Robinetterie` | `TICKET_PROCESS_PLOMBERIE` | `CNP-Fuite d'eau` |
| ACV: `Eclairage` | `TICKET_PROCESS_ELEC` | `CNP-Défaut d'éclairage` |
| ICV: `Besoin de nettoyage`, `Incident propreté`, `Plus d'essuie main`, `Plus de papier toilette`, `Plus de savon` | `TICKET_PROCESS_PROPRETE` | the MerciYanis title |
| ICV: `Fuite d'eau` | `TICKET_PROCESS_PLOMBERIE` | the MerciYanis title |
| any other title | `TICKET_PROCESS_PROPRETE`, with a warning in the logs | the MerciYanis title |

The prefix `MerciYanis - ` and a final number (`... (25)`) are ignored to find the process. ICV cleaning tickets do not get `gmaoId = -1`: put `GMAO.excludeMission = true` on the propreté process so that the Mission connector does not push them.

Status sync rules:

- Statuses only ever move **forward**, in both directions: MerciYanis → hub when MerciYanis is ahead, hub → MerciYanis when the hub is ahead. A reopening in MerciYanis is therefore not applied to the hub.
- At start-up, MerciYanis tickets missing from the hub are imported only if they were created after the previous `lastSync` of the organ, minus 1 hour. Older ones are history and are skipped (the log gives their count). On the very first start (`lastSync = 0`), the whole MerciYanis history is imported, completed tickets included unless `IMPORT_COMPLETED_TICKETS=0`.
- With `MERCIYANIS_START_DATE`, that date replaces `lastSync` as the import limit. A ticket whose import failed (no hub room, error) is therefore retried at each start-up. Conversely, a ticket deleted by hand from the hub but still in MerciYanis comes back at the next start-up. Tickets already linked keep syncing whatever their date.
- Set it before the first real start of a new building. The hub creation date of an imported ticket is the import date, not the MerciYanis one, so the start dates of the SPIE and Challancin connectors do not filter old MerciYanis tickets.
- `DEBUG_MODE` never writes `lastSync`, so every dry-run start behaves like the very first start.
- After start-up, new MerciYanis tickets are imported only through the `CREATE_TICKET` webhook. The periodic sync only updates tickets that are already linked.

Logs:

- At start-up: the build date (`npm run build`) and Node version, then `Options:` with the values actually used, then `lastSync`. An invalid flag value is reported just above, with the value used instead.
- Each fetch: the number of MerciYanis tickets per title and status (titles that only differ by a final number, `... (25)`, are counted together as `... (N)`). After start-up, the detail is printed again only when the counts change.
- With `ROOM_LOCATION_ATTRIBUTE`, at start-up: how many hub rooms of `ROOM_GROUP_NAME` have a location name, which of these names do not exist in MerciYanis, and which MerciYanis locations have no hub room (their tickets are not imported).
- `syncFromFetch`: how many tickets are linked to a hub ticket, moved forward in the hub, updated in MerciYanis, imported (per status), and not imported (per reason: date, already completed, no hub room).
- `syncPush`: how many hub propreté tickets were created in MerciYanis, and why the others were not. After start-up, it is printed only when something was created or failed, or when the reasons change.
- In `DEBUG_MODE`, every line describing a write starts with `[DEBUG_MODE]` and the summaries say `nothing written`.


### Installation

Clone this repository in the directory of your choice. Navigate to the cloned directory and install the dependencies using the following command:
    
```bash
spinalcom-utils i
```

To build the module, run:

```bash
npm run build
```

### Usage

Start the module with:

```bash
npm run start
```

Or using [pm2](https://pm2.keymetrics.io/docs/usage/quick-start/)
```bash
pm2 start index.js --name organ-connector-merciyanis
```


### Sequence Diagram — Mission <-> Mission Connector <-> Spinal <-> MerciYanis Connector <-> MerciYanis

```mermaid
sequenceDiagram
    participant Mission
    participant MissionConnector as Mission Connector
    participant Spinal
    participant MYConnector as MerciYanis Connector
    participant MerciYanis

    %% --- Initialization phase ---
    Note over MYConnector: Startup phase
    MYConnector->>Spinal: Connect to SpinalHub
    MYConnector->>MerciYanis: Check access_token validity
    alt Token expired
        MYConnector->>MerciYanis: Refresh access_token (using refresh_token)
    end
    MYConnector->>MYConnector: Start webhook server
    MYConnector->>MerciYanis: Pull all tickets
    MYConnector->>Spinal: Create missing tickets in Spinal

    %% --- Webhook: Ticket creation ---
    Note over MerciYanis,MYConnector: Webhook create event received
    MerciYanis-->>MYConnector: Webhook (ticket created)
    MYConnector->>Spinal: Create new ticket node
    alt Ticket ≠ "Comptage de passage"
        Spinal->>MissionConnector: Notify new ticket
        MissionConnector->>Mission: Create corresponding ticket
        Mission-->>MissionConnector: Return gmaoId
        MissionConnector->>Spinal: Update ticket with gmaoId
    else Ticket = "Comptage de passage"
        Note right of MYConnector: No Mission sync needed
    end

    %% --- Webhook: Ticket update (Comptage de passage only) ---
    Note over MerciYanis,MYConnector: Webhook update event
    MerciYanis-->>MYConnector: Webhook (ticket updated)
    MYConnector->>Spinal: Update ticket status (Comptage de passage only)

    %% --- Regular sync check ---
    Note over MYConnector: Periodic sync
    MYConnector->>MerciYanis: Pull all tickets
    MYConnector->>Spinal: Compare statuses
    alt Spinal ticket status is more advanced
        MYConnector->>MerciYanis: Update ticket status in MerciYanis
    end

    %% --- Mission update propagation ---
    Note over MissionConnector: Mission updates ticket
    Mission->>MissionConnector: Update ticket status
    MissionConnector->>Spinal: Update corresponding Spinal ticket
    Spinal->>MYConnector: Notify status change
    MYConnector->>MerciYanis: Update MerciYanis ticket
    

```


```