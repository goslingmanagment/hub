import { describe, expect, it } from "vitest";

import type { HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { isChatspaceServer } from "../apps/runtime/src/services/chatspace-server.ts";

describe("the OnlyFans feed's server login", () => {
  const principal: HumanAuthPrincipal = {
    authMethod: "device_token", assignedPageIds: [],
    user: { id: 21, username: "ChatSpace-Server", role: "chatter", assignedPages: [], mustChangePassword: false },
  };

  it("uses the configured login instead of the default, ignoring case", () => {
    expect(isChatspaceServer({}, principal)).toBe(true);
    const app = { config: { chatspaceServerUsername: "Steady" } };
    expect(isChatspaceServer(app, principal)).toBe(false);
    expect(isChatspaceServer(app, { ...principal, user: { ...principal.user, username: "steady" } })).toBe(true);
  });

  it("rejects a matching test login and a principal without a username", () => {
    expect(isChatspaceServer({}, { ...principal, sandbox: { test: true, testPageIds: [], livePageIds: null } })).toBe(false);
    expect(isChatspaceServer({}, { user: { id: 21 } } as HumanAuthPrincipal)).toBe(false);
  });
});
