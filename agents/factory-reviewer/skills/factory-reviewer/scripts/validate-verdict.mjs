#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const LIMITS = {
  maxBlockBytes: 32_768,
  minCriteriaChecks: 1,
  maxCriteriaChecks: 8,
  maxEvidenceChars: 400,
  maxFindings: 20,
  maxPathChars: 300,
  maxSummaryChars: 500,
  maxSuggestionChars: 1_000,
};

const PIECE_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const LOWER_SHA_PATTERN = /^[0-9a-f]{40}$/;
const CLI_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;

const ROOT_KEYS = new Set([
  'schemaVersion',
  'pieceId',
  'round',
  'headSha',
  'verdict',
  'criteriaChecks',
  'findings',
]);
const CRITERION_KEYS = new Set(['index', 'status', 'evidence']);
const FINDING_KEYS = new Set(['severity', 'criterionIndex', 'path', 'line', 'summary', 'suggestion']);
const VERDICTS = new Set(['approve', 'changes_requested']);
const CRITERION_STATUSES = new Set(['pass', 'fail']);
const SEVERITIES = new Set(['high', 'medium', 'low']);

// CommonMark scanner matching src/server/instructions/primitives.ts 1:1.
const markdownFenceOpen = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const markdownFenceClose = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const markdownHeadingPrefix = /^ {0,3}(#{1,6})[ \t]+/;
const blockquotePrefix = /^ {0,3}>[ \t]?/;
const listItemPrefix = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/;
const htmlType1Open = /^ {0,3}<(?:pre|script|style|textarea)(?:[\s>]|$)/i;
const htmlType1Close = /<\/(?:pre|script|style|textarea)>/i;
const htmlType2Open = /^ {0,3}<!--/;
const htmlType2Close = /-->/;
const htmlType3Open = /^ {0,3}<\?/;
const htmlType3Close = /\?>/;
const htmlType4Open = /^ {0,3}<![A-Za-z]/;
const htmlType4Close = />/;
const htmlType5Open = /^ {0,3}<!\[CDATA\[/;
const htmlType5Close = /\]\]>/;
const htmlType6Open =
  /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\s/>]|$)/i;
const htmlType7Open =
  /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>)[ \t]*$/;

class CliExit extends Error {
  constructor(payload, exitCode) {
    super('');
    this.payload = payload;
    this.exitCode = exitCode;
  }
}

function emit(result, exitCode) {
  throw new CliExit(result, exitCode);
}

function usageError(message) {
  emit(
    {
      ok: false,
      verdict: null,
      criteriaCount: 0,
      findingCount: 0,
      problems: [{ code: 'CLI_USAGE', path: 'cli', message }],
      warnings: [],
    },
    2,
  );
}

function parseCli(argv, cwd = process.cwd()) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        review: { type: 'string' },
        'piece-id': { type: 'string' },
        round: { type: 'string' },
        'head-sha': { type: 'string' },
        checks: { type: 'string' },
        workspace: { type: 'string' },
      },
    });
  } catch (error) {
    usageError(error instanceof Error ? error.message : 'Invalid CLI arguments.');
  }

  const {
    review,
    'piece-id': pieceId,
    round: roundArg,
    'head-sha': headShaArg,
    checks: checksArg,
    workspace: workspaceArg,
  } = parsed.values;

  if (!review || review.trim().length === 0) {
    usageError('Missing required --review <file> argument.');
  }
  if (!pieceId || !PIECE_ID_PATTERN.test(pieceId)) {
    usageError('Missing or invalid --piece-id <id> argument (must match /^[a-z][a-z0-9-]{0,31}$/).');
  }
  if (!roundArg || !POSITIVE_INT_PATTERN.test(roundArg)) {
    usageError('Missing or invalid --round <R> argument (must be an integer >= 1).');
  }
  const round = Number(roundArg);
  if (!Number.isSafeInteger(round) || round < 1) {
    usageError('Invalid --round <R> argument (out of safe integer range).');
  }
  if (!headShaArg || !CLI_SHA_PATTERN.test(headShaArg)) {
    usageError('Missing or invalid --head-sha <40-hex> argument.');
  }
  if (!checksArg || !POSITIVE_INT_PATTERN.test(checksArg)) {
    usageError('Missing or invalid --checks <count> argument (must be an integer from 1 to 8).');
  }
  const checks = Number(checksArg);
  if (!Number.isInteger(checks) || checks < LIMITS.minCriteriaChecks || checks > LIMITS.maxCriteriaChecks) {
    usageError(`Invalid --checks <count> argument (must be between ${LIMITS.minCriteriaChecks} and ${LIMITS.maxCriteriaChecks}).`);
  }
  if (workspaceArg !== undefined && workspaceArg.trim().length === 0) {
    usageError('Invalid --workspace <dir> argument (must be non-empty).');
  }

  return {
    reviewPath: resolve(cwd, review),
    pieceId,
    round,
    headSha: headShaArg.toLowerCase(),
    checks,
    workspacePath: workspaceArg === undefined ? null : resolve(cwd, workspaceArg),
  };
}

