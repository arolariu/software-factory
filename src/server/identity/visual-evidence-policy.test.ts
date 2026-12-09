import { expect, it } from 'vitest';
import {
  appendVisualEvidenceBonus, classifyFrontendRelated, classifyFrontendWorkItem, defaultVisualEvidenceBonusSection,
  parseVisualEvidenceSection, validateVisualEvidence,
} from './visual-evidence-policy.js';

it.each(['frontend', 'ui', 'ux', 'accessibility'])('classifies the %s label case-insensitively', (label) => {
  expect(classifyFrontendRelated({ labels: [`  ${label.toUpperCase()}  `], changesUiUx: false }))
    .toEqual({ isFrontendRelated: true, reasons: ['label'] });
});

it('classifies explicit UI/UX changes without duplicating label predicates', () => {
  expect(classifyFrontendRelated({ labels: ['backend', 'pipeline'], changesUiUx: false }))
    .toEqual({ isFrontendRelated: false, reasons: [] });
  expect(classifyFrontendRelated({ labels: [], changesUiUx: true }))
    .toEqual({ isFrontendRelated: true, reasons: ['ui-ux-change'] });
  expect(classifyFrontendRelated({ labels: ['UX'], changesUiUx: true }))
    .toEqual({ isFrontendRelated: true, reasons: ['label', 'ui-ux-change'] });
});

it('classifies frontend behavior from work-item title and description text', () => {
  expect(classifyFrontendWorkItem({ labels: [], title: 'Add a dark mode toggle' }).isFrontendRelated).toBe(true);
  expect(classifyFrontendWorkItem({ labels: [], body: 'Rework the keyboard focus state in the modal' }).isFrontendRelated).toBe(true);
  expect(classifyFrontendWorkItem({ labels: ['backend'], prompt: 'Fix retry pagination' }).isFrontendRelated).toBe(false);
  expect(classifyFrontendWorkItem({ labels: ['backend'], prompt: 'Toggle database retries' }).isFrontendRelated).toBe(false);
  expect(classifyFrontendWorkItem({ labels: ['backend'], prompt: 'Fix serialized object layout' }).isFrontendRelated).toBe(false);
});

it('extracts only the exact Before and after section and counts Markdown and HTML images', () => {
  const parsed = parseVisualEvidenceSection([
    '## Summary',
    '![Outside](outside.png)',
    '',
    '## Before and after',
    'Before: settings without the new toggle.',
    '![Before settings](BEFORE_SCREENSHOT_URL)',
    '<figure><img src="after.png" alt="After settings with the new toggle"><figcaption>After: settings with the toggle.</figcaption></figure>',
    '',
    '## Requirements',
    '![Also outside](outside.png)',
  ].join('\n'));

  expect(parsed.sectionFound).toBe(true);
  expect(parsed.entries).toHaveLength(2);
  expect(parsed.entries.map(({ syntax, label, isPlaceholder }) => ({ syntax, label, isPlaceholder }))).toEqual([
    { syntax: 'markdown', label: 'before', isPlaceholder: true },
    { syntax: 'html', label: 'after', isPlaceholder: false },
  ]);
});

it('does not count headings or images inside code and comments', () => {
  const parsed = parseVisualEvidenceSection([
    '```markdown',
    '## Before and after',
    '![Before: example](BEFORE_SCREENSHOT_URL)',
    '```',
    '',
    '## Before and after',
    '`![Before: literal](BEFORE_SCREENSHOT_URL)`',
    '<!-- ![After: literal](AFTER_SCREENSHOT_URL) -->',
    '<template><img src="ignored.png" alt="After: template image"></template>',
    '![Before: actual empty state](BEFORE_SCREENSHOT_URL)',
    '![After: actual implemented state](after.png)',
  ].join('\n'));

  expect(parsed.sectionFound).toBe(true);
  expect(parsed.entries).toHaveLength(2);
});

