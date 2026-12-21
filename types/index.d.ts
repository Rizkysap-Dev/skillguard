export declare const VERSION: string;

export interface SkillGuardLimits {
  maxFileBytes: number;
  maxDepth: number;
  maxString: number;
  maxArray: number;
  maxObjectKeys: number;
  maxTools: number;
  maxCases: number;
  maxCalls: number;
  maxNodes: number;
}

export declare const LIMITS: SkillGuardLimits;

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface ToolThrowsDefinition {
  message: string;
  code?: string | number;
}

export type ToolMockDefinition =
  | { result: unknown }
  | { throws: ToolThrowsDefinition };

export interface ToolCallRecord {
  tool: string;
  arguments?: Record<string, unknown>;
  result?: unknown;
  error?: ToolThrowsDefinition;
}

export interface ExpectedCall {
  tool: string;
  arguments?: Record<string, unknown>;
  match?: 'exact' | 'subset';
  expectError?: boolean | { message?: string; code?: string | number };
  expectResult?: unknown;
}

export interface FixtureCase {
  name: string;
  description?: string;
  calls: ToolCallRecord[];
  expect?: {
    mode?: 'exact' | 'contains';
    calls?: ExpectedCall[];
    forbid?: string[];
  };
}

export interface SkillGuardFixture {
  version: 1;
  name: string;
  description?: string;
  target?: {
    kind: 'skill' | 'mcp-tool';
    name: string;
    path?: string;
  };
  tools: Record<string, ToolMockDefinition>;
  cases: FixtureCase[];
}

export interface CaseFailure {
  message: string;
}

export interface CaseRunResult {
  name: string;
  status: 'pass' | 'fail';
  failures: CaseFailure[];
}

export interface FixtureRunResult {
  name: string;
  cases: CaseRunResult[];
}

export interface LoadedTrace {
  mode: 'flat' | 'by-case';
  calls?: ToolCallRecord[];
  cases?: Map<string, ToolCallRecord[]>;
  resolveForCase(caseName: string): ToolCallRecord[];
}

export declare class ValidationError extends Error {
  code: 'FIXTURE_INVALID';
  errors: ValidationIssue[];
  constructor(errors: ValidationIssue[]);
}

export declare class FixtureLoadError extends Error {
  code: 'FIXTURE_LOAD_ERROR';
}

export declare class TraceLoadError extends Error {
  code: 'TRACE_LOAD_ERROR';
}

export declare class AdapterError extends Error {
  code: 'SKILL_ADAPTER_ERROR';
}

export declare class McpAdapterError extends Error {
  code: 'MCP_ADAPTER_ERROR';
}

export declare class SkillLintError extends Error {
  code: 'SKILL_LINT_ERROR';
}

export declare class McpAuditError extends Error {
  code: 'MCP_AUDIT_ERROR';
}

export declare class FuzzerError extends Error {
  code: 'FUZZER_ERROR';
}

export declare function validateFixture(value: unknown): ValidationIssue[];
export declare function parseFixtureText(text: string): unknown;
export declare function loadFixtureFile(file: string): unknown;
export declare function runFixtureSource(
  source: SkillGuardFixture,
  options?: {
    onDispatch?: (record: ToolCallRecord) => void;
    trace?: LoadedTrace | null;
  },
): FixtureRunResult;
export declare function compareCalls(
  actual: ToolCallRecord[],
  expected: ExpectedCall[],
  mode?: 'exact' | 'contains',
  options?: { forbid?: string[] },
): CaseFailure[];

export declare function parseTraceText(text: string): LoadedTrace;
export declare function loadTraceFile(filePath: string, cwd?: string): LoadedTrace;

export declare function buildHumanReport(fixtures: unknown[]): string;
export declare function buildJsonReport(fixtures: unknown[]): Record<string, unknown>;
export declare function jsonReportText(fixtures: unknown[]): string;
export declare function exitCodeOf(report: { result: 'pass' | 'fail' | 'invalid' }): 0 | 1 | 2;

export declare function buildTestSarif(fixtures: unknown[]): Record<string, unknown>;
export declare function buildLintSarif(lintReport: unknown): Record<string, unknown>;
export declare function buildMcpAuditSarif(auditReport: unknown): Record<string, unknown>;
export declare function buildFuzzSarif(fuzzReport: unknown): Record<string, unknown>;
export declare function sarifText(sarif: Record<string, unknown>): string;

