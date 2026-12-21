import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

declare global {
  interface Env {
    /** Injected by OAuthProvider into every handler's env. */
    OAUTH_PROVIDER: OAuthHelpers;
  }
}

declare module "*.html" {
  const content: string;
  export default content;
}