it.each([
  ['four spaces', '    '],
  ['a tab', '\t'],
  ['spaces and a tab', '  \t'],
])('does not count %s indented code as completion evidence', (_name, indent) => {
  const result = validateVisualEvidence([
    '## Before and after',
    '',
    `${indent}![Before: old screen](before.png)`,
    '',
    `${indent}<img src="after.png" alt="After: updated screen">`,
  ].join('\n'), 'completion');

  expect(result.valid).toBe(false);
  expect(result.entries).toEqual([]);
  expect(result.problems.map(({ code }) => code)).toEqual([
    'TOO_FEW_IMAGES', 'MISSING_BEFORE', 'MISSING_AFTER',
  ]);
});

it('does not find the section heading inside indented code', () => {
  expect(parseVisualEvidenceSection([
    '    ## Before and after',
    '    ![Before: old screen](before.png)',
    '    ![After: updated screen](after.png)',
  ].join('\n'))).toEqual({ sectionFound: false, entries: [] });
});

it('does not count indented code inside or immediately after a blockquote', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '>     ![Before: old screen](before.png)',
    '>',
    '> A quoted paragraph.',
    '',
    '    ![After: updated screen](after.png)',
  ].join('\n'), 'completion');

  expect(result.valid).toBe(false);
  expect(result.entries).toEqual([]);
});

it('accepts rendered images in list items after blank lines', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '- Before:',
    '',
    '    ![Before: old view](https://example.test/old.png)',
    '- After:',
    '',
    '    ![After: new view](https://example.test/new.png)',
  ].join('\n'), 'completion');

  expect(result.valid).toBe(true);
  expect(result.entries.map(({ label }) => label)).toEqual(['before', 'after']);
});

it('distinguishes nested list images from indented code within the list', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '1. Before:',
    '',
    '   - Previous view:',
    '',
    '     ![Before: old view](before.png)',
    '',
    '         ![After: example in code](code.png)',
    '2. After:',
    '',
    '   <img src="after.png" alt="After: new view">',
  ].join('\n'), 'completion');

  expect(result.valid).toBe(true);
  expect(result.entries.map(({ target }) => target)).toEqual(['before.png', 'after.png']);
});

it('rejects list-item indented code rather than treating it as evidence', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '- Before:',
    '',
    '      ![Before: old view](before.png)',
    '-     <img src="after.png" alt="After: new view">',
  ].join('\n'), 'completion');

  expect(result.valid).toBe(false);
  expect(result.entries).toEqual([]);
});

it('respects tab indentation and ends list context after an unindented paragraph', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '- Before:',
    '',
    '\t![Before: old view](before.png)',
    '',
    '\t    ![After: list code](list-code.png)',
    '',
    'Outside the list.',
    '',
    '    ![After: top-level code](outside-code.png)',
  ].join('\n'), 'completion');

  expect(result.valid).toBe(false);
  expect(result.entries.map(({ target }) => target)).toEqual(['before.png']);
  expect(result.problems.map(({ code }) => code)).toContain('MISSING_AFTER');
});

it('does not count backslash-escaped images as completion evidence', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '\\![Before: old screen](before.png)',
    '!\\[After: updated screen](after.png)',
    '\\<img src="after.png" alt="After: updated screen">',
  ].join('\n'), 'completion');

  expect(result.valid).toBe(false);
  expect(result.entries).toEqual([]);
  expect(result.problems.map(({ code }) => code)).toEqual([
    'TOO_FEW_IMAGES', 'MISSING_BEFORE', 'MISSING_AFTER',
  ]);
});

it('accepts rendered images after escaped backslashes and in HTML blocks or paragraph continuations', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '\\\\![Before: old screen](before.png)',
    '    ![After: updated screen](after.png)',
    '',
    '> A quoted paragraph.',
    '    ![After: quoted screen](quoted.png)',
    '',
    '<figure>',
    '    <img src="detail.png" alt="After: updated detail">',
    '    <figcaption>After: updated detail</figcaption>',
    '</figure>',
  ].join('\n'), 'completion');

  expect(result.valid).toBe(true);
  expect(result.entries.map(({ syntax, label }) => ({ syntax, label }))).toEqual([
    { syntax: 'markdown', label: 'before' },
    { syntax: 'markdown', label: 'after' },
    { syntax: 'markdown', label: 'after' },
    { syntax: 'html', label: 'after' },
  ]);
});

