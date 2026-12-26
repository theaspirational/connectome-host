import { describe, expect, test } from 'bun:test';
import { withServiceFields } from '../extensions/bundle-memory/page-fields.js';

const TODAY = '2026-12-26';
const OLD = '---\ntype: Decision\ntitle: Old\ndescription: >-\n  Two\n  lines.\nokf_id: ab12\nverified:\n- by: ada\n  at: 2026-12-01\ngenerated:\n  by: agent\nexpires: 2027-01-01\n---\n\nOld body.\n';

describe('withServiceFields', () => {
  test('an update keeps the type and the owner\'s fields of the page, whatever its text says of them', () => {
    const said = '---\ntitle: New\ntype: Rule\ndescription: New.\nokf_id: zz\nverified: true\nstale: true\ntags: [a]\n---\nNew body.\n';
    expect(withServiceFields(said, OLD, TODAY)).toBe(
      '---\ntype: Decision\ntitle: New\ndescription: New.\nokf_id: ab12\nverified:\n- by: ada\n  at: 2026-12-01\ntags: [a]\ngenerated:\n  by: agent\n---\nNew body.\n');
  });

  test('a type, title and description left out are kept; what else is left out is the Review\'s own decision', () => {
    const said = withServiceFields('---\ntags: [a]\n---\nNew body.\n', OLD, TODAY);
    expect(said).toStartWith('---\ntype: Decision\ntitle: Old\ndescription: >-\n  Two\n  lines.\ntags: [a]\n');
    expect(said).not.toContain('expires');
  });

  test('a body alone gets the block of the page', () => {
    expect(withServiceFields('New body.\n', OLD, TODAY)).toBe(OLD.replace('Old body.', 'New body.'));
    expect(withServiceFields('New body.\n', undefined, TODAY)).toBe('New body.\n');
  });

  test('a new page has none of the owner\'s fields; its type stays what the Review said', () => {
    expect(withServiceFields('---\ntype: Rule\ntitle: T\nverified: true\nokf_id: x\ngenerated: {by: me}\n---\nB\n', undefined, TODAY))
      .toBe('---\ntype: Rule\ntitle: T\n---\nB\n');
  });

  test('verified_at without a date is today where the pass checks pages now; expires is never guessed', () => {
    const page = (line: string) => `---\ntype: Rule\n${line}\n---\nB\n`;
    expect(withServiceFields(page('verified_at: today'), undefined, TODAY)).toBe(page('verified_at: 2026-12-26'));
    expect(withServiceFields(page('verified_at: 2026-12-18'), undefined, TODAY)).toBe(page('verified_at: 2026-12-18'));
    for (const [text, today] of [[page('expires: soon'), TODAY], [page('verified_at: today'), undefined]] as const) {
      expect(withServiceFields(text, undefined, today)).toBe(text);
    }
  });

  test('a page that says nothing of these fields wrong is not touched, and an unreadable block is left to the store', () => {
    expect(withServiceFields(OLD, OLD, TODAY)).toBe(OLD);
    for (const text of ['---\ntype: Rule\nno close\n', '---\ntype: a\ntype: b\n---\nB\n', '---\n{type: Rule}\n---\nB\n', '---\r\ntype: Rule\r\n---\r\nB\r\n']) {
      expect(withServiceFields(text, OLD, TODAY)).toBe(text);
    }
    expect(withServiceFields('---\ntype: Rule\n---\nB\n', 'No block.\n', TODAY)).toBe('---\ntype: Rule\n---\nB\n');
  });
});
