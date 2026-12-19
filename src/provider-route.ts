/**
 * A second provider route: a Membrane an extension's module can send its own
 * work through, beside the agent's requests, on the agent's provider with
 * another model or on another provider the host holds a credential for
 * (ModuleFactoryContext.providerRoute). For instance a background round on a
 * smaller model, or a classifier on another provider.
 *
 * It is built with the adapter classes and the environment credentials the
 * agent's own route uses (index.ts). A route to the agent's own provider sends
 * through the agent's own adapter, so it is the same account and the same
 * endpoint by construction. A route that cannot be built is a refusal with a
 * fixed code: nothing here falls back to another provider, model or account,
 * and the agent's own Membrane is never changed.
 *
 * A caller names a provider and a model, never an endpoint. Each provider's
 * endpoint is the one its own environment variable gives beside its key
 * (ANTHROPIC_BASE_URL, OPENAI_BASE_URL, OPENROUTER_BASE_URL,
 * BEDROCK_BASE_URL) or the vendor's default, so no credential can be sent to
 * an address the caller chose.
 */
import {
  Membrane, NativeFormatter, OpenAIResponsesAPIAdapter, OpenAIResponsesFormatter, OpenRouterAdapter,
  type MembraneConfig, type ProviderAdapter,
} from '@animalabs/membrane';
import { AnthropicOAuthCredentials } from './anthropic-credentials.js';
import { LoggingAnthropicAdapter } from './logging-adapter.js';
import { LoggingBedrockAdapter } from './logging-bedrock-adapter.js';
import { LoggingProviderAdapter } from './logging-provider-wrapper.js';
import { recipeFormatter } from './recipe-formatter.js';
import type { Recipe, RecipeProvider } from './recipe.js';

/** What a caller asks for. A field left out means "as the agent's own". */
export interface ProviderRouteSpec {
  provider?: string;
  model?: string;
}

export type ProviderRouteRefusal =
  /** The name is not a provider this host knows. */
  | 'provider-unknown'
  /**
   * A known provider that this host does not open as a second route: openai-codex (its adapter owns a login
   * flow and a CLI process), openai-compatible (its endpoint is named by the recipe and its key by the
   * environment, so nothing binds the one to the other), mock.
   */
  | 'provider-not-supported'
  /** Another provider was named without a model: there is no default to guess. */
  | 'model-missing'
  /** The environment holds no credential of that provider. */
  | 'credentials-missing'
  /** The adapter's own constructor refused what the environment holds. */
  | 'adapter-not-built';

/** An open route (`membrane` sends through it; `ownAdapter`: through the agent's own adapter), or a refusal
 *  naming the provider that was asked for. */
export type ProviderRoute =
  | { ok: true; provider: RecipeProvider; model: string; membrane: Membrane; ownAdapter: boolean }
  | { ok: false; provider: string; code: ProviderRouteRefusal };

/** The credentials the host read from its environment at start (index.ts `config`). */
export interface ProviderRouteCredentials {
  apiKey?: string;
  authToken?: string;
  anthropicCredentialsFile?: string;
  anthropicAutoRefresh?: boolean;
  openaiApiKey?: string;
  openrouterApiKey?: string;
}

export interface ProviderRouteHost {
  recipe: Recipe;
  /** The agent's own route. */
  provider: RecipeProvider;
  model: string;
  adapter: ProviderAdapter;
  credentials: ProviderRouteCredentials;
  env: Record<string, string | undefined>;
  logPath: string;
  /** What every Membrane of this host carries beside its formatter (the extensions' request guards, retry,
   *  the assistant participant), read each time a route is opened. */
  membraneOptions: () => Omit<MembraneConfig, 'formatter'>;
  /** Tests: the adapter of another provider, in place of one built from the credentials. */
  adapterFor?: (provider: RecipeProvider, spec: ProviderRouteSpec) => ProviderAdapter;
}

const KNOWN: readonly RecipeProvider[] = ['anthropic', 'openai-responses', 'openai-codex', 'openrouter', 'bedrock', 'openai-compatible', 'mock'];