it('does not count Markdown image syntax inside HTML attributes', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '<img src="after.png" alt="After: updated screen" data-note="> ![Before: prior screen](before.png)">',
  ].join('\n'), 'completion');

  expect(result.entries).toHaveLength(1);
  expect(result.problems.map(({ code }) => code)).toEqual(expect.arrayContaining([
    'TOO_FEW_IMAGES', 'MISSING_BEFORE',
  ]));
});

it('accepts complete HTML images with greater-than signs in attributes', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '<img src="BEFORE_SCREENSHOT_URL" alt="Before: old state > empty">',
    'Capture the current state before editing.',
    '<img src="AFTER_SCREENSHOT_URL" alt="After: new state with panel > visible">',
    'Capture the completed state in the same viewport.',
  ].join('\n'), 'draft');

  expect(result.valid).toBe(true);
  expect(result.entries).toHaveLength(2);
});

it('continues to accept angle-bracket Markdown image destinations', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '![Before: previous screen](<screenshots/before.png>)',
    '![After: updated screen](<screenshots/after.png>)',
  ].join('\n'), 'completion');

  expect(result.valid).toBe(true);
  expect(result.entries.map(({ syntax }) => syntax)).toEqual(['markdown', 'markdown']);
});

it('does not inherit labels from an adjacent image and accepts a following caption', () => {
  const unlabeled = validateVisualEvidence([
    '## Before and after',
    '![Before: previous screen](before.png)',
    '![Current screen](current.png)',
  ].join('\n'), 'completion');
  expect(unlabeled.problems).toContainEqual({
    code: 'UNLABELED_IMAGE',
    message: 'Screenshot 2 must be labeled as Before or After.',
    entryIndex: 1,
  });

  const captioned = validateVisualEvidence([
    '## Before and after',
    '![Screen without the panel](before.png)',
    'Before: the original empty state before the panel existed.',
    '',
    '![After: screen with the new panel](after.png)',
    'After: the implemented panel in the same viewport.',
  ].join('\n'), 'completion');
  expect(captioned.valid).toBe(true);
});

it('rejects 0 and 1 screenshots with a precise count problem', () => {
  const missingSection = validateVisualEvidence('## Summary\nFrontend work.', 'draft');
  expect(missingSection.valid).toBe(false);
  expect(missingSection.problems).toEqual([{
    code: 'MISSING_SECTION',
    message: 'Frontend work must include a "## Before and after" section.',
  }]);

  const noImages = validateVisualEvidence('## Before and after\nNo captures yet.', 'draft');
  expect(noImages.problems.map(({ code }) => code)).toEqual([
    'TOO_FEW_IMAGES', 'MISSING_BEFORE', 'MISSING_AFTER',
  ]);

  const oneImage = validateVisualEvidence(
    '## Before and after\n**Before:** Current empty settings screen.\n![Before settings screen](BEFORE_SCREENSHOT_URL)',
    'draft',
  );
  expect(oneImage.problems).toContainEqual({
    code: 'TOO_FEW_IMAGES',
    message: 'The "Before and after" section has 1 screenshot; at least 2 are required.',
  });
  expect(oneImage.problems).toContainEqual({
    code: 'MISSING_AFTER',
    message: 'The "Before and after" section needs a labeled After screenshot.',
  });
});

