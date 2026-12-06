/**
 * Tolerant JSON parsing for model output.
 *
 * Handles the shapes that actually come back from LLMs:
 *   - markdown fences (```json ... ```)
 *   - prose before/after the payload
 *   - trailing commas
 *   - // and block comments
 *   - single-quoted strings (best effort)
 *
 * Every transformation below is string-aware: characters inside a quoted value are
 * never rewritten, so payloads containing URLs ("https://...") survive untouched.
 */

/** Walk a string and call `fn(char, index, inString)` — used by every cleaner. */
function transformOutsideStrings(input, fn) {
  let output = '';
  let inString = false;
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    const previous = i > 0 ? input[i - 1] : '';
    const isEscaped = previous === '\\' && (() => {
      // Count the run of backslashes before this char to know if it is escaped.
      let count = 0;
      for (let j = i - 1; j >= 0 && input[j] === '\\'; j--) count++;
      return count % 2 === 1;
    })();

    if (char === '"' && !isEscaped) inString = !inString;
    output += fn(char, i, inString, input);
  }
  return output;
}

/** Remove // and block comments that are not inside a string. */
function stripComments(input) {
  let inString = false;
  let output = '';
  for (let i = 0; i < input.length; i++) {
    const char = input[i];

    if (char === '"') {
      // Is this quote escaped?
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && input[j] === '\\'; j--) backslashes++;
      if (backslashes % 2 === 0) inString = !inString;
      output += char;
      continue;
    }

    if (!inString && char === '/' && input[i + 1] === '/') {
      while (i < input.length && input[i] !== '\n') i++;
      output += '\n';
      continue;
    }

    if (!inString && char === '/' && input[i + 1] === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++;
      i++;
      continue;
    }

    output += char;
  }
  return output;
}

/** Remove commas that sit right before a closing brace/bracket, outside strings. */
function stripTrailingCommas(input) {
  let inString = false;
  let output = '';
  for (let i = 0; i < input.length; i++) {
    const char = input[i];

    if (char === '"') {
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && input[j] === '\\'; j--) backslashes++;
      if (backslashes % 2 === 0) inString = !inString;
      output += char;
      continue;
    }

    if (!inString && char === ',') {
      let lookahead = i + 1;
      while (lookahead < input.length && /\s/.test(input[lookahead])) lookahead++;
      if (input[lookahead] === '}' || input[lookahead] === ']') {
        continue; // drop the comma
      }
    }

    output += char;
  }
  return output;
}

/** Extract the first balanced {...} or [...] block, ignoring braces inside strings. */
function extractBalanced(input, startChar, endChar) {
  const startIdx = input.indexOf(startChar);
  if (startIdx === -1) return null;

  let depth = 0;
  let inString = false;

  for (let i = startIdx; i < input.length; i++) {
    const char = input[i];

    if (char === '"') {
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && input[j] === '\\'; j--) backslashes++;
      if (backslashes % 2 === 0) inString = !inString;
      continue;
    }

    if (inString) continue;
    if (char === startChar) depth++;
    else if (char === endChar) {
      depth--;
      if (depth === 0) return input.substring(startIdx, i + 1);
    }
  }
  return null;
}

/**
 * Parse model output into JSON.
 * @returns {any|null} null when nothing parseable is found.
 */
export function robustJSONParse(input) {
  if (!input) return null;
  if (typeof input === 'object') return input;
  if (typeof input !== 'string') return null;

  const text = input.trim();

  // 1. Direct parse.
  try {
    return JSON.parse(text);
  } catch {
    // continue
  }

  // 2. Fenced block.
  const fenced = text.match(/```(?:json|javascript|js)?\s*\n?([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      const cleaned = stripTrailingCommas(stripComments(fenced[1])).trim();
      try {
        return JSON.parse(cleaned);
      } catch {
        // continue
      }
    }
  }

  // 3. First balanced object/array, string-aware cleanup, then parse.
  const firstObj = text.indexOf('{');
  const firstArr = text.indexOf('[');
  const useObject = firstObj !== -1 && (firstArr === -1 || firstObj < firstArr);
  const candidate = useObject
    ? extractBalanced(text, '{', '}') ?? extractBalanced(text, '[', ']')
    : extractBalanced(text, '[', ']') ?? extractBalanced(text, '{', '}');

  if (candidate) {
    const cleaned = stripTrailingCommas(stripComments(candidate)).trim();
    try {
      return JSON.parse(cleaned);
    } catch {
      // continue
    }
  }

  // 4. Last resort: repair single quotes outside strings.
  if (candidate) {
    const withDoubleQuotes = transformOutsideStrings(candidate, (char) => char);
    const repaired = withDoubleQuotes.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1"');
    try {
      return JSON.parse(repaired);
    } catch {
      // continue
    }
  }

  return null;
}

/** Parse and throw a descriptive error — used where silent null would hide a failure. */
export function parseJsonOrThrow(input, context = 'model response') {
  const parsed = robustJSONParse(input);
  if (parsed === null || parsed === undefined) {
    const snippet = String(input ?? '').slice(0, 240).replace(/\s+/g, ' ');
    throw new Error(`Could not parse JSON from ${context}: ${snippet}`);
  }
  return parsed;
}

export { stripComments, stripTrailingCommas, extractBalanced };
