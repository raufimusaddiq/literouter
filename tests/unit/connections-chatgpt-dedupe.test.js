import { describe, expect, it } from "bun:test";
import { findExistingOAuth } from "../../src/lib/db/repos/connectionsRepo.js";

function chatgpt(psd) {
  return {
    provider: "chatgpt",
    authType: "oauth",
    email: "same@example.com",
    providerSpecificData: psd,
  };
}

describe("ChatGPT registration identity", () => {
  it("keeps same-email accounts from different ChatGPT registrations separate", () => {
    const existing = chatgpt({ chatgptClientId: "oaiapp_one", chatgptSubject: "subject-one" });
    expect(findExistingOAuth([existing], chatgpt({ chatgptClientId: "oaiapp_two", chatgptSubject: "subject-one" }))).toBeUndefined();
    expect(findExistingOAuth([existing], chatgpt({ chatgptClientId: "oaiapp_one", chatgptSubject: "subject-two" }))).toBeUndefined();
  });

  it("matches an existing ChatGPT registration only by issued client ID and subject", () => {
    const existing = chatgpt({ chatgptClientId: "oaiapp_one", chatgptSubject: "subject-one" });
    const found = findExistingOAuth([existing], chatgpt({ chatgptClientId: "oaiapp_one", chatgptSubject: "subject-one" }));
    expect(found).toBe(existing);
  });

  it("does not fall back to email when a registration identity is missing", () => {
    const existing = chatgpt({ chatgptClientId: "oaiapp_one", chatgptSubject: "subject-one" });
    expect(findExistingOAuth([existing], chatgpt({}))).toBeUndefined();
    expect(findExistingOAuth([chatgpt({})], chatgpt({}))).toBeUndefined();
  });

  it("leaves the legacy Codex workspace matching unchanged", () => {
    const codex = (accountId) => ({
      provider: "codex",
      authType: "oauth",
      email: "same@example.com",
      providerSpecificData: { chatgptAccountId: accountId },
    });
    const existing = codex("ws-one");
    expect(findExistingOAuth([existing], codex("ws-one"))).toBe(existing);
    expect(findExistingOAuth([existing], codex("ws-two"))).toBeUndefined();
  });
});