function readOptionalText(filePath) {
  try {
    const raw = readFileSync(filePath, 'utf8');
    return raw.replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

function matchHtmlBlockStart(line) {
  if (htmlType1Open.test(line)) return { endPattern: htmlType1Close, closesSameLine: htmlType1Close.test(line) };
  if (htmlType2Open.test(line)) return { endPattern: htmlType2Close, closesSameLine: htmlType2Close.test(line) };
  if (htmlType3Open.test(line)) return { endPattern: htmlType3Close, closesSameLine: htmlType3Close.test(line) };
  if (htmlType4Open.test(line)) return { endPattern: htmlType4Close, closesSameLine: htmlType4Close.test(line) };
  if (htmlType5Open.test(line)) return { endPattern: htmlType5Close, closesSameLine: htmlType5Close.test(line) };
  if (htmlType6Open.test(line) || htmlType7Open.test(line)) return { endPattern: null, closesSameLine: false };
  return null;
}

function stripInlineHtmlComments(line) {
  if (!line.includes('<!--')) return { visible: line, opensMultilineComment: false };

  const runStartsByLength = new Map();
  for (let i = 0; i < line.length;) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    const start = i;
    while (i < line.length && line[i] === '`') i += 1;
    const len = i - start;
    let bucket = runStartsByLength.get(len);
    if (!bucket) {
      bucket = { positions: [], cursor: 0 };
      runStartsByLength.set(len, bucket);
    }
    bucket.positions.push(start);
  }

  let visible = '';
  let index = 0;
  let opensMultilineComment = false;
  while (index < line.length) {
    if (line[index] === '`') {
      const start = index;
      while (index < line.length && line[index] === '`') index += 1;
      const ticks = index - start;
      const bucket = runStartsByLength.get(ticks);
      while (bucket.cursor < bucket.positions.length && bucket.positions[bucket.cursor] <= start) {
        bucket.cursor += 1;
      }
      if (bucket.cursor < bucket.positions.length) {
        const matchedClose = bucket.positions[bucket.cursor];
        bucket.cursor += 1;
        visible += line.slice(start, matchedClose + ticks);
        index = matchedClose + ticks;
      } else {
        visible += line.slice(start, index);
      }
      continue;
    }
    if (line.startsWith('<!--', index)) {
      const closeIndex = line.indexOf('-->', index + 4);
      if (closeIndex === -1) {
        opensMultilineComment = true;
        break;
      }
      index = closeIndex + 3;
      continue;
    }
    visible += line[index];
    index += 1;
  }
  return { visible, opensMultilineComment };
}

function parseMarkdownHeading(line) {
  const prefix = markdownHeadingPrefix.exec(line);
  if (!prefix) return null;
  let end = line.length;
  while (end > prefix[0].length && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1;
  let hashStart = end;
  while (hashStart > prefix[0].length && line[hashStart - 1] === '#') hashStart -= 1;
  if (hashStart < end) {
    if (hashStart === prefix[0].length) return null;
    if (line[hashStart - 1] === ' ' || line[hashStart - 1] === '\t') {
      end = hashStart;
      while (end > prefix[0].length && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1;
    }
  }
  const text = line.slice(prefix[0].length, end).trim();
  return text.length > 0 ? { level: prefix[1].length, text } : null;
}

function columnWidth(text) {
  let width = 0;
  for (const ch of text) width += ch === '\t' ? 4 - (width % 4) : 1;
  return width;
}

function stripContainerPrefixes(line) {
  let rest = line;
  let containerIndent = 0;
  let quoteDepth = 0;
  let inContainer = false;
  while (true) {
    const bq = blockquotePrefix.exec(rest);
    if (bq) {
      quoteDepth += 1;
      inContainer = true;
      rest = rest.slice(bq[0].length);
      continue;
    }
    const li = listItemPrefix.exec(rest);
    if (li) {
      containerIndent += columnWidth(li[0]);
      inContainer = true;
      rest = rest.slice(li[0].length);
      continue;
    }
    break;
  }
  return { rest, containerIndent, quoteDepth, inContainer };
}

function stripIndentColumns(line, columns) {
  let width = 0;
  let index = 0;
  while (index < line.length && width < columns) {
    const ch = line[index];
    if (ch === ' ') {
      width += 1;
      index += 1;
    } else if (ch === '\t') {
      width += 4 - (width % 4);
      index += 1;
    } else {
      return { ok: false, rest: line };
    }
  }
  return { ok: width >= columns, rest: line.slice(index) };
}

function scanMarkdown(text) {
  const jsonFences = [];
  let hasVisibleProse = false;
  let activeFence = null;
  let activeHtmlBlock = null;

  let offset = 0;
  while (offset <= text.length) {
    const nl = text.indexOf('\n', offset);
    const lineEnd = nl === -1 ? text.length : nl;
    const rawLine = text.slice(offset, lineEnd);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const nextOffset = nl === -1 ? text.length + 1 : nl + 1;

    if (activeFence) {
      if (activeFence.topLevel) {
        const closeMatch = markdownFenceClose.exec(line);
        if (closeMatch && closeMatch[1][0] === activeFence.char && closeMatch[1].length >= activeFence.length) {
          if (activeFence.isJsonFence) {
            jsonFences.push({
              openStart: activeFence.openStart,
              contentStart: activeFence.contentStart,
              contentEnd: offset,
              closeEnd: lineEnd,
            });
          }
          activeFence = null;
          offset = nextOffset;
          continue;
        }
        offset = nextOffset;
        continue;
      }

      let inner = line;
      let quotesLeft = activeFence.quoteDepth;
      let exitedContainer = false;
      while (quotesLeft > 0) {
        const bq = blockquotePrefix.exec(inner);
        if (!bq) {
          exitedContainer = true;
          break;
        }
        inner = inner.slice(bq[0].length);
        quotesLeft -= 1;
      }
      if (!exitedContainer && inner.trim().length > 0 && activeFence.containerIndent > 0) {
        const stripped = stripIndentColumns(inner, activeFence.containerIndent);
        if (!stripped.ok) {
          exitedContainer = true;
        } else {
          inner = stripped.rest;
        }
      }
      if (exitedContainer) {
        activeFence = null;
      } else {
        const closeMatch = markdownFenceClose.exec(inner);
        if (closeMatch && closeMatch[1][0] === activeFence.char && closeMatch[1].length >= activeFence.length) {
          activeFence = null;
          offset = nextOffset;
          continue;
        }
        offset = nextOffset;
        continue;
      }
    }

    if (activeHtmlBlock) {
      if (activeHtmlBlock.endPattern !== null) {
        if (activeHtmlBlock.endPattern.test(line)) activeHtmlBlock = null;
      } else if (line.trim().length === 0) {
        activeHtmlBlock = null;
      }
      offset = nextOffset;
      continue;
    }

    const htmlStart = matchHtmlBlockStart(line);
    if (htmlStart) {
      if (!htmlStart.closesSameLine) activeHtmlBlock = { endPattern: htmlStart.endPattern };
      offset = nextOffset;
      continue;
    }

    const openMatch = markdownFenceOpen.exec(line);
    if (openMatch) {
      const marker = openMatch[1];
      const char = marker[0];
      const info = openMatch[2].trim();
      if (char === '~' || !info.includes('`')) {
        activeFence = {
          char,
          length: marker.length,
          isJsonFence: char === '`' && info === 'json',
          topLevel: true,
          containerIndent: 0,
          quoteDepth: 0,
          openStart: offset,
          contentStart: Math.min(nextOffset, text.length),
        };
        offset = nextOffset;
        continue;
      }
    }

    const container = stripContainerPrefixes(line);
    if (container.inContainer) {
      const nestedOpen = markdownFenceOpen.exec(container.rest);
      if (nestedOpen) {
        const marker = nestedOpen[1];
        const char = marker[0];
        const info = nestedOpen[2].trim();
        if (char === '~' || !info.includes('`')) {
          activeFence = {
            char,
            length: marker.length,
            isJsonFence: false,
            topLevel: false,
            containerIndent: container.containerIndent,
            quoteDepth: container.quoteDepth,
            openStart: offset,
            contentStart: Math.min(nextOffset, text.length),
          };
          offset = nextOffset;
          continue;
        }
      }
    }

    const { visible, opensMultilineComment } = stripInlineHtmlComments(line);
    if (parseMarkdownHeading(visible) || visible.trim().length > 0) {
      hasVisibleProse = true;
    }
    if (opensMultilineComment) activeHtmlBlock = { endPattern: htmlType2Close };
    offset = nextOffset;
  }

  if (activeFence?.isJsonFence) {
    jsonFences.push({
      openStart: activeFence.openStart,
      contentStart: activeFence.contentStart,
      contentEnd: null,
      closeEnd: null,
    });
  }

  return { jsonFences, hasVisibleProse };
}

function trailingJsonBlock(text) {
  const last = scanMarkdown(text).jsonFences.at(-1);
  if (!last || last.contentEnd === null || last.closeEnd === null) return null;
  return {
    before: text.slice(0, last.openStart),
    json: text.slice(last.contentStart, last.contentEnd).replace(/^\r?\n/, '').replace(/\r?\n$/, ''),
    after: text.slice(last.closeEnd),
  };
}

function hasVisibleMarkdownProse(text) {
  return scanMarkdown(text).hasVisibleProse;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function charLen(text) {
  return Array.from(text).length;
}

function isSafeRepoRelativePath(value) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || charLen(value) > LIMITS.maxPathChars) return false;
  if (value.includes('\\') || /[\x00-\x1f\x7f]/.test(value)) return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return false;
  return !trimmed.split('/').some((segment) => {
    const clean = segment.trim();
    return clean === '.' || clean === '..';
  });
}

function checkExtraKeys(obj, allowedKeys, basePath, problems) {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      const safeSegment = /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/.test(key) ? `.${key}` : '["?"]';
      problems.push({
        code: 'VERDICT_SCHEMA_INVALID',
        path: `${basePath}${safeSegment}`,
        message: 'Unexpected property.',
      });
    }
  }
}

