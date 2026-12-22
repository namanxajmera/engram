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

/** Colors and controls for every page, the web UI included. Dark mode follows the device setting. */
export const TOKENS = `
:root{--bg:#f6f6f4;--panel:#fff;--text:#1c1c1a;--muted:#6b6a64;--line:#e9e8e4;--hover:#f0f0ec;--select:#e6e5e0;--link:#1d5fbf;
  --danger:#b42318;--radius:6px;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#151514;--panel:#1b1b1a;--text:#ebebe8;--muted:#9b9a92;--line:#2b2b29;--hover:#242422;
  --select:#30302d;--link:#8db4f5;--danger:#f08a80}}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--panel);color:var(--text);font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-text-size-adjust:100%}
button,input{font:inherit;color:inherit;border:1px solid var(--line);border-radius:var(--radius);background:var(--panel);padding:5px 12px}
button{cursor:pointer;font-weight:500}
button:hover{background:var(--hover)}
button.primary,button.primary:hover{background:var(--text);border-color:var(--text);color:var(--panel)}
button.danger{color:var(--danger)}
:focus-visible{outline:2px solid var(--link);outline-offset:1px}
small{color:var(--muted);font-size:12px}`;

const CARD = `
body{display:grid;place-items:center;min-height:100dvh;padding:24px;background:var(--bg);font-size:14px}
main{width:100%;max-width:352px;overflow-wrap:anywhere}
h1{margin:0 0 12px;font-size:19px;line-height:1.3;font-weight:600;letter-spacing:-.01em}
p{margin:0 0 12px;color:var(--muted)}
p b{color:var(--text);font-weight:500}
label{display:block;margin:20px 0 6px;font-weight:500}
input,button{width:100%;height:38px}
input{font-size:16px}
button{margin-top:12px}
#status{margin:12px 0 0}
#status:empty{display:none}
.err{color:var(--danger)}
.ok{color:var(--text)}`;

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
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Engram · ${esc(title)}</title>
<style>${TOKENS}${CARD}</style></head><body><main>
<h1>${esc(title)}</h1>
${body}
</main></body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS } });
}

export function message(title: string, text: string, status = 400): Response {
  return page(title, `<p>${esc(text)}</p>`, status);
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
    `<p><b>${esc(clientName)}</b> wants full read and write access to your memories.</p>
<p>After you approve, you return to <b>${esc(redirectHost)}</b>.</p>
<p>Deny this if you did not start this connection yourself. To deny it, close this page.</p>
<button class="primary" id="approve">Approve with passkey</button>
<p id="status" role="alert"></p>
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
    `<p>Type the one-time setup code. Then create a passkey with Touch ID, Face ID or your password manager.</p>
<label for="code">Setup code</label>
<input id="code" type="password" autocomplete="off" autofocus>
<button class="primary" id="create">Create passkey</button>
<p id="status" role="alert"></p>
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
