/** Only IDs and recognized effort names enter the terminal, never raw API responses. */
export function modelRows(payload: unknown): string[] {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const result = new Set<string>();
  for (const entry of data) {
    const id = entry?.model ?? entry?.id;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(id) || entry.hidden) continue;
    const levels = Array.isArray(entry.supportedReasoningEfforts)
      ? entry.supportedReasoningEfforts.map((x: { reasoningEffort?: string } | null) => x?.reasoningEffort)
        .filter((level: unknown) => typeof level === 'string' && /^(none|minimal|low|medium|high|xhigh|max|default)$/.test(level))
      : [];
    result.add(id + (levels.length ? '  (' + levels.join(', ') + ')' : ''));
    if (result.size === 200) break;
  }
  return [...result];
}

export async function fetchModels(base: string, token: string, anthropic: boolean): Promise<unknown> {
  const url = new URL(base);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))
    throw new Error('Model catalog requires HTTPS or loopback.');
  url.pathname = url.pathname.replace(/\/+$/, '') + (anthropic ? '/v1/models' : '/models');
  url.search = anthropic ? '?limit=100' : '';
  const response = await fetch(url, {
    redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: {
      authorization: 'Bearer ' + token,
      ...(anthropic ? { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20' } : {}),
    },
  });
  if (!response.ok) throw new Error('Model catalog unavailable.');
  return response.json();
}
