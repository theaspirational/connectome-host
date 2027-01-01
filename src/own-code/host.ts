/** How a running host gives its agent its own code: what the module (modules/own-code-module.ts) is made of, and its part in the host's update. */
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { MountConfig } from '@animalabs/agent-framework';
import type { Recipe } from '../recipe.js';
import type { OwnCodeHook } from '../modules/own-code-module.js';
import { selfRestart } from '../self-restart.js';
import type { ReleaseHere } from '../update/host.js';
import { releaseHere } from '../update/host.js';
import { OUTER_ROOT_ENV, readCurrent } from '../update/contract.js';
import { hostUpdate, type UpdateSetup } from '../update/update.js';
import { buildApp, insideApp, ownBuildProblem, ownCodeRoot, RELEASED, releasedApp, sourceDir } from './store.js';

export const OWN_CODE_MOUNT = 'own-code';
/** The command that the person types, which the installer's launcher names; it has the agent's name in it. */
export const PERSONS_COMMAND_ENV = 'CONNECTOME_OWN_CODE_COMMAND';

/** The working copy as a folder of the agent's files. */
export function ownCodeMount(root: string): MountConfig {
  const path = sourceDir(root);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return { name: OWN_CODE_MOUNT, path, mode: 'read-write', backend: 'direct', watch: 'never', maxFileSize: 8 * 2 ** 20 };
}

/** The own-code folder as the install that it is, and which program of it runs: the released one, or a build of the agent's. */
function ownCodeHere(here: ReleaseHere | null): ReleaseHere | null {
  const root = ownCodeRoot();
  return root === null || here === null ? null : { root, release: here.root === root ? here.release : RELEASED };
}

/** The install whose releases are the Host's own, and the one of them that its data runs on: the one that runs here, or that the
 *  agent's build was made from. Null where there is none, as where an installer runs own-code/start.ts itself. */
export function installOf(here: ReleaseHere | null, env: Record<string, string | undefined> = process.env): ReleaseHere | null {
  if (here === null || here.root !== ownCodeRoot(env)) return here;
  const outer = env[OUTER_ROOT_ENV], root = outer ? resolve(outer) : null, release = root === null ? null : readCurrent(root);
  return root === null || release === null ? null : { root, release };
}

export function ownCodeUpdate(here: ReleaseHere | null): Pick<UpdateSetup, 'here' | 'ownCode'> {
  const own = ownCodeHere(here);
  return { here: installOf(here), ...(own && { ownCode: { here: own, problem: (build) => ownBuildProblem(own.root, build) } }) };
}

/** Null in a host that wasn't started through start.ts, such as a fleet child. */
export function ownCodeHook(recipe: Recipe, alone: boolean, dataDir: string, resident: () => string): OwnCodeHook | null {
  const here = ownCodeHere(ownCodeRoot() === null ? null : releaseHere()), root = here?.root;
  if (!here || root === undefined) return null;
  let told: string | null = null;
  return {
    root, running: here.release, alone, resident,
    extensions: Object.values(recipe.extensions ?? {}).flatMap((extension) => insideApp(releasedApp(root), extension.path) ?? []),
    inBuild: (build, extension) => join(buildApp(root, build), extension),
    personsCommand: process.env[PERSONS_COMMAND_ENV] || 'connectome code',
    arm: (build, by) => hostUpdate.armOwnCode(build, by),
    armed: () => hostUpdate.armedSwitch()?.to ?? null,
    disarm: () => {
      told = null;
      return hostUpdate.cancelArmed().then((answer) => { told = hostUpdate.lastDropped()?.at ?? null; return answer; });
    },
    dropped: () => {
      const dropped = hostUpdate.lastDropped();
      if (dropped === null || dropped.at === told) return null;
      told = dropped.at;
      return dropped.reason;
    },
    restart: (reason, when) => {
      if (when === 'now') return hostUpdate.stopForRestart(reason);
      selfRestart.arm(dataDir, { requestedAt: new Date().toISOString(), reason, requestedBy: resident() });
      return true;
    },
  };
}