function checkNonBlankString(value, maxChars, path, problems) {
  if (typeof value !== 'string' || value.trim().length === 0 || charLen(value) > maxChars) {
    problems.push({
      code: 'VERDICT_SCHEMA_INVALID',
      path,
      message: `Must be a non-blank string of at most ${maxChars} characters.`,
    });
  }
}

function validateVerdictSchema(parsed) {
  const problems = [];

  if (!isPlainObject(parsed)) {
    problems.push({ code: 'VERDICT_SCHEMA_INVALID', path: '$', message: 'Verdict JSON root must be an object.' });
    return problems;
  }

  checkExtraKeys(parsed, ROOT_KEYS, '$', problems);

  if (parsed.schemaVersion !== 2) {
    problems.push({ code: 'VERDICT_SCHEMA_INVALID', path: '$.schemaVersion', message: 'schemaVersion must be 2.' });
  }
  if (typeof parsed.pieceId !== 'string' || !PIECE_ID_PATTERN.test(parsed.pieceId)) {
    problems.push({
      code: 'VERDICT_SCHEMA_INVALID',
      path: '$.pieceId',
      message: 'pieceId must match /^[a-z][a-z0-9-]{0,31}$/.',
    });
  }
  if (typeof parsed.round !== 'number' || !Number.isInteger(parsed.round) || parsed.round < 1) {
    problems.push({ code: 'VERDICT_SCHEMA_INVALID', path: '$.round', message: 'round must be an integer >= 1.' });
  }
  if (typeof parsed.headSha !== 'string' || !LOWER_SHA_PATTERN.test(parsed.headSha)) {
    problems.push({
      code: 'VERDICT_SCHEMA_INVALID',
      path: '$.headSha',
      message: 'headSha must be a 40-character lowercase hex SHA.',
    });
  }
  if (typeof parsed.verdict !== 'string' || !VERDICTS.has(parsed.verdict)) {
    problems.push({
      code: 'VERDICT_SCHEMA_INVALID',
      path: '$.verdict',
      message: 'verdict must be "approve" or "changes_requested".',
    });
  }

  if (!Array.isArray(parsed.criteriaChecks)) {
    problems.push({ code: 'VERDICT_SCHEMA_INVALID', path: '$.criteriaChecks', message: 'criteriaChecks must be an array.' });
  } else {
    if (
      parsed.criteriaChecks.length < LIMITS.minCriteriaChecks ||
      parsed.criteriaChecks.length > LIMITS.maxCriteriaChecks
    ) {
      problems.push({
        code: 'VERDICT_SCHEMA_INVALID',
        path: '$.criteriaChecks',
        message: `criteriaChecks must contain between ${LIMITS.minCriteriaChecks} and ${LIMITS.maxCriteriaChecks} items.`,
      });
    }
    for (let i = 0; i < parsed.criteriaChecks.length; i += 1) {
      const check = parsed.criteriaChecks[i];
      const base = `$.criteriaChecks[${i}]`;
      if (!isPlainObject(check)) {
        problems.push({ code: 'VERDICT_SCHEMA_INVALID', path: base, message: 'Criterion check must be an object.' });
        continue;
      }
      checkExtraKeys(check, CRITERION_KEYS, base, problems);
      if (
        typeof check.index !== 'number' ||
        !Number.isInteger(check.index) ||
        check.index < LIMITS.minCriteriaChecks ||
        check.index > LIMITS.maxCriteriaChecks
      ) {
        problems.push({
          code: 'VERDICT_SCHEMA_INVALID',
          path: `${base}.index`,
          message: `index must be an integer between ${LIMITS.minCriteriaChecks} and ${LIMITS.maxCriteriaChecks}.`,
        });
      }
      if (typeof check.status !== 'string' || !CRITERION_STATUSES.has(check.status)) {
        problems.push({
          code: 'VERDICT_SCHEMA_INVALID',
          path: `${base}.status`,
          message: 'status must be "pass" or "fail".',
        });
      }
      checkNonBlankString(check.evidence, LIMITS.maxEvidenceChars, `${base}.evidence`, problems);
    }
  }

  if (!Array.isArray(parsed.findings)) {
    problems.push({ code: 'VERDICT_SCHEMA_INVALID', path: '$.findings', message: 'findings must be an array.' });
  } else {
    if (parsed.findings.length > LIMITS.maxFindings) {
      problems.push({
        code: 'VERDICT_SCHEMA_INVALID',
        path: '$.findings',
        message: `findings cannot exceed ${LIMITS.maxFindings} items.`,
      });
    }
    for (let i = 0; i < parsed.findings.length; i += 1) {
      const finding = parsed.findings[i];
      const base = `$.findings[${i}]`;
      if (!isPlainObject(finding)) {
        problems.push({ code: 'VERDICT_SCHEMA_INVALID', path: base, message: 'Finding must be an object.' });
        continue;
      }
      checkExtraKeys(finding, FINDING_KEYS, base, problems);
      if (typeof finding.severity !== 'string' || !SEVERITIES.has(finding.severity)) {
        problems.push({
          code: 'VERDICT_SCHEMA_INVALID',
          path: `${base}.severity`,
          message: 'severity must be "high", "medium", or "low".',
        });
      }
      if (
        finding.criterionIndex !== undefined &&
        (typeof finding.criterionIndex !== 'number' || !Number.isInteger(finding.criterionIndex) || finding.criterionIndex < 1)
      ) {
        problems.push({
          code: 'VERDICT_SCHEMA_INVALID',
          path: `${base}.criterionIndex`,
          message: 'criterionIndex must be an integer >= 1.',
        });
      }
      if (!isSafeRepoRelativePath(finding.path)) {
        problems.push({
          code: 'VERDICT_SCHEMA_INVALID',
          path: `${base}.path`,
          message: 'Finding path must be a safe repo-relative path.',
        });
      }
      if (
        finding.line !== undefined &&
        (typeof finding.line !== 'number' || !Number.isInteger(finding.line) || finding.line < 1)
      ) {
        problems.push({
          code: 'VERDICT_SCHEMA_INVALID',
          path: `${base}.line`,
          message: 'line must be an integer >= 1.',
        });
      }
      checkNonBlankString(finding.summary, LIMITS.maxSummaryChars, `${base}.summary`, problems);
      checkNonBlankString(finding.suggestion, LIMITS.maxSuggestionChars, `${base}.suggestion`, problems);
    }
  }

  return problems;
}

