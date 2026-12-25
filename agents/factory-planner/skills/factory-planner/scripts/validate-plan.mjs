#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const LIMITS = {
  maxBlockBytes: 32_768,
  maxSummaryChars: 4_000,
  maxGoalChars: 1_000,
  minNonGoals: 1,
  maxNonGoals: 10,
  maxNonGoalChars: 300,
  maxConstraints: 12,
  maxConstraintChars: 300,
  minRisks: 1,
  maxRisks: 10,
  maxRiskChars: 300,
  maxMitigationChars: 500,
  minPieces: 1,
  maxPieces: 6,
  maxPieceTitleChars: 120,
  maxPieceScopeChars: 2_000,
  minTargetPaths: 1,
  maxTargetPaths: 20,
  minAcceptanceChecks: 1,
  maxAcceptanceChecks: 8,
  maxAcceptanceCheckChars: 300,
  minVerificationSteps: 1,
  maxVerificationSteps: 6,
  maxVerificationChars: 300,
  maxDependsOn: 5,
};

const PIECE_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;

const PLAN_REQUIRED_HEADINGS = ['problem', 'goals', 'non-goals', 'approach', 'risks', 'pieces'];
const PLAN_HEADING_LABELS = {
  problem: '## Problem',
  goals: '## Goals',
  'non-goals': '## Non-goals',
  approach: '## Approach',
  risks: '## Risks',
  pieces: '## Pieces',
};

// Matches adrRequiredHeadingGroups in src/server/slices/runs/instructions/plan-v2.ts 1:1.
const ADR_REQUIRED_HEADING_GROUPS = [
  ['context'],
  ['decision'],
  ['alternatives', 'alternatives considered'],
  ['consequences'],
];
const ADR_GROUP_LABELS = [
  '"## Context"',
  '"## Decision"',
  '"## Alternatives" (or "## Alternatives considered")',
  '"## Consequences"',
];

const ROOT_KEYS = new Set([
  'schemaVersion',
  'issueNumber',
  'summary',
  'goal',
  'nonGoals',
  'constraints',
  'risks',
  'pieces',
]);
const RISK_KEYS = new Set(['risk', 'mitigation']);
const PIECE_KEYS = new Set([
  'id',
  'title',
  'scope',
  'targetPaths',
  'acceptanceChecks',
  'verification',
  'dependsOn',
  'visualEvidenceRequired',
]);

// CommonMark scanner matching src/server/slices/runs/instructions/primitives.ts.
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
      problems: [{ code: 'CLI_USAGE', path: 'cli', message }],
      pieceCount: 0,
      pieceIds: [],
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
        plan: { type: 'string' },
        adr: { type: 'string' },
        issue: { type: 'string' },
        'plan-dir': { type: 'string' },
      },
    });
  } catch (error) {
    usageError(error instanceof Error ? error.message : 'Invalid CLI arguments.');
  }

  const { plan, adr, issue, 'plan-dir': planDirArg } = parsed.values;
  if (!plan || plan.trim().length === 0) {
    usageError('Missing required --plan <file> argument.');
  }
  if (!adr || adr.trim().length === 0) {
    usageError('Missing required --adr <file> argument.');
  }
  if (!issue || !POSITIVE_INT_PATTERN.test(issue)) {
    usageError('Missing or invalid --issue <N> argument (must be a positive integer).');
  }
  const issueNumber = Number(issue);
  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) {
    usageError('Invalid --issue <N> argument (out of safe integer range).');
  }
  if (planDirArg !== undefined && planDirArg.trim().length === 0) {
    usageError('Invalid --plan-dir <dir> argument (must be non-empty).');
  }

  const planDirectory = planDirArg ?? `docs/plans/issue-${issueNumber}`;
  return {
    planPath: resolve(cwd, plan),
    adrPath: resolve(cwd, adr),
    issueNumber,
    planDirectory,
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
  const headings = [];
  const closedFences = [];
  const jsonFences = [];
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
          closedFences.push({ language: activeFence.language, hasContent: activeFence.hasContent });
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
        if (line.trim().length > 0) {
          activeFence.hasContent = true;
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
        const language = info.split(/\s+/)[0].toLowerCase();
        activeFence = {
          char,
          length: marker.length,
          language,
          hasContent: false,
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
            language: info.split(/\s+/)[0].toLowerCase(),
            hasContent: false,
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
    const heading = parseMarkdownHeading(visible);
    if (heading) headings.push(heading);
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

  return { headings, closedFences, jsonFences };
}

function trailingJsonBlock(text, scan) {
  const last = scan.jsonFences.at(-1);
  if (!last || last.contentEnd === null || last.closeEnd === null) return null;
  return {
    json: text.slice(last.contentStart, last.contentEnd).replace(/^\r?\n/, '').replace(/\r?\n$/, ''),
    after: text.slice(last.closeEnd),
  };
}

function normalizeHeading(heading) {
  return heading.replace(/\s+/g, ' ').trim().toLowerCase();
}

function normalizeRepoPath(rawPath) {
  return rawPath.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
}

function isSafeRepoRelativePath(value) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || Array.from(value).length > 300) return false;
  if (value.includes('\\') || /[\x00-\x1f\x7f]/.test(value)) return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return false;
  return !trimmed.split('/').some((segment) => {
    const clean = segment.trim();
    return clean === '.' || clean === '..';
  });
}

