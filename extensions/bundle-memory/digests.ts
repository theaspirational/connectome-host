/** SHA-256 digests and the forms Git and OKFy give identities in, one definition each. */
import { createHash } from 'node:crypto';

/** SHA-256 in hex; a string is hashed as its UTF-8 bytes. */
export function digest(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export const SHA256_RE = /^[0-9a-f]{64}$/;
/** A Git object ID, in either of Git's object formats. */
export const GIT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A branch as Git allows it, short enough to keep a record small. */
export const BRANCH_REF_RE = /^refs\/heads\/[^\x00-\x20\x7f~^:?*[\\]{1,244}$/;
