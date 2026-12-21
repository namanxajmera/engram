// Server-rendered pages for the passkey login. Every dynamic value goes through esc().

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Engram · ${esc(title)}</title>
<style>
body{font-family:system-ui,sans-serif;background:#0f0f10;color:#e8e8e8;display:flex;justify-content:center;padding-top:12vh;margin:0}
main{width:min(420px,90vw)}
h1{font-size:1.3rem}
.box{background:#1a1a1c;border:1px solid #2c2c30;border-radius:10px;padding:1rem;margin:1rem 0}
.host{font-family:ui-monospace,monospace;color:#f5c26b;word-break:break-all}
input{width:100%;box-sizing:border-box;padding:.6rem;border-radius:6px;border:1px solid #3a3a40;background:#0f0f10;color:#e8e8e8;font-size:1rem}
button{margin-top:.8rem;width:100%;padding:.6rem;border:0;border-radius:6px;background:#e8e8e8;color:#0f0f10;font-size:1rem;cursor:pointer}
.err{color:#ff7b7b}
.ok{color:#7bd88f}
</style></head><body><main>
<h1>${esc(title)}</h1>
${body}
</main></body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS } });
}

export function message(title: string, text: string, status = 400): Response {
  return page(title, `<p class="err">${esc(text)}</p>`, status);
}

// Base64url helpers and WebAuthn JSON conversion, written out so the page needs no external script.
const WEBAUTHN_JS = `
const b64u = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''),
  dec: (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
};
async function postJson(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('Request failed (' + res.status + ')'));
  return data;
}
function show(text, ok) {
  const el = document.getElementById('status');
  el.className = ok ? 'ok' : 'err';
  el.textContent = text;
}`;

export function authorizePage(clientName: string, redirectHost: string): Response {
  return page(
    "Authorize access",
    `<div class="box"><b>${esc(clientName)}</b> wants full read and write access to your memories.
<p>After you approve, you return to:<br><span class="host">${esc(redirectHost)}</span></p>
<p>Deny this if you did not start this connection yourself.</p></div>
<p id="status"></p>
<button id="approve">Approve with passkey</button>
<script>${WEBAUTHN_JS}
document.getElementById('approve').onclick = async () => {
  try {
    const opts = await postJson('/authorize/options', {});
    const cred = await navigator.credentials.get({ publicKey: {
      ...opts,
      challenge: b64u.dec(opts.challenge),
      allowCredentials: (opts.allowCredentials || []).map((c) => ({ ...c, id: b64u.dec(c.id) })),
    } });
    const r = cred.response;
    const { redirectTo } = await postJson('/authorize', {
      query: location.search,
      credential: {
        id: cred.id, rawId: b64u.enc(cred.rawId), type: cred.type,
        authenticatorAttachment: cred.authenticatorAttachment || undefined,
        clientExtensionResults: cred.getClientExtensionResults(),
        response: {
          clientDataJSON: b64u.enc(r.clientDataJSON),
          authenticatorData: b64u.enc(r.authenticatorData),
          signature: b64u.enc(r.signature),
          userHandle: r.userHandle ? b64u.enc(r.userHandle) : undefined,
        },
      },
    });
    location.assign(redirectTo);
  } catch (e) { show(e.message); }
};
</script>`,
  );
}

export function setupPage(): Response {
  return page(
    "Set up your passkey",
    `<div class="box">Type the one-time setup code. Then create a passkey with Touch ID, Face ID or your password manager.</div>
<input id="code" type="password" placeholder="Setup code" autocomplete="off" autofocus>
<button id="create">Create passkey</button>
<p id="status"></p>
<script>${WEBAUTHN_JS}
document.getElementById('create').onclick = async () => {
  try {
    const code = document.getElementById('code').value;
    const opts = await postJson('/setup/options', { code });
    const cred = await navigator.credentials.create({ publicKey: {
      ...opts,
      challenge: b64u.dec(opts.challenge),
      user: { ...opts.user, id: b64u.dec(opts.user.id) },
      excludeCredentials: (opts.excludeCredentials || []).map((c) => ({ ...c, id: b64u.dec(c.id) })),
    } });
    const r = cred.response;
    await postJson('/setup/verify', {
      code,
      credential: {
        id: cred.id, rawId: b64u.enc(cred.rawId), type: cred.type,
        authenticatorAttachment: cred.authenticatorAttachment || undefined,
        clientExtensionResults: cred.getClientExtensionResults(),
        response: {
          clientDataJSON: b64u.enc(r.clientDataJSON),
          attestationObject: b64u.enc(r.attestationObject),
          transports: r.getTransports ? r.getTransports() : [],
        },
      },
    });
    show('Passkey saved. You can close this page.', true);
  } catch (e) { show(e.message); }
};
</script>`,
  );
}