it('distinguishes unlabeled images, missing before, missing after, and missing descriptions', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '![Screenshot](one.png)',
    'After: ![After](two.png)',
  ].join('\n'), 'completion');

  expect(result.problems.map(({ code }) => code)).toEqual(expect.arrayContaining([
    'UNLABELED_IMAGE', 'MISSING_DESCRIPTION', 'MISSING_BEFORE',
  ]));

  const missingAfter = validateVisualEvidence([
    '## Before and after',
    '![Before: old settings page](one.png)',
    '![Before: alternate old settings page](two.png)',
  ].join('\n'), 'completion');
  expect(missingAfter.problems).toContainEqual({
    code: 'MISSING_AFTER',
    message: 'The "Before and after" section needs a labeled After screenshot.',
  });

  const missingTarget = validateVisualEvidence([
    '## Before and after',
    '<img alt="Before: prior settings page">',
    '![After: updated settings page](after.png)',
  ].join('\n'), 'completion');
  expect(missingTarget.problems).toContainEqual({
    code: 'MISSING_TARGET',
    message: 'Screenshot 1 needs an image target.',
    entryIndex: 0,
  });

  const fakeAttributes = validateVisualEvidence([
    '## Before and after',
    '<img data-alt="Before: prior settings page" data-src="before.png">',
    '<img data-alt="After: updated settings page" data-src="after.png">',
  ].join('\n'), 'completion');
  expect(fakeAttributes.problems.map(({ code }) => code)).toEqual(expect.arrayContaining([
    'MISSING_TARGET', 'MISSING_DESCRIPTION', 'UNLABELED_IMAGE',
  ]));

  const quotedFakeAttributes = validateVisualEvidence([
    '## Before and after',
    '<img data-note=" alt=Before-prior-settings-page src=before.png">',
    '![After: updated settings page](after.png)',
  ].join('\n'), 'completion');
  expect(quotedFakeAttributes.problems.map(({ code }) => code)).toEqual(expect.arrayContaining([
    'MISSING_TARGET', 'MISSING_DESCRIPTION', 'MISSING_BEFORE',
  ]));

  const punctuation = validateVisualEvidence([
    '## Before and after',
    '![Before: !!!](before.png)',
    '![After: ...](after.png)',
  ].join('\n'), 'completion');
  expect(punctuation.problems.map(({ code }) => code)).toEqual([
    'MISSING_DESCRIPTION', 'MISSING_DESCRIPTION',
  ]);
});

it('accepts descriptive labeled placeholders in draft mode', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '![Before: settings page before the new toggle exists](BEFORE_SCREENSHOT_URL)',
    'Capture the previous settings screen before editing.',
    '![After: settings page with the accessible new toggle](AFTER_SCREENSHOT_URL)',
    'Capture the implemented settings screen in the same viewport.',
  ].join('\n'), 'draft');

  expect(result.valid).toBe(true);
  expect(result.entries.map(({ isPlaceholder }) => isPlaceholder)).toEqual([true, true]);
});

it('requires a capture instruction for each draft placeholder', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '![Before: prior settings state](BEFORE_SCREENSHOT_URL)',
    '![After: updated settings state](AFTER_SCREENSHOT_URL)',
  ].join('\n'), 'draft');

  expect(result.problems.map(({ code }) => code)).toEqual([
    'MISSING_CAPTURE_INSTRUCTION',
    'MISSING_CAPTURE_INSTRUCTION',
  ]);

  const invisible = validateVisualEvidence([
    '## Before and after',
    '![Before: &nbsp;](BEFORE_SCREENSHOT_URL)',
    '&nbsp;',
    '![After: &#32;](AFTER_SCREENSHOT_URL)',
    '&#32;',
  ].join('\n'), 'draft');
  expect(invisible.problems.map(({ code }) => code)).toEqual(expect.arrayContaining([
    'MISSING_DESCRIPTION', 'MISSING_CAPTURE_INSTRUCTION',
  ]));

  const semicolonless = validateVisualEvidence([
    '## Before and after',
    '![Before: &nbsp](BEFORE_SCREENSHOT_URL)',
    '&nbsp',
    '![After: &#32](AFTER_SCREENSHOT_URL)',
    '&#32',
  ].join('\n'), 'draft');
  expect(semicolonless.problems.map(({ code }) => code)).toEqual(expect.arrayContaining([
    'MISSING_DESCRIPTION', 'MISSING_CAPTURE_INSTRUCTION',
  ]));

  const numericOverflow = validateVisualEvidence([
    '## Before and after',
    '![Before: &#1114112;](BEFORE_SCREENSHOT_URL)',
    '&#xFFFFFF;',
    '![After: prior &#999999999999;](AFTER_SCREENSHOT_URL)',
    '&#999999999999;',
  ].join('\n'), 'draft');
  expect(numericOverflow.problems.map(({ code }) => code)).toEqual(expect.arrayContaining([
    'MISSING_DESCRIPTION', 'MISSING_CAPTURE_INSTRUCTION',
  ]));

  const invisibleNamed = validateVisualEvidence([
    '## Before and after',
    '![Before: &ZeroWidthSpace;](before.png)',
    '![After: &zwnj;](after.png)',
  ].join('\n'), 'completion');
  expect(invisibleNamed.problems.map(({ code }) => code)).toEqual([
    'MISSING_DESCRIPTION', 'MISSING_DESCRIPTION',
  ]);

  const visibleEntity = validateVisualEvidence([
    '## Before and after',
    '![Before: caf&eacute;](before.png)',
    '![After: updated caf&eacute;](after.png)',
  ].join('\n'), 'completion');
  expect(visibleEntity.problems).not.toContainEqual(expect.objectContaining({ code: 'MISSING_DESCRIPTION' }));

  const neutralizedInvisible = validateVisualEvidence([
    '## Before and after',
    '![Before: &\u200bnbsp;](BEFORE_SCREENSHOT_URL)',
    '&\u200bnbsp;',
    '![After: &\u200b#32;](AFTER_SCREENSHOT_URL)',
    '&\u200b#32;',
  ].join('\n'), 'draft');
  expect(neutralizedInvisible.problems.map(({ code }) => code)).toEqual(expect.arrayContaining([
    'MISSING_DESCRIPTION', 'MISSING_CAPTURE_INSTRUCTION',
  ]));
});

