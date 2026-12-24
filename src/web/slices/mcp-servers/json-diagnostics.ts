type JsonDiagnostic = { valid: true } | { valid: false; message: string; line: number; column: number };

function syntaxError(raw: string): SyntaxError | undefined {
  try {
    JSON.parse(raw);
    return undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return error;
  }
}

/** Never show the parser message: some engines include a fragment of the owner's config. */
export function diagnoseJsonSyntax(raw: string): JsonDiagnostic {
  const error = syntaxError(raw);
  if (!error) return { valid: true };
  const message = 'Invalid JSON. Check the value and punctuation here.';
  const location = /line (\d+) column (\d+)(?:\)| of the JSON data)?$/i.exec(error.message);
  if (location) return { valid: false, message, line: Number(location[1]), column: Number(location[2]) };

  const position = /position (\d+)$/.exec(error.message);
  let offset = position ? Number(position[1]) : raw.length;
  // V8 omits the position for unexpected tokens. Find the shortest prefix with that token error.
  if (!position && error.message.startsWith('Unexpected token')) {
    let start = 0;
    while (start < offset) {
      const middle = Math.floor((start + offset) / 2);
      if (syntaxError(raw.slice(0, middle + 1))?.message.startsWith('Unexpected token')) offset = middle;
      else start = middle + 1;
    }
  }
  const lines = raw.slice(0, offset).split(/\r\n?|\n/);
  return { valid: false, message, line: lines.length, column: lines.at(-1)!.length + 1 };
}