function isInsidePlanDirectory(targetPath, planDirectory) {
  const dir = normalizeRepoPath(planDirectory);
  if (dir.length === 0) return false;
  const target = normalizeRepoPath(targetPath);
  return target === dir || target.startsWith(`${dir}/`);
}

function isForbiddenTargetPath(targetPath) {
  const lower = normalizeRepoPath(targetPath).toLowerCase();
  return (
    lower === '.git' ||
    lower.startsWith('.git/') ||
    lower === '.github/workflows' ||
    lower.startsWith('.github/workflows/')
  );
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function charLen(text) {
  return Array.from(text).length;
}

function checkExtraKeys(obj, allowedKeys, basePath, problems) {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      problems.push({
        code: 'PLAN_SCHEMA_INVALID',
        path: `${basePath}.${key}`,
        message: `Unexpected property "${key}".`,
      });
    }
  }
}

function checkNonBlankString(value, maxChars, path, problems) {
  if (typeof value !== 'string' || value.trim().length === 0 || charLen(value) > maxChars) {
    problems.push({
      code: 'PLAN_SCHEMA_INVALID',
      path,
      message: `Must be a non-blank string of at most ${maxChars} characters.`,
    });
    return false;
  }
  return true;
}

function checkStringArray(value, minItems, maxItems, maxItemChars, path, problems) {
  if (!Array.isArray(value)) {
    problems.push({ code: 'PLAN_SCHEMA_INVALID', path, message: 'Must be an array of strings.' });
    return;
  }
  if (value.length < minItems || value.length > maxItems) {
    problems.push({
      code: 'PLAN_SCHEMA_INVALID',
      path,
      message: `Must contain between ${minItems} and ${maxItems} items.`,
    });
  }
  for (let i = 0; i < value.length; i += 1) {
    checkNonBlankString(value[i], maxItemChars, `${path}[${i}]`, problems);
  }
}