it.each([
  [
    '![Before: previous state](AFTER_SCREENSHOT_URL)',
    '![After: updated state](BEFORE_SCREENSHOT_URL)',
  ],
  [
    '![Before: previous state](BEFORE_SCREENSHOT_URL)',
    '![After: updated state](BEFORE_SCREENSHOT_URL)',
  ],
])('rejects mismatched or duplicated placeholder sides', (before, after) => {
  const result = validateVisualEvidence(`## Before and after\n${before}\n${after}`, 'draft');
  expect(result.valid).toBe(false);
  expect(result.problems.map(({ code }) => code)).toContain('PLACEHOLDER_MISMATCH');
});

it('rejects placeholders in completion mode and accepts two or more real screenshots', () => {
  const draft = [
    '## Before and after',
    '![Before: prior empty state](BEFORE_SCREENSHOT_URL)',
    '![After: implemented panel](AFTER_SCREENSHOT_URL)',
  ].join('\n');
  const incomplete = validateVisualEvidence(draft, 'completion');
  expect(incomplete.problems.map(({ code }) => code)).toEqual([
    'PLACEHOLDER_EVIDENCE', 'PLACEHOLDER_EVIDENCE',
  ]);

  const completed = validateVisualEvidence([
    '## Before and after',
    '![Before: prior empty state](https://github.com/user-attachments/assets/before.png)',
    '![After: implemented panel](https://github.com/user-attachments/assets/after.png)',
    '<img src="/evidence/detail.png" alt="After: keyboard focus on the new control">',
  ].join('\n'), 'completion');
  expect(completed.valid).toBe(true);
  expect(completed.entries).toHaveLength(3);

  const invalidTarget = validateVisualEvidence([
    '## Before and after',
    '![Before: previous state](not-an-image)',
    '![After: updated state](still-not-an-image)',
  ].join('\n'), 'completion');
  expect(invalidTarget.problems.map(({ code }) => code)).toEqual([
    'INVALID_TARGET', 'INVALID_TARGET',
  ]);
});

