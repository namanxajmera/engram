import { describe, expect, it } from "vitest";

import { isRedirectAllowed } from "../src/auth/redirects";

const PUBLIC = "https://engram.namanajmera.com";

describe("isRedirectAllowed", () => {
  it.each([
    "https://claude.ai/api/mcp/auth_callback",
    "https://chatgpt.com/connector_platform_oauth_redirect",
    "http://localhost:33418/callback",
    "http://127.0.0.1:5000/cb",
    "https://engram.namanajmera.com/ui",
  ])("should allow %s", (uri) => {
    expect(isRedirectAllowed(uri, PUBLIC)).toBe(true);
  });

  it.each([
    "https://evil.example/callback",
    "http://claude.ai/callback", // http on a non-loopback host
    "http://localhost:1@evil.example/callback", // userinfo trick
    "https://claude.ai.evil.example/callback",
    "javascript:alert(1)",
    "cursor://anysphere.cursor-retrieval/oauth",
    "not a url",
  ])("should reject %s", (uri) => {
    expect(isRedirectAllowed(uri, PUBLIC)).toBe(false);
  });

  it("should allow an extra host from REDIRECT_ALLOWLIST", () => {
    expect(isRedirectAllowed("https://app.example.com/cb", PUBLIC, "https://app.example.com")).toBe(true);
  });
});
