/**
 * Memory Review's classes of ops alerts for the host's service home
 * (`modules.notices.home`, ExtensionApi.registerNoticeHomeClass): each
 * Review alert the home tells under a name of its own, with fixed text built
 * from the allowlisted values these notices keep (never the producer's
 * message). An alert none of them claims is told as any unknown kind.
 */
import type { NoticeHomeAlert, NoticeHomeClass, NoticeHomeClassRecord, NoticeHomeDetail } from '../host-api.js';
import { REVIEW_BUDGET_KIND, REVIEW_OVER_LIMIT_KIND, reviewBudgetNotice, reviewBudgetText,
  type ReviewBudgetNotice } from './review-budget-notice.js';
import { REVIEW_PASS_FAILED_KIND, REVIEW_WRITE_UNCERTAIN_KIND, reviewPassNotice, reviewPassText, reviewWriteUncertainClearText,
  type ReviewPassNotice } from './review-pass-notice.js';
import { REVIEW_EVIDENCE_INCOMPLETE_KIND, reviewEvidenceNotice, reviewEvidenceText,
  type ReviewEvidenceNotice } from './review-evidence-notice.js';
import { REVIEW_FAILED_KIND, REVIEW_FINISHED_KIND, REVIEW_STARTED_KIND, reviewEpisodeNotice, reviewEpisodeText,
  reviewStartNotice, reviewStartReasonText, type ReviewEpisodeNotice, type ReviewStartNotice } from './review-start-notice.js';

const label = {
  'review-budget-blocked': 'Native Memory Review blocked by its budget ceiling',
  'review-over-configured-limit': 'Native Memory Review crosses the configured context limit',
  'review-admission-held': 'Ordinary turn held for Memory Review',
  'review-credit-unproven': 'Native Memory Review withheld credit (exposure unproven)',
  'review-pass-failed': 'Native Memory Review pass failed',
  'review-write-uncertain': 'Native Memory Review stopped on an unsettled memory write',
  'review-started': 'Native Memory Review started automatically',
  'review-finished': 'Native Memory Review finished',
  'review-failed': 'Native Memory Review did not complete',
  'review-evidence-incomplete': 'Native Memory Review credited no change on incomplete reads',
} as const;
type Name = keyof typeof label;
const nameOf = (record: NoticeHomeClassRecord): Name | undefined => record.name in label ? record.name as Name : undefined;

/** A notice kept as a record's detail: these notices are plain JSON by construction. */
const kept = (notice: object): NoticeHomeDetail => notice as unknown as NoticeHomeDetail;
const details = (body: string | null) => `**Details:** ${body ?? 'Check the host logs.'}`;

/** The budget decisions (blocked, held, credit-unproven) and a pass crossing the configured limit. */
const budgetClass: NoticeHomeClass = {
  classify({ kind, data }) {
    const budget = reviewBudgetNotice(kind, data);
    if (!budget) return null;
    if (budget.decision === 'crossing') {
      // Per pass, no source clear: never tracked, so each pass posts and none sticks in status.
      return { name: 'review-over-configured-limit', mode: 'announcement', identity: 'crossing', detail: kept(budget) };
    }
    const name = budget.decision === 'blocked' ? 'review-budget-blocked'
      : budget.decision === 'held' ? 'review-admission-held' : 'review-credit-unproven';
    return { name, mode: 'incident', identity: budget.decision, detail: kept(budget) };
  },
  // The budget kind's one clear closes the blocked error, the admission hold and exposure-withheld credit.
  clear: () => ({ closes: ['blocked', 'held', 'credit-unproven'] }),
  // The framework's generic refusal of the very turn the typed hold names (same budget and actual) is told by it.
  covers(alert: NoticeHomeAlert, incident: NoticeHomeClassRecord) {
    if (alert.kind !== 'context-refusal' || incident.identity !== 'held') return false;
    const figures = (incident.detail as ReviewBudgetNotice | undefined)?.figures as { capTokens?: number; actualTokens?: number } | undefined;
    return figures?.capTokens !== undefined && figures.actualTokens !== undefined &&
      alert.data?.budget === figures.capTokens && alert.data?.actual === figures.actualTokens;
  },
  text(record) {
    const name = nameOf(record);
    if (!name) return null;
    if (record.phase === 'recovery-observed') {
      if (name === 'review-admission-held') {
        return `**Warning cleared:** ${label[name]}. The hold ended: the ordinary turn was admitted, ` +
          'or Memory Review recovery settled (see any later Native Memory Review notice).';
      }
      if (name === 'review-credit-unproven') {
        // The budget kind's clear also ends this warning when a pressure episode settles with a recorded gap (no
        // credit), so it claims no completed pass.
        return `**Warning cleared:** ${label[name]}. The warning ended; this clear does not by itself ` +
          'mean a later pass was credited (see any later Native Memory Review notice).';
      }
      return `**Error cleared:** ${label[name]}. A later Native Memory Review pass completed.`;
    }
    const budget = record.detail as ReviewBudgetNotice | undefined;
    return `**${name === 'review-budget-blocked' ? 'Error' : 'Warning'}: ${label[name]}**\n\n` +
      details(budget ? reviewBudgetText(budget) : null);
  },
};