function validatePlanV2Schema(parsed, expectedIssueNumber, planDirectory) {
  const problems = [];

  if (!isPlainObject(parsed)) {
    problems.push({ code: 'PLAN_SCHEMA_INVALID', path: '$', message: 'Plan JSON root must be an object.' });
    return { problems, pieceIds: [] };
  }

  checkExtraKeys(parsed, ROOT_KEYS, '$', problems);

  if (parsed.schemaVersion !== 2) {
    problems.push({
      code: 'PLAN_SCHEMA_INVALID',
      path: '$.schemaVersion',
      message: 'schemaVersion must be 2.',
    });
  }

  if (typeof parsed.issueNumber !== 'number' || !Number.isInteger(parsed.issueNumber) || parsed.issueNumber < 1) {
    problems.push({
      code: 'PLAN_SCHEMA_INVALID',
      path: '$.issueNumber',
      message: 'issueNumber must be a positive integer.',
    });
  } else if (parsed.issueNumber !== expectedIssueNumber) {
    problems.push({
      code: 'PLAN_ISSUE_MISMATCH',
      path: '$.issueNumber',
      message: `Expected issueNumber ${expectedIssueNumber}, got ${parsed.issueNumber}.`,
    });
  }

  if (typeof parsed.summary !== 'string') {
    problems.push({ code: 'PLAN_SCHEMA_INVALID', path: '$.summary', message: 'summary must be a string.' });
  } else if (parsed.summary.trim().length === 0) {
    problems.push({ code: 'SUMMARY_MISSING', path: '$.summary', message: 'The plan has no summary.' });
  } else if (charLen(parsed.summary) > LIMITS.maxSummaryChars) {
    problems.push({
      code: 'SUMMARY_TOO_LONG',
      path: '$.summary',
      message: `summary exceeds ${LIMITS.maxSummaryChars} characters.`,
    });
  }

  checkNonBlankString(parsed.goal, LIMITS.maxGoalChars, '$.goal', problems);
  checkStringArray(parsed.nonGoals, LIMITS.minNonGoals, LIMITS.maxNonGoals, LIMITS.maxNonGoalChars, '$.nonGoals', problems);
  checkStringArray(parsed.constraints, 0, LIMITS.maxConstraints, LIMITS.maxConstraintChars, '$.constraints', problems);

  if (!Array.isArray(parsed.risks)) {
    problems.push({ code: 'PLAN_SCHEMA_INVALID', path: '$.risks', message: 'risks must be an array.' });
  } else {
    if (parsed.risks.length < LIMITS.minRisks || parsed.risks.length > LIMITS.maxRisks) {
      problems.push({
        code: 'PLAN_SCHEMA_INVALID',
        path: '$.risks',
        message: `risks must contain between ${LIMITS.minRisks} and ${LIMITS.maxRisks} items.`,
      });
    }
    for (let i = 0; i < parsed.risks.length; i += 1) {
      const entry = parsed.risks[i];
      const base = `$.risks[${i}]`;
      if (!isPlainObject(entry)) {
        problems.push({ code: 'PLAN_SCHEMA_INVALID', path: base, message: 'Risk entry must be an object.' });
        continue;
      }
      checkExtraKeys(entry, RISK_KEYS, base, problems);
      checkNonBlankString(entry.risk, LIMITS.maxRiskChars, `${base}.risk`, problems);
      checkNonBlankString(entry.mitigation, LIMITS.maxMitigationChars, `${base}.mitigation`, problems);
    }
  }

  if (!Array.isArray(parsed.pieces)) {
    problems.push({ code: 'PLAN_SCHEMA_INVALID', path: '$.pieces', message: 'pieces must be an array.' });
    return { problems, pieceIds: [] };
  }

  if (parsed.pieces.length < LIMITS.minPieces || parsed.pieces.length > LIMITS.maxPieces) {
    problems.push({
      code: 'PLAN_PIECE_COUNT',
      path: '$.pieces',
      message: `The plan needs ${LIMITS.minPieces} to ${LIMITS.maxPieces} pieces.`,
    });
  }

  const pieceIds = [];
  const seenIds = new Set();
  let hasIdOrDepSchemaError = false;

  for (let i = 0; i < parsed.pieces.length; i += 1) {
    const piece = parsed.pieces[i];
    const base = `$.pieces[${i}]`;
    if (!isPlainObject(piece)) {
      problems.push({ code: 'PLAN_SCHEMA_INVALID', path: base, message: 'Piece must be an object.' });
      hasIdOrDepSchemaError = true;
      continue;
    }

    checkExtraKeys(piece, PIECE_KEYS, base, problems);

    if (typeof piece.id !== 'string' || !PIECE_ID_PATTERN.test(piece.id)) {
      problems.push({
        code: 'PLAN_SCHEMA_INVALID',
        path: `${base}.id`,
        message: 'Piece id must match /^[a-z][a-z0-9-]{0,31}$/.',
      });
      hasIdOrDepSchemaError = true;
    } else if (seenIds.has(piece.id)) {
      problems.push({
        code: 'PLAN_SCHEMA_INVALID',
        path: `${base}.id`,
        message: 'Duplicate piece id.',
      });
      hasIdOrDepSchemaError = true;
    } else {
      seenIds.add(piece.id);
      pieceIds.push(piece.id);
    }

    checkNonBlankString(piece.title, LIMITS.maxPieceTitleChars, `${base}.title`, problems);
    checkNonBlankString(piece.scope, LIMITS.maxPieceScopeChars, `${base}.scope`, problems);

    if (!Array.isArray(piece.targetPaths)) {
      problems.push({ code: 'PLAN_SCHEMA_INVALID', path: `${base}.targetPaths`, message: 'targetPaths must be an array.' });
    } else {
      if (piece.targetPaths.length < LIMITS.minTargetPaths || piece.targetPaths.length > LIMITS.maxTargetPaths) {
        problems.push({
          code: 'PLAN_SCHEMA_INVALID',
          path: `${base}.targetPaths`,
          message: `targetPaths must contain between ${LIMITS.minTargetPaths} and ${LIMITS.maxTargetPaths} items.`,
        });
      }
      for (let j = 0; j < piece.targetPaths.length; j += 1) {
        const targetPath = piece.targetPaths[j];
        const targetPathLoc = `${base}.targetPaths[${j}]`;
        if (typeof targetPath !== 'string') {
          problems.push({
            code: 'PLAN_SCHEMA_INVALID',
            path: targetPathLoc,
            message: 'Target path must be a string.',
          });
        } else if (!isSafeRepoRelativePath(targetPath)) {
          problems.push({
            code: 'PLAN_TARGET_PATH_INVALID',
            path: targetPathLoc,
            message: 'Target path must be a safe repo-relative path using forward slashes.',
          });
        } else if (isInsidePlanDirectory(targetPath, planDirectory)) {
          problems.push({
            code: 'PLAN_TARGET_PATH_INVALID',
            path: targetPathLoc,
            message: 'Target path must not point inside the plan directory.',
          });
        } else if (isForbiddenTargetPath(targetPath)) {
          problems.push({
            code: 'PLAN_TARGET_PATH_INVALID',
            path: targetPathLoc,
            message: 'Target path must not point inside .git/ or .github/workflows/.',
          });
        }
      }
    }

    checkStringArray(
      piece.acceptanceChecks,
      LIMITS.minAcceptanceChecks,
      LIMITS.maxAcceptanceChecks,
      LIMITS.maxAcceptanceCheckChars,
      `${base}.acceptanceChecks`,
      problems,
    );
    checkStringArray(
      piece.verification,
      LIMITS.minVerificationSteps,
      LIMITS.maxVerificationSteps,
      LIMITS.maxVerificationChars,
      `${base}.verification`,
      problems,
    );

    if (!Array.isArray(piece.dependsOn)) {
      problems.push({ code: 'PLAN_SCHEMA_INVALID', path: `${base}.dependsOn`, message: 'dependsOn must be an array.' });
      hasIdOrDepSchemaError = true;
    } else {
      if (piece.dependsOn.length > LIMITS.maxDependsOn) {
        problems.push({
          code: 'PLAN_SCHEMA_INVALID',
          path: `${base}.dependsOn`,
          message: `dependsOn cannot exceed ${LIMITS.maxDependsOn} items.`,
        });
      }
      for (let j = 0; j < piece.dependsOn.length; j += 1) {
        const dep = piece.dependsOn[j];
        if (typeof dep !== 'string' || !PIECE_ID_PATTERN.test(dep)) {
          problems.push({
            code: 'PLAN_SCHEMA_INVALID',
            path: `${base}.dependsOn[${j}]`,
            message: 'Dependency id must match /^[a-z][a-z0-9-]{0,31}$/.',
          });
          hasIdOrDepSchemaError = true;
        }
      }
    }

    if (typeof piece.visualEvidenceRequired !== 'boolean') {
      problems.push({
        code: 'PLAN_SCHEMA_INVALID',
        path: `${base}.visualEvidenceRequired`,
        message: 'visualEvidenceRequired must be a boolean.',
      });
    }
  }

  // Dependency reference & cycle checks.
  if (!hasIdOrDepSchemaError && parsed.pieces.length > 0) {
    let hasDepRefError = false;
    for (let i = 0; i < parsed.pieces.length; i += 1) {
      const piece = parsed.pieces[i];
      const pieceDeps = new Set();
      for (let j = 0; j < piece.dependsOn.length; j += 1) {
        const dep = piece.dependsOn[j];
        const depLoc = `$.pieces[${i}].dependsOn[${j}]`;
        if (dep === piece.id) {
          problems.push({ code: 'PLAN_DEPENDENCY_INVALID', path: depLoc, message: 'Piece cannot depend on itself.' });
          hasDepRefError = true;
        } else if (!seenIds.has(dep)) {
          problems.push({ code: 'PLAN_DEPENDENCY_INVALID', path: depLoc, message: 'Dependency references an unknown piece id.' });
          hasDepRefError = true;
        } else if (pieceDeps.has(dep)) {
          problems.push({ code: 'PLAN_DEPENDENCY_INVALID', path: depLoc, message: 'Duplicate dependency in dependsOn.' });
          hasDepRefError = true;
        }
        pieceDeps.add(dep);
      }
    }

    if (!hasDepRefError) {
      const settled = new Set();
      for (let pass = 0; pass < parsed.pieces.length; pass += 1) {
        for (const piece of parsed.pieces) {
          if (piece.dependsOn.every((dep) => settled.has(dep))) settled.add(piece.id);
        }
      }
      if (settled.size < parsed.pieces.length) {
        for (let i = 0; i < parsed.pieces.length; i += 1) {
          if (!settled.has(parsed.pieces[i].id)) {
            problems.push({
              code: 'PLAN_CYCLE',
              path: `$.pieces[${i}].dependsOn`,
              message: 'Piece participates in or depends on a dependency cycle.',
            });
          }
        }
      }
    }
  }

  return { problems, pieceIds };
}

