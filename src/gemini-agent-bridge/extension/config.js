// Tracked default extension config. Runtime port/token overrides live in gitignored config.local.json.
export const DEFAULT_BRIDGE_CONFIG = {
  "enabled": true,
  "wsUrl": "ws://127.0.0.1:8765/ws",
  "token": "gemini-bridge",
  "preferMode": "agent"
};
