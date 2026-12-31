/**
 * The bundle-memory tests' host: what the host gives the extension's
 * register() that these tests, which build the extension's strategy and
 * coordinator directly, give it here.
 *
 * Imported for its effect: the extension's native Review runs its rounds as
 * this host's own private provider attempts (ExtensionApi.usePrivateProviderAttempts),
 * as it does when the host loads it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { MessageStore } from '@animalabs/context-manager';
import { estimateNativeRequestTokens, type RequestTokenEstimator } from '../extensions/bundle-memory/native-review.js';
import { bindHostPrivateAttempts } from '../extensions/bundle-memory/host-private-attempts.js';
import { bundleMemoryRecipeFault, isBundleMemoryExtensionEntry } from '../extensions/bundle-memory/recipe-checks.js';
import {
  REVIEW_HOLDS_ROUTE, REVIEW_RECONCILE_ROUTE, reviewHoldsRoute, reviewReconcileRoute, type ReviewHoldFramework,
} from '../extensions/bundle-memory/review-hold-routes.js';
import type { McplServerConfig } from '@animalabs/agent-framework';
import {
  emptyExtensionRegistry, isolateTools, requestGuardHooks, type ExtensionRegistry, type NoticeHomeClass,
  type PrivateProviderAttempts, type RequestGuard, type ToolIsolationResult, type WebNoticeRenderer,
} from '../src/extensions.js';
import { register } from '../extensions/bundle-memory/index.js';
import type { ExtensionApi as ExtensionApiCopy } from '../extensions/bundle-memory/host-api.js';
import { composeMcplChildEnv, overlayAtStart, type OverlayAtStart } from '../src/mcpl-config.js';
import { extensionRecipeFault } from '../src/extension-recipe-check.js';
import { loadRecipeDetailed, loadSavedRecipeDetailed, type Recipe } from '../src/recipe.js';
import {
  currentPrivateProviderAttempt, isPrivateAttemptViewSupported, markPrivateSafe, privateSafeProviderError,
  runPrivateProviderAttempt,
} from '../src/private-provider-attempt.js';

export const hostPrivateAttempts: PrivateProviderAttempts = {
  run: runPrivateProviderAttempt,
  current: currentPrivateProviderAttempt,
  supportsView: isPrivateAttemptViewSupported,
  safeError: privateSafeProviderError,
  markSafe: markPrivateSafe,
};
bindHostPrivateAttempts(hostPrivateAttempts);

/**
 * The fault the host would refuse `recipe`'s start with for its bundle-memory
 * entry (the extension's recipe validator, as extension-recipe-check.ts runs
 * it), or undefined. `document` is the recipe as written, where there is one.
 */
export function bundleMemoryStartFault(
  recipe: Recipe, document?: Record<string, unknown>, model = recipe.agent.model ?? '', name = 'bundle-memory',
): string | undefined {
  const registry = emptyExtensionRegistry();
  registry.recipeValidators.push({ extensionName: name, validate: bundleMemoryRecipeFault as never });
  return extensionRecipeFault(registry, recipe, document ? { kind: 'authored', document } : { kind: 'literal' }, model);
}

/** The name of `recipe`'s bundle-memory entry, the one the host would run the extension's validator under. */
function entryName(recipe: Recipe): string {
  const entries = Object.entries(recipe.extensions ?? {});
  return entries.find(([name, entry]) => isBundleMemoryExtensionEntry(name, entry as unknown as Record<string, unknown>))?.[0]
    ?? entries[0]?.[0] ?? 'bundle-memory';
}

/** loadRecipeDetailed, then the start's refusal of a fault the extension finds: the load and check a start runs. */
export async function loadRecipeForStart(source: string): Promise<Recipe> {
  const { recipe, persistable } = await loadRecipeDetailed(source);
  const fault = bundleMemoryStartFault(recipe, persistable, undefined, entryName(recipe));
  if (fault !== undefined) throw new Error(fault);
  return recipe;
}

/** loadSavedRecipeDetailed, then the same refusal: a resumed start of the saved recipe. */
export async function loadSavedRecipeForStart(dataDir: string): Promise<Recipe | null> {
  const loaded = await loadSavedRecipeDetailed(dataDir, { fetchSystemPrompt: false });
  if (!loaded) return null;
  const document = loaded.origin.kind === 'authored' ? loaded.origin.document as Record<string, unknown> : undefined;
  const fault = bundleMemoryStartFault(loaded.recipe, document, undefined, entryName(loaded.recipe));
  if (fault !== undefined) throw new Error(fault);
  return loaded.recipe;
}

/** The message a start refused for `fault` of the bundle-memory extension's validator shows, under the entry `name`. */
export const startRefusal = (fault: string, name = 'bundle-memory') => `Recipe extension "${name}" refuses the recipe: ${fault}`;

/** The Membrane hooks the host builds from a registry's request guards (index.ts), or none without a guard. */
export function extensionRequestHooks(registry: { requestGuards?: RequestGuard[]; modules?: unknown; strategies?: unknown }) {
  const guards = registry.requestGuards ?? [];
  return guards.length > 0 ? requestGuardHooks(() => guards) : {};
}

/** The registry's tool isolation applied as the host applies it at start (isolateTools); it must have one. */
export function isolateWith(registry: ExtensionRegistry, ...args: [Recipe, McplServerConfig[], string]): ToolIsolationResult {
  const result = isolateTools(registry, ...args);
  if (!result) throw new Error('the extensions registered no tool isolation');
  return result;
}