function validateLayer3(parsed, expected) {
  const problems = [];

  if (parsed.pieceId !== expected.pieceId) {
    problems.push({
      code: 'VERDICT_PROVENANCE_MISMATCH',
      path: '$.pieceId',
      message: `Expected pieceId "${expected.pieceId}".`,
    });
  }
  if (parsed.round !== expected.round) {
    problems.push({
      code: 'VERDICT_PROVENANCE_MISMATCH',
      path: '$.round',
      message: `Expected round ${expected.round}, got ${parsed.round}.`,
    });
  }
  if (parsed.headSha !== expected.headSha) {
    problems.push({
      code: 'VERDICT_PROVENANCE_MISMATCH',
      path: '$.headSha',
      message: `Expected headSha ${expected.headSha}.`,
    });
  }

  const seenCriteria = new Set();
  for (let i = 0; i < parsed.criteriaChecks.length; i += 1) {
    const check = parsed.criteriaChecks[i];
    if (check.index < 1 || check.index > expected.checks) {
      problems.push({
        code: 'VERDICT_CRITERIA_MISMATCH',
        path: `$.criteriaChecks[${i}].index`,
        message: `Criterion index ${check.index} is outside 1..${expected.checks}.`,
      });
    } else if (seenCriteria.has(check.index)) {
      problems.push({
        code: 'VERDICT_CRITERIA_MISMATCH',
        path: `$.criteriaChecks[${i}].index`,
        message: `Duplicate criterion index ${check.index}.`,
      });
    } else {
      seenCriteria.add(check.index);
    }
  }
  for (let criterion = 1; criterion <= expected.checks; criterion += 1) {
    if (!seenCriteria.has(criterion)) {
      problems.push({
        code: 'VERDICT_CRITERIA_MISMATCH',
        path: '$.criteriaChecks',
        message: `Missing criterion check for index ${criterion}.`,
      });
    }
  }
  for (let i = 0; i < parsed.findings.length; i += 1) {
    const finding = parsed.findings[i];
    if (finding.criterionIndex !== undefined && (finding.criterionIndex < 1 || finding.criterionIndex > expected.checks)) {
      problems.push({
        code: 'VERDICT_CRITERIA_MISMATCH',
        path: `$.findings[${i}].criterionIndex`,
        message: `Finding criterionIndex ${finding.criterionIndex} is outside 1..${expected.checks}.`,
      });
    }
  }

  const hasFailedCriterion = parsed.criteriaChecks.some((check) => check.status === 'fail');
  if (parsed.verdict === 'approve') {
    if (hasFailedCriterion) {
      problems.push({
        code: 'VERDICT_CONSISTENCY_INVALID',
        path: '$.verdict',
        message: 'Cannot approve when one or more criteria checks failed.',
      });
    }
    if (parsed.findings.length > 0) {
      problems.push({
        code: 'VERDICT_CONSISTENCY_INVALID',
        path: '$.findings',
        message: 'Cannot approve with findings; move non-blocking notes to review prose.',
      });
    }
  } else if (parsed.findings.length === 0) {
    problems.push({
      code: 'VERDICT_CONSISTENCY_INVALID',
      path: '$.findings',
      message: 'changes_requested requires at least one finding.',
    });
  } else {
    for (const check of parsed.criteriaChecks) {
      if (check.status === 'fail' && !parsed.findings.some((finding) => finding.criterionIndex === check.index)) {
        problems.push({
          code: 'VERDICT_CONSISTENCY_INVALID',
          path: '$.findings',
          message: `Failed criterion ${check.index} requires a finding with criterionIndex ${check.index}.`,
        });
      }
    }
  }

  return problems;
}