/** A pass failure of a fixed code, one incident per category; a credited pass's clear closes them all. */
const passClass: NoticeHomeClass = {
  classify({ kind, data }) {
    const pass = reviewPassNotice(kind, data);
    return pass?.outcome === 'failed'
      ? { name: 'review-pass-failed', mode: 'incident', identity: pass.category, detail: kept(pass) } : null;
  },
  clear: () => ({ closes: '*' }),
  text(record) {
    if (record.phase === 'recovery-observed') return `**Warning cleared:** ${label['review-pass-failed']}. A later Native Memory Review pass was credited.`;
    const pass = record.detail as ReviewPassNotice | undefined;
    return `**Warning: ${label['review-pass-failed']}**\n\n${details(pass ? reviewPassText(pass) : null)}`;
  },
};

/** The stop on an unsettled memory write: an error, closed only by its own clear (a reconciliation). */
const writeStopClass: NoticeHomeClass = {
  classify({ kind, data }) {
    const pass = reviewPassNotice(kind, data);
    return pass?.outcome === 'write-uncertain'
      ? { name: 'review-write-uncertain', mode: 'incident', identity: 'write-uncertain', detail: kept(pass) } : null;
  },
  clear({ kind, data }) {
    const pass = reviewPassNotice(kind, data);
    return { closes: ['write-uncertain'], ...(pass ? { detail: kept(pass) } : {}) };
  },
  text(record) {
    const pass = record.detail as ReviewPassNotice | undefined;
    if (record.phase === 'recovery-observed') {
      return `**Error cleared:** ${label['review-write-uncertain']}. ${pass?.outcome === 'write-uncertain-clear'
        ? reviewWriteUncertainClearText(undefined, pass.pressureStillHeld === true, pass) : reviewWriteUncertainClearText()}`;
    }
    return `**Error: ${label['review-write-uncertain']}**\n\n${details(pass ? reviewPassText(pass) : null)}`;
  },
};

/** Announcements, one post each, never tracked: an automatic start, a pressure episode's end, a credited pass on
 * incomplete reads. */
const startClass: NoticeHomeClass = {
  classify({ kind, data }) {
    const start = reviewStartNotice(kind, data);
    // One identity per reason: two starts for different reasons in the same trace millisecond are two posts.
    return start ? { name: 'review-started', mode: 'announcement', identity: start.reason, detail: kept(start) } : null;
  },
  text(record) {
    const start = record.detail as ReviewStartNotice | undefined;
    return `**${label['review-started']}**\n\n**Reason:** ${start ? `${reviewStartReasonText(start.reason)}.` : 'Check the host logs.'}`;
  },
};
const episodeClass: NoticeHomeClass = {
  classify({ kind, data }) {
    const episode = reviewEpisodeNotice(kind, data);
    return episode ? { name: episode.phase === 'finished' ? 'review-finished' : 'review-failed', mode: 'announcement',
      identity: episode.phase === 'finished' ? 'finished' : episode.outcome, detail: kept(episode) } : null;
  },
  text(record) {
    const name = nameOf(record);
    const episode = record.detail as ReviewEpisodeNotice | undefined;
    return name ? `**${label[name]}**\n\n${details(episode ? reviewEpisodeText(episode) : null)}` : null;
  },
};
const evidenceClass: NoticeHomeClass = {
  classify({ kind, data }) {
    const evidence = reviewEvidenceNotice(kind, data);
    return evidence ? { name: 'review-evidence-incomplete', mode: 'announcement', identity: 'incomplete', detail: kept(evidence) } : null;
  },
  text(record) {
    const evidence = record.detail as ReviewEvidenceNotice | undefined;
    return `**${label['review-evidence-incomplete']}**\n\n${details(evidence ? reviewEvidenceText(evidence) : null)}`;
  },
};

/** Every Memory Review class, by the ops alert kind it is registered for. */
export function memoryReviewHomeClasses(): Map<string, NoticeHomeClass> {
  return new Map<string, NoticeHomeClass>([
    [REVIEW_BUDGET_KIND, budgetClass],
    [REVIEW_OVER_LIMIT_KIND, budgetClass],
    [REVIEW_PASS_FAILED_KIND, passClass],
    [REVIEW_WRITE_UNCERTAIN_KIND, writeStopClass],
    [REVIEW_STARTED_KIND, startClass],
    [REVIEW_FINISHED_KIND, episodeClass],
    [REVIEW_FAILED_KIND, episodeClass],
    [REVIEW_EVIDENCE_INCOMPLETE_KIND, evidenceClass],
  ]);
}