function otherAdapter(provider: RecipeProvider, host: ProviderRouteHost): ProviderAdapter | ProviderRouteRefusal {
  const { credentials, env, logPath } = host;
  switch (provider) {
    case 'anthropic': {
      const baseURL = env.ANTHROPIC_BASE_URL || undefined;
      // No keepalive on a second route: it keeps no cached prefix of its own alive.
      const cacheKeepalive = { enabled: false };
      if (credentials.anthropicCredentialsFile || credentials.authToken) {
        const oauth = new AnthropicOAuthCredentials({
          ...(credentials.anthropicCredentialsFile
            ? { credentialsFile: credentials.anthropicCredentialsFile }
            : { token: credentials.authToken }),
          autoRefresh: credentials.anthropicAutoRefresh === true,
          baseURL,
        });
        return new LoggingAnthropicAdapter(
          { authToken: oauth.tokenResolver(), defaultHeaders: { 'anthropic-beta': 'oauth-2025-04-20' }, baseURL, cacheKeepalive },
          logPath,
        );
      }
      if (!credentials.apiKey) return 'credentials-missing';
      return new LoggingAnthropicAdapter({ apiKey: credentials.apiKey, baseURL, cacheKeepalive }, logPath);
    }
    case 'openai-responses':
      if (!credentials.openaiApiKey) return 'credentials-missing';
      return new LoggingProviderAdapter(
        new OpenAIResponsesAPIAdapter({ apiKey: credentials.openaiApiKey, baseURL: env.OPENAI_BASE_URL || undefined }),
        logPath,
      );
    case 'openrouter':
      if (!credentials.openrouterApiKey) return 'credentials-missing';
      return new LoggingProviderAdapter(
        new OpenRouterAdapter({
          apiKey: credentials.openrouterApiKey,
          baseURL: env.OPENROUTER_BASE_URL || undefined,
          xTitle: host.recipe.agent.name ?? host.recipe.name,
        }),
        logPath,
      );
    case 'bedrock':
      if (!(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY)) return 'credentials-missing';
      return new LoggingBedrockAdapter({ baseURL: env.BEDROCK_BASE_URL || undefined }, logPath);
    default:
      return 'provider-not-supported';
  }
}

export function openProviderRoute(spec: ProviderRouteSpec, host: ProviderRouteHost): ProviderRoute {
  const named = spec.provider ?? host.provider;
  const refuse = (code: ProviderRouteRefusal): ProviderRoute => ({ ok: false, provider: named, code });
  if (!(KNOWN as readonly string[]).includes(named)) return refuse('provider-unknown');
  const provider = named as RecipeProvider;
  const own = provider === host.provider;

  const model = spec.model ?? (own ? host.model : undefined);
  if (!model) return refuse('model-missing');

  if (own) {
    // The agent's own adapter as it is: the same account and the same endpoint.
    return {
      ok: true, provider, model, ownAdapter: true,
      membrane: new Membrane(host.adapter, { ...host.membraneOptions(), formatter: recipeFormatter(host.recipe, provider, model) }),
    };
  }
  if (provider === 'openai-codex' || provider === 'openai-compatible' || provider === 'mock') return refuse('provider-not-supported');
  let adapter: ProviderAdapter | ProviderRouteRefusal;
  try {
    adapter = host.adapterFor ? host.adapterFor(provider, spec) : otherAdapter(provider, host);
  } catch {
    // No detail: a constructor's message may quote what it was given.
    return refuse('adapter-not-built');
  }
  if (typeof adapter === 'string') return refuse(adapter);
  // The agent's formatter choice (agent.formatter) is about the agent's own provider; another provider gets its plain one.
  const formatter = provider === 'openai-responses' ? new OpenAIResponsesFormatter() : new NativeFormatter();
  return { ok: true, provider, model, ownAdapter: false, membrane: new Membrane(adapter, { ...host.membraneOptions(), formatter }) };
}
