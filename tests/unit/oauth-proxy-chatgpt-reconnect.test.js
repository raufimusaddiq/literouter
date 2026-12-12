import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "#test/vi";

const models = vi.hoisted(() => ({
  createProviderConnection: vi.fn(async (data) => ({ id: "created", ...data })),
  updateProviderConnection: vi.fn(async (id, data) => ({ id, ...data })),
  getProviderConnectionById: vi.fn(),
}));

vi.mock("@/models", () => models);

const { persistProxyConnection } = await import("../../src/lib/oauth/utils/server.js");

beforeEach(() => {
  models.createProviderConnection.mockClear();
  models.updateProviderConnection.mockClear();
  models.getProviderConnectionById.mockReset();
});

describe("proxy connection persistence", () => {
  it("updates the selected ChatGPT connection instead of creating a duplicate", async () => {
    models.getProviderConnectionById.mockResolvedValue({ id: "conn-1", provider: "chatgpt" });
    const connection = await persistProxyConnection({
      provider: "chatgpt",
      reconnectConnectionId: "conn-1",
      tokenData: {
        accessToken: "new-access",
        refreshToken: "new-refresh",
        expiresIn: 3600,
        providerSpecificData: { chatgptClientId: "oaiapp_one", chatgptSubject: "subject-one" },
      },
    });

    expect(connection.id).toBe("conn-1");
    expect(models.createProviderConnection).not.toHaveBeenCalled();
    expect(models.updateProviderConnection).toHaveBeenCalledTimes(1);
    expect(models.updateProviderConnection).toHaveBeenCalledWith("conn-1", expect.objectContaining({
      accessToken: "new-access",
      testStatus: "active",
    }));
  });

  it("prefers the reconnect target bound to the authorization attempt", async () => {
    models.getProviderConnectionById.mockResolvedValue({ id: "conn-attempt", provider: "chatgpt" });
    await persistProxyConnection({
      provider: "chatgpt",
      reconnectConnectionId: "conn-session",
      tokenData: { accessToken: "a", reconnectConnectionId: "conn-attempt" },
    });
    expect(models.getProviderConnectionById).toHaveBeenCalledWith("conn-attempt");
    expect(models.updateProviderConnection).toHaveBeenCalledWith("conn-attempt", expect.any(Object));
  });

  it("refuses to write into a connection for another provider", async () => {
    models.getProviderConnectionById.mockResolvedValue({ id: "conn-1", provider: "codex" });
    await expect(persistProxyConnection({
      provider: "chatgpt",
      reconnectConnectionId: "conn-1",
      tokenData: { accessToken: "a" },
    })).rejects.toThrow(/not found for this provider/);
    expect(models.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("creates a new connection when no reconnect target is bound", async () => {
    await persistProxyConnection({
      provider: "chatgpt",
      tokenData: { accessToken: "a", providerSpecificData: { chatgptClientId: "oaiapp_new" } },
    });
    expect(models.createProviderConnection).toHaveBeenCalledTimes(1);
    expect(models.updateProviderConnection).not.toHaveBeenCalled();
  });
});
