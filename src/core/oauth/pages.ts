import type { ClientKind } from './clients';

/**
 * The two pages a person may see: the consent page and the error page. Plain
 * HTML, no scripts, no outside requests, and never shown inside a frame.
 */

export interface ConsentPage {
  serverName: string;
  upstreamName: string;
  clientName: string;
  clientKind: ClientKind;
  /** Host of the client's metadata document, for metadata-document clients. */
  clientHost?: string;
  /** Where the browser goes back to once it's done. */
  redirectHost: string;
  redirectIsLoopback: boolean;
  /** What each approved scope allows, in words. */
  scopeDescriptions: readonly string[];
  formAction: string;
  /** Sealed copy of the request, sent back with the answer. */
  sealedRequest: string;
}

export function consentPage(page: ConsentPage): string {
  const client = escapeHtml(page.clientName);
  const origin =
    page.clientKind === 'metadata_document'
      ? `The app’s details come from <strong>${escapeHtml(page.clientHost ?? '')}</strong>.`
      : page.clientKind === 'dynamic'
        ? 'The app chose this name itself. It hasn’t been verified.'
        : 'Your administrator added this app.';
  const warning = page.redirectIsLoopback
    ? '<p class="warn">This app runs on your own computer. Only continue if you started this connection yourself.</p>'
    : '';
  const scopes = page.scopeDescriptions.map((text) => `<li>${escapeHtml(text)}</li>`).join('');
  return layout(
    `Connect ${page.clientName} to ${page.serverName}`,
    `<h1>Allow ${client} to use ${escapeHtml(page.serverName)}?</h1>
<p class="muted">${origin}</p>
<p>It will be able to:</p>
<ul>${scopes}</ul>
<p>Next, you’ll sign in with your ${escapeHtml(page.upstreamName)} account. ${client} can only reach what that account can.</p>
<p>When you’re done, you’ll go back to <strong>${escapeHtml(page.redirectHost)}</strong>.</p>
${warning}
<form method="post" action="${escapeHtml(page.formAction)}">
<input type="hidden" name="request" value="${escapeHtml(page.sealedRequest)}">
<button type="submit" name="action" value="allow">Allow</button>
<button type="submit" name="action" value="deny" class="secondary">Cancel</button>
</form>`,
  );
}

export function errorPage(message: string): string {
  return layout(
    'Can’t connect',
    `<h1>Can’t connect</h1>
<p>${escapeHtml(message)}</p>
<p class="muted">Close this window and start again from the app you were connecting.</p>`,
  );
}

/** Headers for every page: no caching, no framing, nothing loaded from elsewhere. */
export function pageHeaders(extra: Record<string, string> = {}): Headers {
  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    // No form-action: the consent form redirects on to the sign-in page, which
    // may hop through other hosts, and browsers check form-action on each hop.
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    // same-origin, not no-referrer: with no-referrer, browsers send `Origin: null` on the consent post.
    'referrer-policy': 'same-origin',
  });
  for (const [name, value] of Object.entries(extra)) headers.append(name, value);
  return headers;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:2rem 1rem;color:#1f2328;background:#f6f8fa}
main{max-width:30rem;margin:0 auto;background:#fff;border:1px solid #d0d7de;border-radius:12px;padding:1.5rem 1.75rem}
h1{font-size:1.25rem;margin:0 0 .75rem}
ul{padding-left:1.25rem}
.muted{color:#59636e;font-size:.9rem}
.warn{background:#fff8c5;border:1px solid #d4a72c;border-radius:8px;padding:.6rem .8rem}
form{display:flex;gap:.75rem;margin-top:1.25rem}
button{font:inherit;padding:.5rem 1.25rem;border-radius:8px;border:1px solid #1f6feb;background:#1f6feb;color:#fff;cursor:pointer}
button.secondary{background:#fff;color:#1f2328;border-color:#d0d7de}
@media (prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}main{background:#161b22;border-color:#30363d}.muted{color:#9198a1}.warn{background:#3b2e00;border-color:#9e6a03}button.secondary{background:#21262d;color:#e6edf3;border-color:#30363d}}
</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}