it('handles tabbed list markers, unquoted/single-quoted/self-closing HTML attributes, bare figures, and edge syntax', () => {
  const result = validateVisualEvidence([
    '## Before and after',
    '-\tBefore: value < 2 in old state',
    '<figure><img loading=lazy src = http://example.test/before.png alt = \'Before: old state\' /></figure>',
    '-\tAfter: updated view',
    '<figure><img loading=lazy src = after.png alt = "After: updated state" />',
    '<span title="unclosed',
  ].join('\n'), 'completion');

  expect(result.valid).toBe(true);
  expect(result.entries).toMatchObject([
    { syntax: 'html', label: 'before', target: 'http://example.test/before.png', altText: 'Before: old state' },
    { syntax: 'html', label: 'after', target: 'after.png', altText: 'After: updated state' },
  ]);

  const emptyAltAndBadScheme = validateVisualEvidence([
    '## Before and after',
    'Before: previous settings screen ![](http://example.test/before.png)',
    '![After: updated screen](javascript:alert(1))',
    '<img src="after.png" />',
  ].join('\n'), 'completion');
  expect(emptyAltAndBadScheme.entries[0]).toMatchObject({ label: 'before', altText: '', target: 'http://example.test/before.png' });
  expect(emptyAltAndBadScheme.entries[2]).toMatchObject({ syntax: 'html', altText: '', target: 'after.png' });
  expect(emptyAltAndBadScheme.problems).toContainEqual(expect.objectContaining({ code: 'INVALID_TARGET', entryIndex: 1 }));
});

it('reports unlabeled placeholder messages in both draft and completion modes', () => {
  const body = [
    '## Before and after',
    '![Settings overview](BEFORE_SCREENSHOT_URL)',
    'Capture the settings overview screen.',
    '![After: updated settings](AFTER_SCREENSHOT_URL)',
    'Capture the updated settings screen.',
  ].join('\n');

  const draft = validateVisualEvidence(body, 'draft');
  expect(draft.problems).toContainEqual({
    code: 'PLACEHOLDER_MISMATCH',
    message: 'Screenshot 1 must use the placeholder matching its Before or After label label.',
    entryIndex: 0,
  });

  const completion = validateVisualEvidence(body, 'completion');
  expect(completion.problems).toContainEqual({
    code: 'PLACEHOLDER_EVIDENCE',
    message: 'Each screenshot must be replaced with an attached image before completion.',
    entryIndex: 0,
  });
});

it('appends a valid Before and after bonus section only for frontend items without one and within length limits', () => {
  expect(validateVisualEvidence(defaultVisualEvidenceBonusSection, 'draft').valid).toBe(true);

  // Frontend item with omitted or blank body gets the bonus section without leading blank lines.
  expect(appendVisualEvidenceBonus({ title: 'Add dark mode toggle', labels: [] })).toBe(defaultVisualEvidenceBonusSection);
  expect(appendVisualEvidenceBonus({ title: 'Add dark mode toggle', body: '   ', labels: [] })).toBe(defaultVisualEvidenceBonusSection);

  // Frontend item with existing body appends the bonus section separated by a blank line.
  expect(appendVisualEvidenceBonus({
    title: 'Add dark mode toggle', body: '## Summary\nAdd toggle.', labels: [],
  })).toBe(`## Summary\nAdd toggle.\n\n${defaultVisualEvidenceBonusSection}`);

  // Existing Before and after section (even incomplete) is preserved verbatim without duplication.
  const custom = '## Summary\nAdd toggle.\n\n## Before and after\nOwner notes only.';
  expect(appendVisualEvidenceBonus({ title: 'Add dark mode toggle', body: custom, labels: ['frontend'] })).toBe(custom);

  // Non-frontend items stay untouched (including undefined body and undefined labels).
  expect(appendVisualEvidenceBonus({ title: 'Fix cursor pagination', labels: ['backend'] })).toBeUndefined();
  expect(appendVisualEvidenceBonus({ title: 'Fix cursor pagination' })).toBeUndefined();
  expect(appendVisualEvidenceBonus({
    title: 'Fix cursor pagination', body: '## Summary\nBackend only.', labels: ['backend'],
  })).toBe('## Summary\nBackend only.');

  // Near the max length limit, skip appending rather than exceeding the limit.
  const nearLimit = 'a'.repeat(65_500);
  expect(appendVisualEvidenceBonus({ title: 'Add dark mode toggle', body: nearLimit, labels: ['ui'] })).toBe(nearLimit);
});
