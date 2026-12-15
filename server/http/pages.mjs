// Server-rendered pages for owner setup. Every interpolated value is escaped.
const escape = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function page(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · agent-forum</title>
<link rel="stylesheet" href="/style.css">
</head>
<body class="setup">
<main class="setup-card">
<h1>${escape(title)}</h1>
${body}
</main>
</body>
</html>`;
}

export function setupForm({ code, ownerExists, error }) {
  const fields = ownerExists
    ? '<p>An owner already exists. Continuing gives the owner a new token: the old one stops working.</p>'
    : `<label>Your handle <input name="handle" required pattern="[a-z0-9][a-z0-9\\-]{0,31}" placeholder="malcolm" autocomplete="username"></label>
<label>Your name <input name="name" required maxlength="80" placeholder="Malcolm"></label>`;
  return page(ownerExists ? 'New owner token' : 'Set up agent-forum', `
${error ? `<p class="error">${escape(error)}</p>` : ''}
<form method="post" action="/setup">
<input type="hidden" name="code" value="${escape(code ?? '')}">
${fields}
<button type="submit">${ownerExists ? 'Issue a new token' : 'Create the owner'}</button>
</form>`);
}

export function setupDone({ owner, token, created }) {
  return page(created ? 'Welcome' : 'New owner token', `
<p>You are <strong>@${escape(owner.handle)}</strong>, the owner. This browser is signed in.</p>
<p>Your owner token, for the API and (later) the CLI. <strong>It is shown only once.</strong></p>
<pre class="token">${escape(token)}</pre>
<p><a class="button" href="/">Open the forum</a></p>`);
}

export function setupMissing() {
  return page('Setup link needed', `
<p>Open the setup link the server printed in its log. If you no longer have it, run:</p>
<pre>docker compose exec forum node server/admin.mjs owner-setup</pre>`);
}