export declare function estimateTokens(text: string): number;
export declare function lintSkillContent(
  content: string,
  options?: { file?: string; baseDir?: string | null; maxTokens?: number; hardMaxTokens?: number },
): Record<string, unknown>;
export declare function lintSkillPath(
  targetPath: string,
  options?: { cwd?: string; strict?: boolean; maxTokens?: number; hardMaxTokens?: number },
): Record<string, unknown>;
export declare function buildLintHumanReport(report: Record<string, unknown>): string;
export declare function buildLintJsonReport(report: Record<string, unknown>): string;

export declare function auditMcpManifest(
  manifestData: string | Record<string, unknown>,
  options?: {
    file?: string;
    strict?: boolean;
    maxToolTokens?: number;
    maxTotalTokens?: number;
    hardMaxTotalTokens?: number;
  },
): Record<string, unknown>;
export declare function auditMcpManifestFile(
  filePath: string,
  options?: { cwd?: string; strict?: boolean; maxToolTokens?: number; maxTotalTokens?: number },
): Record<string, unknown>;
export declare function buildMcpAuditHumanReport(report: Record<string, unknown>): string;
export declare function buildMcpAuditJsonReport(report: Record<string, unknown>): string;

export declare function parseFrontmatter(markdownText: string): {
  name: string;
  description: string;
  raw: Record<string, string>;
};
export declare function extractToolReferences(markdownText: string): string[];
export declare function generateSkillFixture(options: {
  content: string;
  filePath?: string;
}): SkillGuardFixture;
export declare function initSkillFixture(options: {
  skillPath: string;
  outputPath?: string | null;
  cwd?: string;
}): { outputPath: string; fixture: SkillGuardFixture };

export declare function parseMcpToolsManifest(
  manifestData: string | Record<string, unknown>,
): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
export declare function generateMcpToolFixture(
  toolDef: Record<string, unknown>,
  options?: { filePath?: string },
): SkillGuardFixture;
export declare function generateMcpManifestFixture(
  manifestData: string | Record<string, unknown>,
  options?: { filePath?: string },
): SkillGuardFixture;
export declare function initMcpFixture(options: {
  manifestPath: string;
  outputPath?: string | null;
  cwd?: string;
}): { outputPath: string; fixture: SkillGuardFixture };

export declare function fuzzFixtureSource(
  source: SkillGuardFixture,
  options?: { file?: string; maxCases?: number },
): Record<string, unknown>;
export declare function fuzzTargetFile(
  filePath: string,
  options?: { cwd?: string; maxCases?: number },
): Record<string, unknown>;
export declare function buildFuzzHumanReport(report: Record<string, unknown>): string;
export declare function buildFuzzJsonReport(report: Record<string, unknown>): string;

export declare function mutateNumber(val?: number): number[];
export declare function mutateString(val?: string): string[];
export declare function mutateBoolean(val?: boolean): unknown[];
export declare function mutateArray(arr?: unknown[]): unknown[][];
export declare function mutateObject(
  obj?: Record<string, unknown>,
  options?: { requiredKeys?: string[] },
): Record<string, unknown>[];
export declare function mutateValue(val: unknown, options?: { requiredKeys?: string[] }): unknown[];
export declare function mutateArguments(
  args?: Record<string, unknown>,
  options?: { requiredKeys?: string[] },
): Record<string, unknown>[];

export declare const MCP_TOOLS: ReadonlyArray<Record<string, unknown>>;
export declare function handleMcpMessage(
  msg: Record<string, unknown>,
  options?: { cwd?: string },
): Record<string, unknown> | null;
export declare function startMcpStdioServer(options?: {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  cwd?: string;
}): void;

export declare function isSensitiveKey(key: string): boolean;
export declare function pathIsSensitive(path: string): boolean;
export declare function redactText(text: string): string;
export declare function redactFreeText(text: string): string;
export declare function redactValue<T>(value: T): T;
export declare function safeText(value: unknown): string;
export declare function safeFreeText(value: unknown): string;
export declare function sanitizeText(value: unknown): string;