/**
 * A start's connectors, as src/index.ts makes them: the isolation of the operator's servers alone, then the agent's
 * overlay file over what it gives, entry by entry through the isolation's admitServer.
 */
export function connectorsAtStart(
  registry: ExtensionRegistry, recipe: Recipe, operator: ReadonlyArray<{ id: string } & Record<string, unknown>>,
  overlayPath: string, storePath: string, taken: Iterable<string> = [],
): OverlayAtStart {
  const asConnected = (server: { id: string } & Record<string, unknown>) =>
    ({ ...server, env: composeMcplChildEnv(server.env as Record<string, string> | undefined, 'UTC') });
  const isolated = isolateWith(registry, recipe, operator.map(asConnected) as unknown as McplServerConfig[], storePath);
  const { admitServer } = isolated;
  return overlayAtStart({
    operator, overlayPath, taken, base: isolated.servers as never,
    admit: admitServer ? (server) => admitServer(asConnected(server) as unknown as McplServerConfig) as never : null,
  });
}

/**
 * The notices the extension's register() gives the host: its Web UI notices
 * (as the host keeps them by kind, a `<kind>-clear` key where a renderer takes
 * its clear too: WebUiModule's `webNotices`) and its service home classes
 * (NoticesModule's `homeClasses`).
 */
export function bundleMemoryNotices(): { webNotices: Map<string, WebNoticeRenderer>; homeClasses: Map<string, NoticeHomeClass> } {
  const webNotices = new Map<string, WebNoticeRenderer>();
  const homeClasses = new Map<string, NoticeHomeClass>();
  const api: ExtensionApiCopy = {
    registerRequestGuard() {}, registerToolIsolation() {}, registerRecipeValidator() {}, registerStrategy() {}, registerModule() {},
    registerWebRoute() {},
    registerWebNotice(kind, render, options) {
      webNotices.set(kind, render as WebNoticeRenderer);
      if (options?.clear === true) webNotices.set(`${kind}-clear`, render as WebNoticeRenderer);
    },
    registerNoticeHomeClass(kind, homeClass) { homeClasses.set(kind, homeClass as NoticeHomeClass); },
  };
  register(api, { bundlePath: '/tmp/bundle', dnaSha256: 'b'.repeat(64), readBeforeWrite: { enabled: true },
    nativeReview: { enabled: true, v1Window: true, v1AutoStart: true } });
  return { webNotices, homeClasses };
}

/** The tool isolation and the strategy factory the extension's register() gives the host for `config`. */
export function loadExtensionApi(config: Record<string, unknown>) {
  let isolate: Parameters<ExtensionApiCopy['registerToolIsolation']>[0] | undefined;
  let strategy: Parameters<ExtensionApiCopy['registerStrategy']>[1] | undefined;
  register({
    registerRequestGuard() {}, registerToolIsolation(fn) { isolate = fn; }, registerRecipeValidator() {},
    registerStrategy(type, factory) { if (type === 'bundle-memory') strategy = factory; }, registerModule() {}, registerWebRoute() {}, registerWebNotice() {},
  }, config);
  return { isolate: isolate!, strategy: strategy! };
}

/** The Host's price of a request over an empty context-manager store, for a pass run without a Host. */
export function scratchPricer(): { estimate: RequestTokenEstimator; close(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'bm-pricer-'));
  const chronicle = JsStore.openOrCreate({ path: join(dir, 'store') });
  MessageStore.register(chronicle);
  const store = new MessageStore(chronicle).createView();
  return {
    estimate: (request) => estimateNativeRequestTokens(request, store),
    close: () => { chronicle.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/** The length of the agent framework's own tool definitions (JSON) when the message sizes of the fixtures were set. */
const FRAMEWORK_TOOL_CHARS = 15_825;
/** As dense in signs as a tool definition: context-manager prices plain prose at another rate. */
const PADDING = 'reads {page: 12, of: 40} then [page: 13]; ';

/**
 * Text for a fixture tool's description: with it, the tool definitions of the framework take the same room
 * however long the installed version describes them, so a message size set against a threshold keeps its place.
 */
export function frameworkToolPadding(allTools: ReadonlyArray<{ name: string }>): string {
  const own = JSON.stringify(allTools.filter((t) => /^(history|toolsets)--/.test(t.name)));
  const missing = FRAMEWORK_TOOL_CHARS - own.length;
  if (missing < 0) throw new Error(`the framework's tool definitions take ${own.length} characters, over ${FRAMEWORK_TOOL_CHARS}: raise it, and the message sizes with it`);
  return PADDING.repeat(Math.ceil(missing / PADDING.length)).slice(0, missing);
}

/**
 * The Memory Review hold routes as the extension registers them on the Web
 * UI (review-hold-routes.ts), over `framework` and a Web UI whose basicAuth
 * user is `admin`, as WebUiModule's `extensionRoutes`.
 */
export function holdRoutes(framework: () => ReviewHoldFramework | null): Map<string, (req: Request) => Response | Promise<Response>> {
  const host = { framework, operatorName: () => 'admin' };
  return new Map<string, (req: Request) => Response | Promise<Response>>([
    [REVIEW_HOLDS_ROUTE, reviewHoldsRoute(host)],
    [REVIEW_RECONCILE_ROUTE, reviewReconcileRoute(host)],
  ]);
}