function collectWorkspaceWarnings(parsed, workspacePath) {
  if (!workspacePath) return [];
  const warnings = [];
  for (const finding of parsed.findings) {
    const trimmedPath = finding.path.trim();
    const resolvedPath = resolve(workspacePath, trimmedPath);
    if (!existsSync(resolvedPath)) {
      warnings.push(`Finding path "${trimmedPath}" does not exist in workspace.`);
    }
  }
  return warnings;
}

function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const args = parseCli(argv, cwd);
  const text = readOptionalText(args.reviewPath);

  if (text === null) {
    emit(
      {
        ok: false,
        verdict: null,
        criteriaCount: 0,
        findingCount: 0,
        problems: [{ code: 'REVIEW_FILE_MISSING', path: 'review', message: 'Review file is missing.' }],
        warnings: [],
      },
      1,
    );
  }

  const block = trailingJsonBlock(text);
  if (!block) {
    emit(
      {
        ok: false,
        verdict: null,
        criteriaCount: 0,
        findingCount: 0,
        problems: [{ code: 'NO_VERDICT_BLOCK', path: 'review', message: 'No closed ```json block found in review.' }],
        warnings: [],
      },
      1,
    );
  }

  if (block.after.trim().length > 0) {
    emit(
      {
        ok: false,
        verdict: null,
        criteriaCount: 0,
        findingCount: 0,
        problems: [{
          code: 'NO_VERDICT_BLOCK',
          path: 'review',
          message: 'The ```json block must be the last content in the review (only whitespace may follow).',
        }],
        warnings: [],
      },
      1,
    );
  }

  if (!hasVisibleMarkdownProse(block.before)) {
    emit(
      {
        ok: false,
        verdict: null,
        criteriaCount: 0,
        findingCount: 0,
        problems: [{
          code: 'REVIEW_PROSE_MISSING',
          path: 'review',
          message: 'Review prose is required before the ```json block.',
        }],
        warnings: [],
      },
      1,
    );
  }

  if (Buffer.byteLength(block.json, 'utf8') > LIMITS.maxBlockBytes) {
    emit(
      {
        ok: false,
        verdict: null,
        criteriaCount: 0,
        findingCount: 0,
        problems: [{
          code: 'VERDICT_TOO_LARGE',
          path: '$',
          message: `JSON block exceeds ${LIMITS.maxBlockBytes} UTF-8 bytes.`,
        }],
        warnings: [],
      },
      1,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(block.json);
  } catch {
    emit(
      {
        ok: false,
        verdict: null,
        criteriaCount: 0,
        findingCount: 0,
        problems: [{
          code: 'VERDICT_JSON_INVALID',
          path: '$',
          message: 'Trailing ```json block is not valid JSON.',
        }],
        warnings: [],
      },
      1,
    );
  }

  const schemaProblems = validateVerdictSchema(parsed);
  if (schemaProblems.length > 0) {
    emit(
      {
        ok: false,
        verdict: null,
        criteriaCount: 0,
        findingCount: 0,
        problems: schemaProblems,
        warnings: [],
      },
      1,
    );
  }

  const warnings = collectWorkspaceWarnings(parsed, args.workspacePath);
  const layer3Problems = validateLayer3(parsed, args);
  if (layer3Problems.length > 0) {
    emit(
      {
        ok: false,
        verdict: null,
        criteriaCount: 0,
        findingCount: 0,
        problems: layer3Problems,
        warnings,
      },
      1,
    );
  }

  emit(
    {
      ok: true,
      verdict: parsed.verdict,
      criteriaCount: parsed.criteriaChecks.length,
      findingCount: parsed.findings.length,
      problems: [],
      warnings,
    },
    0,
  );
}

export function runCli(argv, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  try {
    main(argv, cwd);
    return { exitCode: 0, stdout: '', stderr: '' };
  } catch (error) {
    if (error instanceof CliExit) {
      return {
        exitCode: error.exitCode,
        stdout: `${JSON.stringify(error.payload)}\n`,
        stderr: '',
      };
    }
    throw error;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
      return false;
    }
  })();

if (isMain) {
  const result = runCli(process.argv.slice(2));
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.stdout) {
    process.stdout.write(result.stdout, () => {
      process.exit(result.exitCode);
    });
  } else {
    process.exit(result.exitCode);
  }
}
