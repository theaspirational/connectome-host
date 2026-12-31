import { renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isLoadRepairReport, type AuditRepair, type OpsNotify } from './update/audit-stores.js';
import { ContractError, readRecord, writeJsonAtomic } from './update/contract.js';
import { loadRepairAlert, loadRepairLines, type LoadRepairReport } from './web/load-repair-alert.js';

/** A load repair made by a start or session switch that then failed. */
interface HeldLoadRepair extends AuditRepair {
  /** When it was held (ISO). */
  at: string;
}

interface HeldLoadRepairsFile {
  v: 1;
  repairs: HeldLoadRepair[];
}

export function heldLoadRepairsPath(dataDir: string): string {
  return join(dataDir, 'held-load-repairs.json');
}

const said = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The repairs the file holds. One whose content this release can't use is
 *  moved aside, not deleted, and said; a file that can't be opened or moved
 *  throws, and stays. */
function readHeld(path: string): HeldLoadRepair[] {
  try {
    const record = readRecord<HeldLoadRepairsFile>(path, 'record of load repairs');
    if (record === null) return [];
    const repairs: unknown = record.repairs;
    if (!Array.isArray(repairs) || !repairs.every(isHeldLoadRepair)) {
      throw new ContractError(`The record of load repairs at ${path} holds something other than load repairs.`);
    }
    return repairs;
  } catch (error) {
    if (!(error instanceof ContractError)) throw error;
    const aside = `${path}.unreadable-${Date.now()}`;
    renameSync(path, aside);
    console.error(`[host] ${error.message} It may name changes to an agent's memory that nobody was alerted to, so it's kept as ${aside}.`);
    return [];
  }
}

function isHeldLoadRepair(value: unknown): value is HeldLoadRepair {
  const { at, agent, store, report } = (value ?? {}) as Partial<Record<keyof HeldLoadRepair, unknown>>;
  return typeof at === 'string' && typeof agent === 'string' && typeof store === 'string' && isLoadRepairReport(report);
}

/**
 * For a start or session switch whose AgentFramework.create, or the host's
 * setup after it, failed before the load-repair alert was wired. The load's
 * repairs are in the store, so the next load reports none: the reports the
 * strategy still holds are printed, and kept in the data directory for
 * alertHeldLoadRepairs. Never throws, so the failure itself is what the caller
 * goes on to report.
 */
export function holdLoadRepairs(dataDir: string, strategy: unknown, agent: string, storePath: string): void {
  try {
    const reports: LoadRepairReport[] = [];
    (strategy as { setLoadRepairHandler?: (fn: (report: LoadRepairReport) => void) => void } | null)
      ?.setLoadRepairHandler?.((report) => { reports.push(report); });
    if (reports.length === 0) return;
    const store = resolve(storePath);
    for (const report of reports) console.error(`[host] ${loadRepairLines(report, agent, store).join(' ')}`);
    const path = heldLoadRepairsPath(dataDir);
    const at = new Date().toISOString();
    try {
      writeJsonAtomic(path, { v: 1, repairs: [...readHeld(path), ...reports.map((report) => ({ at, agent, store, report }))] });
      console.error(`[host] No alert could be sent for that, since the agent didn't start. It's kept in ${path}, and the next start that gets the agent running sends it.`);
    } catch (error) {
      console.error(`[host] No alert could be sent for that, since the agent didn't start, and it couldn't be kept in ${path} for the next start, so these lines are its only notice: ${said(error)}`);
    }
  } catch (error) {
    console.error(`[host] couldn't tell whether this start's load repaired ${agent}'s memory: ${said(error)}`);
  }
}

/** Sends what holdLoadRepairs kept, oldest first, then removes the file. Called
 *  once a start or switch has the agent running: nothing waits for an alert's
 *  webhook post, so a failed start's exit would drop it. Never throws: a file it
 *  can't read or remove is said, and the start goes on. */
export function alertHeldLoadRepairs(dataDir: string, notify: OpsNotify): void {
  const path = heldLoadRepairsPath(dataDir);
  try {
    const held = readHeld(path);
    if (held.length === 0) return;
    for (const { at, agent, store, report } of held) {
      const alert = loadRepairAlert(report, agent, store, `This was at a start or session switch that then failed, at ${at}, so this alert `
        + "comes late, and the Health tab and /healthz don't show the repair. The message is in failures.log.");
      notify(alert.kind, agent, alert.message, { ...alert.data, heldAt: at });
    }
    rmSync(path);
  } catch (error) {
    console.error(`[host] couldn't finish sending the load repairs kept in ${path}, so the next start tries again: ${said(error)}`);
  }
}