function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const { planPath, adrPath, issueNumber, planDirectory } = parseCli(argv, cwd);
  const planText = readOptionalText(planPath);
  const adrText = readOptionalText(adrPath);

  const problems = [];
  const missingPlanFile = planText === null || planText.trim().length === 0;
  const missingAdrFile = adrText === null || adrText.trim().length === 0;

  if (missingPlanFile) {
    problems.push({ code: 'PLAN_FILE_MISSING', path: 'plan.md', message: 'plan.md is missing or empty.' });
  }
  if (missingAdrFile) {
    problems.push({ code: 'ADR_FILE_MISSING', path: 'adr.md', message: 'adr.md is missing or empty.' });
  }

  let planScan = null;
  if (!missingPlanFile) {
    planScan = scanMarkdown(planText);
    const planHeadings = new Set(planScan.headings.filter((h) => h.level === 2).map((h) => normalizeHeading(h.text)));
    for (const heading of PLAN_REQUIRED_HEADINGS) {
      if (!planHeadings.has(heading)) {
        problems.push({
          code: 'PLAN_SECTIONS_MISSING',
          path: 'plan.md',
          message: `Missing required heading "${PLAN_HEADING_LABELS[heading]}".`,
        });
      }
    }
    const hasMermaid = planScan.closedFences.some((fence) => fence.language === 'mermaid' && fence.hasContent);
    if (!hasMermaid) {
      problems.push({
        code: 'MERMAID_DIAGRAM_MISSING',
        path: 'plan.md',
        message: 'Missing non-empty ```mermaid diagram block.',
      });
    }
  }

  if (!missingAdrFile) {
    const adrScan = scanMarkdown(adrText);
    const adrHeadings = new Set(adrScan.headings.filter((h) => h.level === 2).map((h) => normalizeHeading(h.text)));
    for (let i = 0; i < ADR_REQUIRED_HEADING_GROUPS.length; i += 1) {
      const group = ADR_REQUIRED_HEADING_GROUPS[i];
      if (!group.some((heading) => adrHeadings.has(heading))) {
        problems.push({
          code: 'ADR_SECTIONS_MISSING',
          path: 'adr.md',
          message: `Missing required heading ${ADR_GROUP_LABELS[i]}.`,
        });
      }
    }
  }

  let pieceIds = [];
  if (!missingPlanFile && planScan) {
    const block = trailingJsonBlock(planText, planScan);
    if (!block) {
      problems.push({
        code: 'NO_PLAN_BLOCK',
        path: 'plan.md',
        message: 'No closed ```json block found in plan.md.',
      });
    } else if (block.after.trim().length > 0) {
      problems.push({
        code: 'NO_PLAN_BLOCK',
        path: 'plan.md',
        message: 'The ```json block must be the last content in plan.md (only whitespace may follow).',
      });
    } else if (Buffer.byteLength(block.json, 'utf8') > LIMITS.maxBlockBytes) {
      problems.push({
        code: 'PLAN_TOO_LARGE',
        path: '$',
        message: `JSON block exceeds ${LIMITS.maxBlockBytes} UTF-8 bytes.`,
      });
    } else {
      let parsed;
      try {
        parsed = JSON.parse(block.json);
      } catch {
        problems.push({
          code: 'PLAN_JSON_INVALID',
          path: '$',
          message: 'Trailing ```json block is not valid JSON.',
        });
        parsed = undefined;
      }

      if (parsed !== undefined) {
        const schemaResult = validatePlanV2Schema(parsed, issueNumber, planDirectory);
        problems.push(...schemaResult.problems);
        pieceIds = schemaResult.pieceIds;
      }
    }
  }

  if (problems.length > 0) {
    emit({ ok: false, problems, pieceCount: 0, pieceIds: [] }, 1);
  }
  emit({ ok: true, problems: [], pieceCount: pieceIds.length, pieceIds }, 0);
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
