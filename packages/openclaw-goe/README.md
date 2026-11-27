# go-e charger operations

`device_inventory` shows managed chargers by name. `goe_status` uses the assigned node and private requester binding. It automatically selects a single charger available to the current requester. When several chargers are available, pass the inventory ID of the selected charger.

The optional `section` argument of `goe_status` selects a group. `charging` is the default and preserves the basic status from earlier nodes. Nodes with telemetry add charging power in kW, current by phase, phase mode, cable state and energy since the vehicle was plugged in. `grid` gives measured voltage, frequency and grid diagnostics. `device` gives reachability, firmware, error, temperature and energy information as the charger provides it. Use `goe_history` for completed sessions. Existing callers can continue to pass `section: "history"` to `goe_status`.

1. Load `goe` and `device-management` using their built packages. Point `device-management.config.providers.goe` to the absolute go-e package directory containing `device-provider.json`.
2. Add a managed device with `kind: "ev_charger"`, `provider: "goe"`, its display name, site and room, and a `read` grant for the intended agent.
3. In `goe.config.devices`, bind the same `id` to the existing paired `nodeId` and the private requester `profileId`. For a compatible Node, include `network.device.read.v2` in `commands` and set the approved charger's six-digit `deviceKey`. Add `network.device.history.v1` and `network.device.stop.v1` to the binding for the features approved on that charger. Each charger on the same Node needs a distinct key. A Node with a single assignment may use `commands: ["network.device.read"]` without a key until it supports v2. The host must support the selected Matrix Node command through turn-bound `callGatewayTool`.
4. Allow `goe_status`, `goe_history` and `device_inventory` in the intended agent's tool policy. Live status and history both use the charger's `read` grant and private binding. Element selects the locally approved charger on its approved Wi-Fi. Grant `control` and allow `goe_stop` separately for a user who should be able to request a locally confirmed stop.

Store the real node ID, profile ID and device key in the deployment configuration. The extension accepts a v2 result only when the node confirms the assigned device key. `allowedCurrentAmps` is the currently allowed current, in amps.

### Completed sessions

Use `limit` to choose the page size (1–20, default 3). If the response has a `nextOffset`, pass it as `offset` with the same date bounds to read the next page.

For a date range, pass either or both bounds as timestamps with an explicit timezone, for example `from: "2026-10-01T00:00:00+02:00"` and `to: "2026-11-01T00:00:00+01:00"`. The range includes sessions that started at or after `from` and before `to`. Results are ordered by most recent session end.

An addressed `network.device.history.v1` node returns structured go-e sessions after verifying the assigned charger. Its arguments are `plugin`, `deviceKey`, `limit` (1–20), optional `offset` (default 0) and optional `from`/`to` in Unix milliseconds. The node applies the bounds before pagination and returns `hasMore: true` when further matches exist. The paired node reads the manufacturer JSON response and forwards the verified device key and the `startUnix`, `endUnix`, `energy`, `seconds_charged` and `still_running` fields for each returned session. OpenClaw projects completed sessions to start, end, energy in kWh and active charging time. The node keeps export authorization, URLs, Wi-Fi and chip identifiers private. Live JSON history requires the paired node and gateway to advertise this command.

On an addressed assignment the operator can configure `historyReport` as an absolute path to a trusted UTF-8 report file on the gateway. The German go-e export uses `Session ID`, `Charger-SN`, `Energie`, `Start`, `Ende`, `Gesamtzeit` and `Ladezeit`. The reader validates the session timestamp against the two local clock values and elapsed duration. It also accepts reports with explicit timezone offsets, energy in kWh and active duration in seconds. Rows are selected by the assigned six-digit charger serial, sorted by end time and projected to dates, energy and duration. The tool provides the file modification time so the requester can see the age of the configured report. A gateway operator manages report updates through the supported manufacturer export. Store a copy with private links and unrelated identity columns removed.

### Confirmed charging stop

`goe_stop` requires an addressed charger, the agent's separate inventory `control` grant, a current private turn and an invocable `network.device.stop.v1` command on the assigned node. The node asks the requester to confirm before acting, verifies charger identity and reports the outcome. With an already inactive charger it reports `alreadyStopped`. A verified `stopped` result is force-off on the charger. Restore automatic operation in the go-e app when desired. Check the live charge state following an unconfirmed stop result.

The tool reports stable error categories for session authority, assignment, node availability, deadlines and known Android failures. A transport handoff without a confirmed Android result returns `device_dispatch_unconfirmed`. Each error contains a fixed description.

When Element reports a specific discovery rejection, the tool distinguishes an unconfirmed Wi-Fi network, a missing or mismatched service serial number, and a service address that Android could not resolve. Earlier Element versions can still report the general discovery failure or discovery timeout.

Build the plugin against the same OpenClaw SDK that runs on the gateway. Install this device-management revision together with the provider. The inventory uses the host's callable tool view and the private binding to list authorized tools even during a Node outage. The live `commands` and `nodeReachability` fields describe the Node. The charger's `deviceReachability` is unknown in inventory. A verified status response reports it as online, and a failed attempt to reach its HTTP API reports it as unreachable from the Node. On hosts without the callable tool view the inventory shows the assigned charger identity and leaves its callable tools empty.

If the Node reports that its catalog is pending or its connection is renewing, the tool returns `device_node_not_ready`. The charger was not contacted, so its reachability remains unknown. `device_private_turn_required` means the gateway denied the current conversation. `device_android_permission_required` and `device_android_access_denied` distinguish a required Android permission from an Element refusal.
