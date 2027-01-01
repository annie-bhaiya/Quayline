// V-050 the cloud model, set up from the chat window: GET / POST / DELETE /api/cloud (chat-window token). The key goes in, never out.
import { call } from "./http.ts";

export interface CloudView { provider: "claude" | "openai"; model: string; host: string; privacyFilter?: string; source: "env" | "ui" }
export interface CloudSetupForm { provider: "claude" | "openai"; apiKey: string; model?: string; baseUrl?: string }

export function cloudApi(token: () => string | null) {
  return {
    get: () => call<{ cloud: CloudView | null; canSetUp: boolean }>(token, "GET", "/api/cloud"),
    save: (setup: CloudSetupForm, test = true) => call<{ ok: boolean; reason?: string; cloud?: CloudView | null }>(token, "POST", "/api/cloud", { setup, test }),
    remove: () => call<{ ok: boolean; reason?: string }>(token, "DELETE", "/api/cloud"),
  };
}
