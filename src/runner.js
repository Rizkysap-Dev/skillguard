import { cloneJson } from './json.js';
import { createMockDispatcher } from './dispatcher.js';
import { compareCalls } from './matcher.js';
import { validateFixture } from './schema.js';

export class ValidationError extends Error {
  constructor(errors) {
    super(`fixture failed validation with ${errors.length} error(s)`);
    this.name = 'ValidationError';
    this.code = 'FIXTURE_INVALID';
    this.errors = errors;
  }
}

function recordTraceCall(call, tools, dispatcher) {
  if (Object.hasOwn(tools, call.tool) && call.result === undefined && call.error === undefined) {
    return dispatcher.dispatch(call);
  }
  const record = {
    tool: call.tool,
    arguments: cloneJson(call.arguments === undefined ? {} : call.arguments),
  };
  if (call.error !== undefined) {
    record.error = cloneJson(call.error);
  } else if (call.result !== undefined) {
    record.result = cloneJson(call.result);
  }
  return record;
}

export function runFixtureSource(source, { onDispatch, trace } = {}) {
  const errors = validateFixture(source);
  if (errors.length > 0) throw new ValidationError(errors);

  const cases = source.cases.map((testCase) => {
    const dispatcher = createMockDispatcher(source.tools);
    const recorded = [];
    const traceCalls = trace ? trace.resolveForCase(testCase.name) : null;
    const callsToRun = traceCalls !== null ? traceCalls : testCase.calls;

    for (const call of callsToRun) {
      const record = traceCalls !== null
        ? recordTraceCall(call, source.tools, dispatcher)
        : dispatcher.dispatch(call);
      recorded.push(record);
      if (onDispatch) onDispatch(record);
    }

    const mode = testCase.expect && testCase.expect.mode ? testCase.expect.mode : 'exact';
    const expected = testCase.expect && testCase.expect.calls ? testCase.expect.calls : [];
    const forbid = testCase.expect && testCase.expect.forbid ? testCase.expect.forbid : [];
    const failures = compareCalls(recorded, expected, mode, { forbid });
    return {
      name: testCase.name,
      status: failures.length === 0 ? 'pass' : 'fail',
      failures,
    };
  });

  return { name: source.name, cases };
}
