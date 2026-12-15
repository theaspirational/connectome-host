// Adapt the standalone readable renderer (see
// test/fixtures/native-review-capture/project.ts) to projected rows only.
// No I/O, raw section, export action, script or external assets.
import type { PilotRoundPreview } from '../../../src/pilot-messages-preview.ts';

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => entities[c]!);
const visible = (s: string) => escapeHtml(s.replace(/[\p{Cf}\p{Cs}\p{Cc}]/gu, c =>
  c === '\n' || c === '\t' ? c : '⟨U+' + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0') + '⟩'));

export function renderPilotPreview(rounds: readonly PilotRoundPreview[]): string {
  const rows = (items: NonNullable<PilotRoundPreview['request']>) => items.map(({ path, value, excerpt }) => {
    const id = escapeHtml(path);
    return `<div id="${id}"><a href="#${id}"><code>${id}</code></a>${excerpt ? ' · Exact fixture excerpt; surrounding text omitted' : ''}<pre>${visible(value)}</pre></div>`;
  }).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>Offline guarded Pilot — synthetic preview</title>
<style>
body{font:16px system-ui,sans-serif;max-width:68rem;margin:2rem auto;padding:0 1rem;color:#20242a}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f3f5f7;padding:.55rem 1rem;border:1px solid #d9e0e8;margin:.25rem 0 .7rem}
code{user-select:all;overflow-wrap:anywhere}
a{color:#175a96} h2{border-bottom:1px solid #d9e0e8;padding-bottom:.4rem}
</style>
</head>
<body>
<h1>Ordinary turns → native private Memory Review</h1>
<p><strong>SYNTHETIC PREVIEW ONLY — NOT APPROVED FOR PROMOTION</strong></p>
<p>One disposable offline session with fake responses. Request rows follow the guarded SDK JSON field and array order, not provider-side prompt order.
Response rows are projected from the adapter after its whole-stream check, not raw SSE. Neither section is an approval or commit receipt.</p>
<p>Only pre-allowlisted fixture text and recognized request settings can appear. Headers, credentials, IDs, usage,
reasoning and signatures are not copied. Paths use original indices; numbered unknown fields omit their original names.</p>
<nav>${rounds.map(({ lane }) => `<a href="#${lane}">${lane}</a>`).join(' · ')}</nav>
${rounds.map(({ lane, request, toolSchemaAbsent, response }) => `<section id="${lane}">
<h2>${lane === 'Review' ? 'Review · private native pass' : lane + ' · ordinary turn'}</h2>
<h3>Request · POST /v1/messages</h3>
${request ? (toolSchemaAbsent
  ? '<p>Tool schema absent: neither tools nor tool_choice was sent.</p>'
  : '<p>Tool schema fields omitted from preview.</p>') + rows(request) : '<p>No admitted request observed.</p>'}
<h3>Response · whole-stream adapter projection</h3>
${response ? rows(response) : '<p>No verified response observed in preview.</p>'}
</section>`).join('\n')}
</body>
</html>\n`;
}
