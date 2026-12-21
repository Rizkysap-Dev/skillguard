import { deepEqual, isPlainObject, stableStringify } from './json.js';
import { pathIsSensitive, redactText, redactValue } from './redact.js';

function formatValue(value, path) {
  if (value === undefined) return '<missing>';
  if (pathIsSensitive(path)) return '[REDACTED]';
  let text;
  try {
    text = stableStringify(redactValue(value));
  } catch {
    text = '<unprintable>';
  }
  if (text.length > 120) text = `${text.slice(0, 117)}...`;
  return text;
}

function formatName(name) {
  return stableStringify(redactText(name));
}

function findDifference(expected, actual, path) {
  if (deepEqual(expected, actual)) return null;
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) return { path, expected, actual };
    for (let index = 0; index < expected.length; index += 1) {
      const found = findDifference(expected[index], actual[index], `${path}[${index}]`);
      if (found) return found;
    }
    return { path, expected, actual };
  }
  if (isPlainObject(expected) && isPlainObject(actual)) {
    for (const key of Object.keys(expected)) {
      if (!Object.hasOwn(actual, key)) {
        return { path: `${path}.${key}`, expected: expected[key], actual: undefined };
      }
      const found = findDifference(expected[key], actual[key], `${path}.${key}`);
      if (found) return found;
    }
    for (const key of Object.keys(actual)) {
      if (!Object.hasOwn(expected, key)) {
        return { path: `${path}.${key}`, expected: undefined, actual: actual[key] };
      }
    }
    return { path, expected, actual };
  }
  return { path, expected, actual };
}

function findSubsetDifference(expected, actual, path) {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) {
      return { path, expected, actual };
    }
    for (let index = 0; index < expected.length; index += 1) {
      const found = findSubsetDifference(expected[index], actual[index], `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (isPlainObject(expected)) {
    if (!isPlainObject(actual)) return { path, expected, actual };
    for (const key of Object.keys(expected)) {
      if (!Object.hasOwn(actual, key)) {
        return { path: `${path}.${key}`, expected: expected[key], actual: undefined };
      }
      const found = findSubsetDifference(expected[key], actual[key], `${path}.${key}`);
      if (found) return found;
    }
    return null;
  }
  return deepEqual(expected, actual) ? null : { path, expected, actual };
}

function diffExpectedError(expectError, actual) {
  if (expectError === undefined) return null;
  if (expectError === false) {
    if (actual.error) {
      return { path: 'error', expected: '<none>', actual: actual.error };
    }
    return null;
  }
  if (!actual.error) {
    return { path: 'error', expected: expectError === true ? '<error>' : expectError, actual: undefined };
  }
  if (expectError === true) return null;
  if (expectError.code !== undefined && actual.error.code !== expectError.code) {
    return { path: 'error.code', expected: expectError.code, actual: actual.error.code };
  }
  if (
    expectError.message !== undefined &&
    !String(actual.error.message || '').includes(expectError.message)
  ) {
    return { path: 'error.message', expected: expectError.message, actual: actual.error.message };
  }
  return null;
}

function diffOne(expected, actual) {
  if (expected.tool !== actual.tool) {
    return {
      path: 'tool',
      expected: expected.tool,
      actual: actual.tool,
    };
  }
  if (expected.arguments !== undefined) {
    const subset = expected.match === 'subset';
    const argDiff = subset
      ? findSubsetDifference(expected.arguments, actual.arguments, 'arguments')
      : findDifference(expected.arguments, actual.arguments, 'arguments');
    if (argDiff) return argDiff;
  }
  const errDiff = diffExpectedError(expected.expectError, actual);
  if (errDiff) return errDiff;
  if (expected.expectResult !== undefined) {
    if (actual.error) {
      return { path: 'result', expected: expected.expectResult, actual: actual.error };
    }
    const subset = expected.match === 'subset';
    const resDiff = subset
      ? findSubsetDifference(expected.expectResult, actual.result, 'result')
      : findDifference(expected.expectResult, actual.result, 'result');
    if (resDiff) return resDiff;
  }
  return null;
}

function describeDiff(diff) {
  return `${diff.path}: expected ${formatValue(diff.expected, diff.path)}, got ${formatValue(diff.actual, diff.path)}`;
}

function compareOne(expected, actual, callNumber) {
  const diff = diffOne(expected, actual);
  if (!diff) return [];
  return [{ message: `call ${callNumber} ${describeDiff(diff)}` }];
}

function matches(expected, actual) {
  return diffOne(expected, actual) === null;
}

export function compareCalls(actual, expected, mode, { forbid = [] } = {}) {
  const failures = [];

  if (Array.isArray(forbid) && forbid.length > 0) {
    const forbiddenSet = new Set(forbid);
    for (let index = 0; index < actual.length; index += 1) {
      if (forbiddenSet.has(actual[index].tool)) {
        failures.push({
          message: `call ${index + 1}: forbidden tool ${formatName(actual[index].tool)} was invoked`,
        });
      }
    }
  }

  if (mode === 'contains') {
    let start = 0;
    for (let index = 0; index < expected.length; index += 1) {
      let found = -1;
      let nearest = null;
      for (let cursor = start; cursor < actual.length; cursor += 1) {
        const diff = diffOne(expected[index], actual[cursor]);
        if (diff === null) {
          found = cursor;
          break;
        }
        if (nearest === null && actual[cursor].tool === expected[index].tool) {
          nearest = { callNumber: cursor + 1, diff };
        }
      }
      if (found === -1) {
        const detail = nearest
          ? ` (closest call ${nearest.callNumber} differed at ${describeDiff(nearest.diff)})`
          : '';
        failures.push({
          message: `missing expected call ${index + 1} (${formatName(expected[index].tool)})${detail}`,
        });
      } else {
        start = found + 1;
      }
    }
    return failures;
  }

  const total = Math.max(actual.length, expected.length);
  for (let index = 0; index < total; index += 1) {
    if (index >= actual.length) {
      failures.push({
        message: `call ${index + 1}: missing expected call ${formatName(expected[index].tool)}`,
      });
    } else if (index >= expected.length) {
      failures.push({
        message: `call ${index + 1}: unexpected call ${formatName(actual[index].tool)}`,
      });
    } else {
      failures.push(...compareOne(expected[index], actual[index], index + 1));
    }
  }
  return failures;
}
