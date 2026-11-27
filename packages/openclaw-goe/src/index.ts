import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  authorizedDevices,
  matchesDeviceBinding,
  registryFromOpenClawConfig,
} from "@infinitecable2/openclaw-device-management/policy";
import {
  callGatewayTool,
  hasGatewayToolRoutingContext,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  buildJsonPluginConfigSchema,
  definePluginEntry,
  type OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import {
  configuredReport,
  historyFields,
  historyPage,
  maxHistoryPageSize,
  parseHistoryQuery,
  readHistoryReport,
  structuredSessions,
} from "./history.js";
import { object as record, projectStatus, statusSections } from "./telemetry.js";

const provider = "goe";
const legacyCommand = "network.device.read";
const addressedCommand = "network.device.read.v2";
const stopCommand = "network.device.stop.v1";
const historyCommand = "network.device.history.v1";
const addressedCommands = new Set([addressedCommand, historyCommand, stopCommand]);
const idPattern = "^[a-z0-9][a-z0-9_-]{0,63}$";
const id = new RegExp(idPattern);
const deviceKeyPattern = /^[0-9]{6}$/;
const { configSchema } = JSON.parse(
  readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"),
);

type ChargerRoute =
  | { command: typeof legacyCommand; deviceKey?: never }
  | { command: typeof addressedCommand; deviceKey: string };
type ChargerBinding = { nodeId: string; profileId: string; historyReport?: string } & ChargerRoute;

function boundReadCommand(commands: unknown) {
  if (!Array.isArray(commands)) return;
  if (commands.length === 1 && commands[0] === legacyCommand) return legacyCommand;
  if (
    commands.includes(addressedCommand) &&
    commands.every((command) => addressedCommands.has(command)) &&
    new Set(commands).size === commands.length
  ) {
    return addressedCommand;
  }
}

function chargerRoute(entry: Record<string, unknown>): ChargerRoute | undefined {
  const { commands, deviceKey } = entry;
  const command = boundReadCommand(commands);
  if (command === legacyCommand && deviceKey === undefined) {
    return { command };
  }
  if (
    command === addressedCommand &&
    typeof deviceKey === "string" &&
    deviceKeyPattern.test(deviceKey)
  ) {
    return { command, deviceKey };
  }
}

function bindingFor(
  entries: readonly Record<string, unknown>[],
  deviceId: string,
): ChargerBinding | undefined {
  const matches = entries.filter((item) => item?.id === deviceId);
  const binding = matches[0];
  if (
    matches.length !== 1 ||
    typeof binding?.nodeId !== "string" ||
    !/^[a-f0-9]{64}$/.test(binding.nodeId) ||
    typeof binding.profileId !== "string" ||
    !id.test(binding.profileId)
  ) {
    return undefined;
  }
  const route = chargerRoute(binding);
  if (!route) return;
  const peers = entries.filter((item) => item.nodeId === binding.nodeId);
  if (peers.length > 1) {
    const routes = peers.map(chargerRoute);
    const keys = new Set(routes.map((item) => item?.deviceKey));
    if (keys.has(undefined) || keys.size !== peers.length) return;
  }
  const historyReport =
    route.command === addressedCommand ? configuredReport(binding.historyReport) : undefined;
  return {
    nodeId: binding.nodeId,
    profileId: binding.profileId,
    ...(historyReport && { historyReport }),
    ...route,
  };
}

const failureMessages = {
  invalid_request:
    "Specify a supported operation and select the charger using its ID from device_inventory.",
  invalid_history_query:
    "Use an explicit timezone in from and to, for example 2026-11-01T00:00:00+01:00. The start bound must precede the end; limit is 1–20 and offset is nonnegative.",
  device_selection_required: "Select a charger from device_inventory.",
  device_not_assigned: "That charger is unavailable for this assistant. Check device_inventory.",
  device_assignment_invalid:
    "The charger assignment is incomplete or ambiguous. Each charger on a shared node needs its own approved device key.",
  device_private_turn_required:
    "The current conversation is not authorized to use this charger through its paired node.",
  device_offline: "The assigned node is offline. The charger could not be contacted.",
  device_node_not_ready:
    "The assigned node is temporarily not ready. Its tool catalog may still be loading or its connection may be renewing. The charger was not contacted.",
  device_command_unavailable:
    "The assigned node is online but its charger status command is unavailable. The charger was not contacted. Check the network feature, saved Wi-Fi and location permission in Element.",
  device_dispatch_failed: "The gateway could not hand off or complete the charger read.",
  device_dispatch_unconfirmed:
    "The gateway handed off the read and could not confirm an Android result.",
  device_read_timeout: "The charger read expired before a status was returned.",
  device_android_permission_required:
    "Android requires a permission or local Wi-Fi approval for this request. Check the Wallbox settings in Element.",
  device_android_access_denied: "Element rejected the request or revoked access to its result.",
  device_android_wifi_unavailable:
    "Element needs an active Wi-Fi connection outside a VPN to read the charger.",
  device_android_wifi_not_approved: "Approve the current Wi-Fi once in Element's Wallbox settings.",
  device_android_wifi_changed:
    "Element stopped the read after the Wi-Fi changed. Retry on an approved Wi-Fi network.",
  device_android_not_approved:
    "Approve this charger in Element's Wallbox settings before reading it.",
  device_android_target_required: "Element needs a specific charger assignment for this read.",
  device_android_invalid_request: "Element rejected the charger request format.",
  device_android_discovery_failed:
    "Element could not discover the assigned charger on the current Wi-Fi.",
  device_android_discovery_timeout: "Element ran out of time looking for the assigned charger.",
  device_android_discovery_network_mismatch:
    "Element could not confirm the discovered charger service belongs to the approved Wi-Fi network.",
  device_android_discovery_serial_missing:
    "Element found a charger service without a usable serial number.",
  device_android_discovery_serial_mismatch:
    "Element found a charger service with a different serial number.",
  device_android_discovery_unresolved:
    "Element could not resolve the network address of the discovered charger service.",
  device_android_http_timeout: "Element timed out waiting for the charger to respond.",
  device_android_http_unreachable: "Element could not reach the charger's local status service.",
  device_android_http_rejected: "The charger rejected the local status request from Element.",
  device_android_invalid_response: "Element received an unreadable charger status.",
  device_android_identity_mismatch:
    "The charger identity could not be verified for this assignment.",
  device_android_read_failed: "The Android device reported that it could not read the charger.",
  device_reply_invalid: "The paired device did not return a valid charging status.",
  device_metrics_unavailable: "The paired node did not report measurements for this section.",
  device_history_assignment_unsupported:
    "This charger assignment uses the legacy status route and does not support history.",
  device_history_command_unavailable:
    "The assigned node does not currently offer go-e charging history.",
  device_history_report_unavailable: "The configured charging-session report could not be read.",
  device_history_reply_invalid: "The paired node returned an invalid charging-session reply.",
  device_history_unavailable: "Element could not obtain a verified go-e charging-session export.",
  device_stop_unavailable: "The paired node does not offer the confirmed charger stop action.",
  device_stop_declined: "The stop was not confirmed on the paired device.",
  device_stop_unconfirmed:
    "The charger stop could not be verified. Check the live charging status before issuing another stop request.",
} as const;

type FailureCode = keyof typeof failureMessages;
function failure(code: FailureCode) {
  const nodeReachability = code === "device_offline"
    ? "offline"
    : code === "device_node_not_ready" ||
      code === "device_command_unavailable" ||
      code === "device_history_command_unavailable" ||
      code === "device_stop_unavailable" ||
      code.startsWith("device_android_")
      ? "online"
      : undefined;
  const deviceReachability =
    code === "device_android_http_timeout" || code === "device_android_http_unreachable"
      ? "unreachable"
      : "unknown";
  return jsonResult({
    ok: false,
    error: { code, message: failureMessages[code] },
    ...(nodeReachability && { nodeReachability, deviceReachability }),
  });
}

const androidFailures = new Map<string, FailureCode>([
  ["GO_E_WLAN_APPROVAL_REQUIRED", "device_android_permission_required"],
  ["GO_E_WIFI_UNAVAILABLE", "device_android_wifi_unavailable"],
  ["GO_E_WIFI_NOT_APPROVED", "device_android_wifi_not_approved"],
  ["GO_E_WIFI_CHANGED", "device_android_wifi_changed"],
  ["GO_E_DEVICE_NOT_APPROVED", "device_android_not_approved"],
  ["GO_E_TARGET_REQUIRED", "device_android_target_required"],
  ["PERMISSION_REQUIRED", "device_android_permission_required"],
  ["GO_E_DISCOVERY_FAILED", "device_android_discovery_failed"],
  ["GO_E_DISCOVERY_TIMEOUT", "device_android_discovery_timeout"],
  ["GO_E_DISCOVERY_NETWORK_MISMATCH", "device_android_discovery_network_mismatch"],
  ["GO_E_DISCOVERY_SERIAL_MISSING", "device_android_discovery_serial_missing"],
  ["GO_E_DISCOVERY_SERIAL_MISMATCH", "device_android_discovery_serial_mismatch"],
  ["GO_E_DISCOVERY_UNRESOLVED", "device_android_discovery_unresolved"],
  ["GO_E_SERVICE_MISMATCH", "device_android_identity_mismatch"],
  ["GO_E_HTTP_TIMEOUT", "device_android_http_timeout"],
  ["GO_E_HTTP_UNREACHABLE", "device_android_http_unreachable"],
  ["GO_E_HTTP_REJECTED", "device_android_http_rejected"],
  ["GO_E_INVALID_RESPONSE", "device_android_invalid_response"],
  ["GO_E_IDENTITY_MISMATCH", "device_android_identity_mismatch"],
  ["GO_E_HISTORY_UNAVAILABLE", "device_history_unavailable"],
  ["NOT_AUTHORIZED", "device_android_access_denied"],
  ["NOT_AVAILABLE", "device_android_read_failed"],
  ["EXECUTION_FAILED", "device_android_read_failed"],
  ["INVALID_PARAMS", "device_android_invalid_request"],
  ["UNKNOWN_COMMAND", "device_android_read_failed"],
]);

function gatewayFailure(error: unknown): FailureCode {
  const outer = record(error);
  const details = record(outer?.details);
  const nodeCode = record(details?.nodeError)?.code;
  const detailCode = details?.code;
  const message = outer?.message;
  // Older gateways used the established message without structured provenance.
  if (
    (outer?.gatewayCode === "FORBIDDEN" &&
      ((detailCode === "NOT_AUTHORIZED" && details?.nodeCommandDispatched === false) ||
        message ===
          "Matrix node invoke requires a current admitted agent run for this room and node" ||
        message === "Matrix node invoke authority closed")) ||
    message === "trusted agent runtime identity required for this gateway call" ||
    message === "trusted operational run instance required for this gateway call"
  ) {
    return "device_private_turn_required";
  }
  if (outer?.code === "CLIENT_TIMEOUT" || nodeCode === "TIMEOUT" || detailCode === "TIMEOUT") {
    return "device_read_timeout";
  }
  if (nodeCode === "NOT_CONNECTED" || detailCode === "NOT_CONNECTED") {
    return "device_offline";
  }
  if (outer?.gatewayCode === "UNAVAILABLE" && nodeCode === "NODE_NOT_READY") {
    return "device_node_not_ready";
  }
  if (outer?.gatewayCode === "UNAVAILABLE" && details?.nodeCommandDispatched === true) {
    // Handing a request to transport does not prove receipt by the phone.
    const androidFailure = typeof nodeCode === "string" ? androidFailures.get(nodeCode) : undefined;
    return androidFailure ?? "device_dispatch_unconfirmed";
  }
  return "device_dispatch_failed";
}

function stopFailure(error: unknown): FailureCode {
  const outer = record(error);
  const details = record(outer?.details);
  const code = record(details?.nodeError)?.code;
  if (code === "GO_E_STOP_DECLINED" || code === "GO_E_CONFIRMATION_EXPIRED")
    return "device_stop_declined";
  const failureCode = gatewayFailure(error);
  return failureCode === "device_private_turn_required" ||
    failureCode === "device_offline" ||
    failureCode === "device_node_not_ready"
    ? failureCode
    : "device_stop_unconfirmed";
}

export default definePluginEntry({
  id: provider,
  name: "go-e Chargers",
  description:
    "Read assigned go-e charger data and request a locally confirmed stop through its paired node.",
  configSchema: buildJsonPluginConfigSchema(configSchema),
  register(api) {
    function registerChargerTool(name: "goe_status" | "goe_history" | "goe_stop") {
      const stop = name === "goe_stop";
      const historyOnly = name === "goe_history";
      const timeoutMs = stop ? 35_000 : 10_000;
      api.registerTool(
        {
          contextVersion: 2,
          create(context: OpenClawPluginToolContext<2>) {
            const { agentId, sessionKey, runId, isPrivateRequesterProfile } = context;
            if (!agentId || !sessionKey || !runId || !isPrivateRequesterProfile) return;

            const readBindings = (): Map<string, ChargerBinding | undefined> => {
              try {
                const config = api.runtime.config.current();
                const entry = config.plugins?.entries?.[provider];
                if (!entry || entry.enabled === false) return new Map();
                const configured = record(entry.config)?.devices;
                if (!Array.isArray(configured)) return new Map();
                const entries = configured.map(record).filter((row) => row !== undefined);
                const assigned = new Map<string, ChargerBinding | undefined>();
                for (const device of authorizedDevices(
                  registryFromOpenClawConfig(config),
                  agentId,
                )) {
                  if (
                    device.kind !== "ev_charger" ||
                    device.provider !== provider ||
                    !device.grants.get(agentId)?.has(stop ? "control" : "read")
                  ) {
                    continue;
                  }
                  const row = entries.find((item) => item.id === device.id);
                  const profileId = row?.profileId;
                  if (
                    boundReadCommand(row?.commands) !== undefined &&
                    typeof profileId === "string" &&
                    id.test(profileId) &&
                    matchesDeviceBinding(context, { profileId })
                  ) {
                    const binding = bindingFor(entries, device.id);
                    if (name === "goe_status" || binding?.command === addressedCommand)
                      assigned.set(device.id, binding);
                  }
                }
                return assigned;
              } catch {
                return new Map();
              }
            };
            if (!readBindings().size) return;

            return {
              name,
              label: stop
                ? "Stop go-e charging"
                : historyOnly
                  ? "go-e charging history"
                  : "go-e charging status",
              description: stop
                ? "Stop an active charging session only when the user explicitly asks. The paired device asks for local confirmation. Go-e uses forced off and the owner can restore automatic charging in the go-e app."
                : historyOnly
                  ? "Read completed charging sessions for an assigned go-e charger. Defaults to the last three sessions. Set a limit or filter by session start time. Pass nextOffset as offset with the same time bounds for the next page. Choose the charger from device_inventory if needed."
                  : "Read an assigned go-e charger. Use section=charging for live charging, grid for electrical measurements, or device for charger information. Charging is the default. Use goe_history for completed sessions. Choose a charger from device_inventory if multiple are assigned.",
              parameters: {
                type: "object",
                additionalProperties: false,
                properties: {
                  device: { type: "string", pattern: idPattern },
                  ...(name === "goe_status" && {
                    section: { type: "string", enum: statusSections },
                  }),
                  ...(!stop && {
                    limit: {
                      type: "integer",
                      minimum: 1,
                      maximum: maxHistoryPageSize,
                      description: "History page size. Defaults to 3.",
                    },
                    offset: {
                      type: "integer",
                      minimum: 0,
                      description: "History continuation from nextOffset. Keep the same bounds.",
                    },
                    from: {
                      type: "string",
                      format: "date-time",
                      description:
                        "Inclusive lower bound for session start, with explicit timezone.",
                    },
                    to: {
                      type: "string",
                      format: "date-time",
                      description:
                        "Exclusive upper bound for session start, with explicit timezone.",
                    },
                  }),
                },
              } as never,
              async execute(toolCallId: string, args: unknown, signal?: AbortSignal) {
                const input = record(args);
                const requested = input?.device;
                const section = historyOnly
                  ? "history"
                  : statusSections.find((item) => item === (input?.section ?? "charging"));
                if (
                  !input ||
                  Object.keys(input).some(
                    (key) =>
                      key !== "device" &&
                      !(name === "goe_status" && key === "section") &&
                      !(section === "history" && historyFields.has(key)),
                  ) ||
                  !section ||
                  input.section === null ||
                  (requested !== undefined &&
                    (typeof requested !== "string" || !id.test(requested))) ||
                  !toolCallId
                ) {
                  return failure("invalid_request");
                }
                const historyQuery = parseHistoryQuery(input);
                if (!historyQuery) {
                  return failure(historyOnly ? "invalid_history_query" : "invalid_request");
                }

                const hasCurrentTurn = () => {
                  signal?.throwIfAborted();
                  try {
                    context.assertInvocationCurrent();
                    return hasGatewayToolRoutingContext();
                  } catch {
                    return false;
                  }
                };
                if (!hasCurrentTurn()) return failure("device_private_turn_required");
                const assignments = readBindings();
                if (requested === undefined && assignments.size > 1) {
                  return failure("device_selection_required");
                }
                const device = requested ?? assignments.keys().next().value;
                if (!device || !assignments.has(device)) return failure("device_not_assigned");
                const selected = assignments.get(device);
                if (!selected) return failure("device_assignment_invalid");
                const command = stop
                  ? stopCommand
                  : section === "history"
                    ? historyCommand
                    : selected.command;

                const assignmentIsCurrent = () => {
                  const current = readBindings().get(device);
                  return (
                    current?.nodeId === selected.nodeId &&
                    current.profileId === selected.profileId &&
                    current.command === selected.command &&
                    current.deviceKey === selected.deviceKey &&
                    (section !== "history" || current.historyReport === selected.historyReport)
                  );
                };
                const assertCurrent = () => {
                  if (!hasCurrentTurn() || !assignmentIsCurrent()) {
                    throw new Error("The charger assignment changed during the request");
                  }
                };

                let stopDispatched = false;
                try {
                  if (section === "history" && !selected.deviceKey)
                    return failure("device_history_assignment_unsupported");
                  if (section === "history" && selected.historyReport && selected.deviceKey) {
                    const history = await readHistoryReport(
                      selected.historyReport,
                      selected.deviceKey,
                      historyQuery,
                      signal,
                    ).catch(() => undefined);
                    assertCurrent();
                    return history
                      ? jsonResult({ ok: true, device, section, ...history })
                      : failure("device_history_report_unavailable");
                  }
                  const { nodes } = await api.runtime.nodes.list({ connected: true });
                  assertCurrent();
                  const node = nodes.find(
                    (candidate) => candidate.nodeId === selected.nodeId && candidate.connected,
                  );
                  if (!node) return failure("device_offline");
                  if (!node.invocableCommands?.includes(command)) {
                    return failure(
                      stop
                        ? "device_stop_unavailable"
                        : section === "history"
                          ? "device_history_command_unavailable"
                          : "device_command_unavailable",
                    );
                  }

                  stopDispatched = stop;
                  const result = await callGatewayTool<unknown>(
                    "node.invoke",
                    { timeoutMs: timeoutMs + 2_000 },
                    {
                      nodeId: selected.nodeId,
                      command,
                      params:
                        selected.command === addressedCommand
                          ? {
                              plugin: "go-e",
                              deviceKey: selected.deviceKey,
                              ...(section === "history" && historyQuery),
                            }
                          : {},
                      timeoutMs,
                      sessionKey,
                      idempotencyKey: createHash("sha256")
                        .update(
                          JSON.stringify([
                            runId,
                            toolCallId,
                            device,
                            selected.nodeId,
                            command,
                            selected.deviceKey,
                            ...(section === "history" ? [historyQuery] : []),
                          ]),
                        )
                        .digest("hex"),
                    },
                    {
                      requireAgentRuntimeIdentity: true,
                      dispatchAuthority: { version: 2, kind: "source-bound", assertCurrent },
                      ...(signal ? { signal } : {}),
                    },
                  );
                  assertCurrent();
                  const payload = record(record(result)?.payload);
                  if (
                    selected.command === addressedCommand &&
                    payload?.deviceKey !== selected.deviceKey
                  ) {
                    return failure(
                      stop ? "device_stop_unconfirmed" : "device_android_identity_mismatch",
                    );
                  }
                  if (stop) {
                    const state = payload?.stopState;
                    return state === "stopped" || state === "alreadyStopped"
                      ? jsonResult({ ok: true, device, stopState: state })
                      : failure("device_stop_unconfirmed");
                  }
                  if (!payload) return failure("device_reply_invalid");
                  if (section === "history") {
                    const { from, to, limit } = historyQuery;
                    const sessions = structuredSessions(payload.sessions, limit, { from, to });
                    return sessions
                      ? jsonResult({
                          ok: true,
                          device,
                          section,
                          source: "go-e",
                          ...historyPage(sessions, historyQuery, payload.hasMore === true),
                        })
                      : failure("device_history_reply_invalid");
                  }
                  const status = projectStatus(payload, section);
                  if (!status)
                    return failure(
                      section === "grid" ? "device_metrics_unavailable" : "device_reply_invalid",
                    );
                  return jsonResult({
                    ok: true,
                    device,
                    nodeReachability: "online",
                    deviceReachability: "online",
                    ...(input.section ? { section } : {}),
                    ...status,
                  });
                } catch (error) {
                  if (stopDispatched && (!hasCurrentTurn() || !assignmentIsCurrent()))
                    return failure("device_stop_unconfirmed");
                  if (!hasCurrentTurn()) return failure("device_private_turn_required");
                  if (!assignmentIsCurrent()) return failure("device_not_assigned");
                  return failure(stop ? stopFailure(error) : gatewayFailure(error));
                }
              },
            };
          },
        },
        { name, optional: true, workspaceAccess: false },
      );
    }
    registerChargerTool("goe_status");
    registerChargerTool("goe_stop");
    registerChargerTool("goe_history");
  },
});
