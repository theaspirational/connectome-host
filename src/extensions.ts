/**
 * Recipe extensions — the loading seam for deployment-specific code.
 *
 * A recipe may declare an `extensions` block mapping a name to a local
 * TypeScript/JavaScript module that registers custom context strategies
 * and/or framework modules:
 *
 *   "extensions": {
 *     "zk-strategy": {
 *       "kind": "strategy",
 *       "path": "./extensions/zk-strategy/index.ts",
 *       "config": { "floodWindowMs": 250 }
 *     }
 *   }
 *
 * The entry module must export a `register` function (named or default):
 *
 *   export function register(api: ExtensionApi, config: Record<string, unknown>) {
 *     api.registerStrategy('zk', (ctx) => new ZkStrategy({ ...ctx.config }));
 *     api.registerModule((ctx) => new ZkFeederModule(config));
 *   }
 *
 * It resolves nothing, fetches nothing, and negotiates no versions — it
 * imports a local path and calls `register`. The invariant "this path
 * exists and is compatible with the host's dependency tree" is established
 * at install time by build tooling (connectome-cook), not here. Extensions
 * run in-process. One whose imports resolve to the host's node_modules
 * gets the exact @animalabs/* versions the host ships, so `extends
 * AutobiographicalStrategy` resolves against them; nothing here checks
 * that they do.
 *
 * `kind` declares the extension's primary purpose. It gates recipe
 * validation (a non-built-in `agent.strategy.type` is only accepted when at
 * least one `kind: "strategy"` extension is declared) and informs build
 * tooling; it does NOT restrict what `register` may call — a strategy
 * extension may also register a companion module.
 */

import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ContextStrategy, McplServerConfig, Module } from '@animalabs/agent-framework';
import type { Recipe, RecipeExtension, RecipeStrategy } from './recipe.js';
import type { ProviderRoute, ProviderRouteSpec } from './provider-route.js';

export interface StrategyFactoryContext {
  /** The recipe's `agent.strategy` block as the load gives it, with every
   *  key and value it holds — including keys the built-in schema doesn't
   *  know about. */
  config: RecipeStrategy & Record<string, unknown>;
  /** Resolved agent model id (recipe/env fallback chain already applied). */
  model: string;
  /** Resolved IANA time zone for the session. */
  timeZone: string;
}

/** Must build a new instance for each call: the agent and each fork of it need
 *  one of their own. */
export type StrategyFactory = (ctx: StrategyFactoryContext) => ContextStrategy;

export interface ModuleFactoryContext {
  timeZone: string;
  /** Session store path (Chronicle data dir) — same value createFramework uses. */
  storePath: string;
  /** Resolved agent model id. */
  model: string;
  /** The declaring extension entry's `config` blob, verbatim. */
  config: Record<string, unknown>;
  /** The name the framework runs the recipe's agent under. */
  agentName: string;
  /** A new instance of the agent's context strategy for each call, voiced as
   *  the agent: for a fork `deriveAgent` makes in its default `shared` mode,
   *  one call per fork. The host's compression alerts don't watch it. */
  strategyFactory: () => ContextStrategy;
  /**
   * A second provider route, built by the Host with its own adapter classes and environment credentials
   * (provider-route.ts). A refusal carries a fixed code. Absent on a Host or a harness that opens none.
   */
  providerRoute?: (spec: ProviderRouteSpec) => ProviderRoute;
}

export type ModuleFactory = (ctx: ModuleFactoryContext) => Module;

type ToolIsolation = (recipe: Recipe, servers: McplServerConfig[], storePath: string) => {
  servers: McplServerConfig[];
  denyToolsAtDispatch: string[];
};

/** The agent config AF gets under a tool isolation: its dispatch denials are
 *  added to the agent's own, never replacing them (allowedTools and every
 *  other permission pass through untouched). */
export function withToolIsolation<T extends { denyToolsAtDispatch?: string[] }>(
  agent: T,
  isolated: { denyToolsAtDispatch: string[] } | undefined,
): T {
  if (!isolated) return agent;
  return { ...agent, denyToolsAtDispatch: [...new Set([...(agent.denyToolsAtDispatch ?? []), ...isolated.denyToolsAtDispatch])] };
}

export interface ExtensionApi {
  /** Refuse a formatted request before Membrane hands it to the provider.
   * `normalized` is the request the formatter was given, to compare with
   * what it built; a guard must not change either.
   * Process-wide: only register for a dedicated single-agent recipe. */
  registerRequestGuard(guard: (request: unknown, normalized?: unknown) => void): void;
  /** A dedicated recipe can validate the final connector set and install an
   * invocation boundary without changing the tool definitions offered to AF. */
  registerToolIsolation(isolate: ToolIsolation): void;
  /** Register a context-strategy factory under a `agent.strategy.type` name.
   *  Built-in names and duplicate registrations are rejected. */
  registerStrategy(type: string, factory: StrategyFactory): void;
  /** Register a framework-module factory. Instantiated after the built-in
   *  module list is assembled; if the instance has a `setFramework` method
   *  it is called after framework creation (same duck-typed contract the
   *  built-in modules use). */
  registerModule(factory: ModuleFactory): void;
}

