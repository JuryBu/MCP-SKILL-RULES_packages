export * from "./protocol.mjs";
export * from "./crypto.mjs";
export * from "./pure-data-bundle.mjs";
export * from "./ring-store.mjs";
export * from "./range-sync.mjs";
export * from "./node-connection.mjs";
export * from "./presence-tracker.mjs";
export * from "./lan-direct.mjs";
export * from "./relay-pool.mjs";
export * from "./app-gateway.mjs";
export * from "./catlink-rpc.mjs";
export * from "./catlink-bin-crypto.mjs";
export * from "./catlink-core-bridge.mjs";
export * from "./catlink-metadata-bridge.mjs";
export * from "./catlink-bridge.mjs";
export * from "./remote-tunnel.mjs";
export { CatLinkRemoteExec } from "./gateway/remote-exec.mjs";
export { CatLinkRemoteSsh } from "./gateway/remote-ssh.mjs";
export { CatLinkRemoteTerminal, spawnConPtySession } from "./gateway/remote-terminal.mjs";
export { CatLinkRemoteAdb } from "./gateway/remote-adb.mjs";
export {
  ADB_PAIR_CODE_RE,
  DEFAULT_ADB_CONNECT_TIMEOUT_MS,
  DEFAULT_ADB_PAIR_TIMEOUT_MS,
  buildSafeAdbEnv,
  redactPairCode,
  resolveAdbBinary,
  runAdbConnectProbe,
  runAdbDisconnectBestEffort,
  runAdbPairAndConnect,
} from "./gateway/adb-host-exec.mjs";
export {
  AERODESK_PIPE_PREFIX,
  AeroDeskHandoffCoordinator,
  CATLINK_REMOTE_GLOBAL_EVENT_NAME,
  CATLINK_REMOTE_LOCAL_EVENT_NAME,
  buildAeroDeskControlFrame,
  formatAeroDeskPipePath,
  resolveWindowsSessionId,
  sendAeroDeskControl,
  startWin32NamedEventHolder,
} from "./gateway/aerodesk-handoff.mjs";
export * from "./social/identity-crypto.mjs";
export { SocialStore } from "./social/social-store.mjs";
export { SocialService } from "./social/social-service.mjs";
export * from "./core-relay-transport.mjs";
export * from "./fallback-relay-transport.mjs";
export { runCli, getHelpText } from "./cli.mjs";
export {
  MAX_OWNER_ENTITY_AVATARS,
  MAX_AVATAR_BATCH_ITEMS,
  buildAvatarSyncProofPayload,
  validateAvatarDataUrl,
  validateAvatarEntityId,
} from "./gateway/profile-avatars.mjs";
