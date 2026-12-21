// Hosts that may receive an authorization code. A client that registers any other redirect URI cannot
// complete a login, so a phishing link to /authorize can never send a code to an attacker's server.
const DEFAULT_ALLOWED = [
  "https://claude.ai",
  "https://claude.com",
  "https://chatgpt.com",
  "https://chat.openai.com",
  "https://poke.com",
  "https://cursor.com",
  "https://www.cursor.com",
];
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isRedirectAllowed(redirectUri: string, publicUrl: string, extra = ""): boolean {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return false;
  }
  if (url.username || url.password) return false; // userinfo tricks like http://localhost:x@evil.com
  if (url.protocol === "http:") return LOOPBACK.has(url.hostname); // local clients such as Claude Code
  if (url.protocol !== "https:") return false;
  const allowed = [...DEFAULT_ALLOWED, publicUrl, ...extra.split(",")]
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => new URL(entry).hostname);
  return allowed.includes(url.hostname);
}