export interface RegisteredModule {
  /** Name of the extension entry that registered this factory. */
  extensionName: string;
  factory: ModuleFactory;
  /** The extension entry's `config`, passed to the factory context. */
  config: Record<string, unknown>;
}

export interface ExtensionRegistry {
  requestGuards?: Array<(request: unknown, normalized?: unknown) => void>;
  toolIsolation?: ToolIsolation;
  strategies: Map<string, StrategyFactory>;
  modules: RegisteredModule[];
}

export const BUILTIN_STRATEGY_TYPES = ['autobiographical', 'passthrough', 'frontdesk'] as const;

export function isBuiltinStrategyType(type: string): boolean {
  return (BUILTIN_STRATEGY_TYPES as readonly string[]).includes(type);
}

/** `build`, refusing an instance it already returned: a strategy holds the
 *  state of one context manager, and detaching it from one detaches it from
 *  all, so a shared one would stop the agent's compression with its fork's. */
export function freshStrategies(build: () => ContextStrategy): () => ContextStrategy {
  const returned = new WeakSet<ContextStrategy>();
  return () => {
    const strategy = build();
    if (returned.has(strategy)) {
      throw new Error('the strategy factory an extension registered returned an instance already in use; it must build a new one for each call');
    }
    returned.add(strategy);
    return strategy;
  };
}

export function emptyExtensionRegistry(): ExtensionRegistry {
  return { strategies: new Map(), modules: [] };
}

export async function loadExtensions(recipe: Recipe): Promise<ExtensionRegistry> {
  const registry = emptyExtensionRegistry();
  for (const [name, ext] of Object.entries(recipe.extensions ?? {})) {
    await loadOneExtension(name, ext, registry);
  }
  return registry;
}

async function loadOneExtension(
  name: string,
  ext: RecipeExtension,
  registry: ExtensionRegistry,
): Promise<void> {
  if (!isAbsolute(ext.path)) {
    throw new Error(
      `extension "${name}": path "${ext.path}" is not absolute. ` +
      `Relative paths are resolved by loadRecipe against the recipe file's directory; ` +
      `URL-loaded recipes must use absolute extension paths.`,
    );
  }

  let mod: Record<string, unknown>;
  try {
    mod = await import(pathToFileURL(ext.path).href) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `extension "${name}": failed to import ${ext.path}: ` +
      `${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  const register = (mod.register ?? mod.default) as unknown;
  if (typeof register !== 'function') {
    throw new Error(
      `extension "${name}" (${ext.path}) must export a "register" function ` +
      `(named export or default export); got ${typeof register}.`,
    );
  }

  const config = ext.config ?? {};
  const api: ExtensionApi = {
    registerRequestGuard(guard) { (registry.requestGuards ??= []).push(guard); },
    registerToolIsolation(isolate) {
      if (registry.toolIsolation) throw new Error('only one extension can isolate tools');
      registry.toolIsolation = isolate;
    },
    registerStrategy(type, factory) {
      if (typeof type !== 'string' || !type) {
        throw new Error(`extension "${name}": registerStrategy requires a non-empty type name`);
      }
      if (isBuiltinStrategyType(type)) {
        throw new Error(
          `extension "${name}": strategy type "${type}" collides with a built-in strategy`,
        );
      }
      if (registry.strategies.has(type)) {
        throw new Error(
          `extension "${name}": strategy type "${type}" is already registered by another extension`,
        );
      }
      if (typeof factory !== 'function') {
        throw new Error(`extension "${name}": registerStrategy("${type}") requires a factory function`);
      }
      registry.strategies.set(type, factory);
    },
    registerModule(factory) {
      if (typeof factory !== 'function') {
        throw new Error(`extension "${name}": registerModule requires a factory function`);
      }
      registry.modules.push({ extensionName: name, factory, config });
    },
  };

  try {
    await Promise.resolve((register as (api: ExtensionApi, config: Record<string, unknown>) => unknown)(api, config));
  } catch (err) {
    throw new Error(
      `extension "${name}" (${ext.path}): register() threw: ` +
      `${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

export function extensionRequestHooks(registry: ExtensionRegistry) {
  const guards = registry.requestGuards;
  if (!guards?.length) return {};
  return {
    hooks: {
      beforeRequest(normalized: unknown, formatted: unknown) {
        for (const guard of guards) guard(formatted, normalized);
      },
    },
  };
}
