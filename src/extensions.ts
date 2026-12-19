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
import type { ContextStrategy, Module } from '@animalabs/agent-framework';
import type { Recipe, RecipeExtension, RecipeStrategy } from './recipe.js';
import type { NoticeHomeClass } from './modules/notice-home-classes.js';
import { NOTICE_HOME_RESERVED_NAMES } from './modules/notice-home.js';
export type {
  NoticeHomeAlert, NoticeHomeClass, NoticeHomeClassClear, NoticeHomeClassified, NoticeHomeClassRecord, NoticeHomeDetail,
} from './modules/notice-home-classes.js';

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
}

export type ModuleFactory = (ctx: ModuleFactoryContext) => Module;

export interface ExtensionApi {
  /** Register a context-strategy factory under a `agent.strategy.type` name.
   *  Built-in names and duplicate registrations are rejected. */
  registerStrategy(type: string, factory: StrategyFactory): void;
  /** Register a framework-module factory. Instantiated after the built-in
   *  module list is assembled; if the instance has a `setFramework` method
   *  it is called after framework creation (same duck-typed contract the
   *  built-in modules use). */
  registerModule(factory: ModuleFactory): void;
  /** Tell the ops alerts of `kind` (`ops:alert` traces) in the service home
   *  (`modules.notices.home`) as `homeClass` classes them: under its own
   *  name, tracked as an incident or posted once as an announcement, with its
   *  fixed text; its clear closes them on `<kind>-clear`. An alert it doesn't
   *  claim is told as an alert of an unknown kind. Each kind is classed by
   *  one extension; the home's own kinds are not classed. */
  registerNoticeHomeClass(kind: string, homeClass: NoticeHomeClass): void;
}

export interface RegisteredModule {
  /** Name of the extension entry that registered this factory. */
  extensionName: string;
  factory: ModuleFactory;
  /** The extension entry's `config`, passed to the factory context. */
  config: Record<string, unknown>;
}

export interface ExtensionRegistry {
  strategies: Map<string, StrategyFactory>;
  modules: RegisteredModule[];
  /** By ops alert kind. */
  noticeHomeClasses: Map<string, NoticeHomeClass>;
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
  return { strategies: new Map(), modules: [], noticeHomeClasses: new Map() };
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
    registerNoticeHomeClass(kind, homeClass) {
      if (typeof kind !== 'string' || !kind.trim() || kind.endsWith('-clear')) {
        throw new Error(`extension "${name}": registerNoticeHomeClass requires an ops alert kind that doesn't end in "-clear", got ${JSON.stringify(kind)}`);
      }
      if (NOTICE_HOME_RESERVED_NAMES.includes(kind)) {
        throw new Error(`extension "${name}": registerNoticeHomeClass("${kind}"): the service home tells that kind itself`);
      }
      if (!homeClass || typeof homeClass.classify !== 'function' || typeof homeClass.text !== 'function' ||
          (homeClass.clear !== undefined && typeof homeClass.clear !== 'function') ||
          (homeClass.covers !== undefined && typeof homeClass.covers !== 'function')) {
        throw new Error(`extension "${name}": registerNoticeHomeClass("${kind}") requires a class with classify and text functions ` +
          '(and clear and covers, if given, as functions)');
      }
      if (registry.noticeHomeClasses.has(kind)) {
        throw new Error(`extension "${name}": a service home class for ops alert kind "${kind}" is already registered`);
      }
      registry.noticeHomeClasses.set(kind, homeClass);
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
