import { execa } from 'execa';
import type { ReviewIssue, ReviewResult, Severity } from '../types/review.js';

const DEFAULT_HERMES_BIN = 'hermes';
const DEFAULT_PROVIDER = 'openai-codex';
const DEFAULT_MODEL = 'gpt-5.5';
const DEFAULT_DIFF_CHAR_LIMIT = 120_000;

interface HermesCodexReviewOptions {
    rulesOnly?: boolean;
    fast?: boolean;
    focus?: string;
    timeoutMs?: number;
    diffCharLimit?: number;
}

interface HermesCodexRawIssue {
    file?: unknown;
    line?: unknown;
    endLine?: unknown;
    severity?: unknown;
    category?: unknown;
    message?: unknown;
    suggestion?: unknown;
    recommendation?: unknown;
    ruleId?: unknown;
    fixable?: unknown;
}

interface HermesCodexRawResult {
    summary?: unknown;
    issues?: unknown;
    filesAnalyzed?: unknown;
}

function coerceSeverity(value: unknown): Severity {
    const normalized = String(value ?? 'warning').toLowerCase();
    if (
        normalized === 'critical' ||
        normalized === 'error' ||
        normalized === 'warning' ||
        normalized === 'info'
    ) {
        return normalized;
    }
    if (normalized === 'high') return 'error';
    if (normalized === 'medium') return 'warning';
    if (normalized === 'low') return 'info';
    return 'warning';
}

function coerceNumber(value: unknown, fallback: number): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function extractJsonObject(text: string): HermesCodexRawResult {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced?.[1] ?? text;

    try {
        return JSON.parse(candidate.trim()) as HermesCodexRawResult;
    } catch {
        const start = candidate.indexOf('{');
        const end = candidate.lastIndexOf('}');
        if (start >= 0 && end > start) {
            return JSON.parse(
                candidate.slice(start, end + 1),
            ) as HermesCodexRawResult;
        }
        throw new Error(
            `Hermes Codex review did not return parseable JSON. Output started with: ${text.slice(0, 500)}`,
        );
    }
}

function normalizeIssue(raw: HermesCodexRawIssue): ReviewIssue {
    return {
        file:
            typeof raw.file === 'string' && raw.file.trim()
                ? raw.file
                : '(repository)',
        line: coerceNumber(raw.line, 1),
        ...(raw.endLine != null
            ? { endLine: coerceNumber(raw.endLine, coerceNumber(raw.line, 1)) }
            : {}),
        severity: coerceSeverity(raw.severity),
        message:
            typeof raw.message === 'string' && raw.message.trim()
                ? raw.message.trim()
                : 'Review finding',
        ...(typeof raw.suggestion === 'string' && raw.suggestion.trim()
            ? { suggestion: raw.suggestion.trim() }
            : {}),
        ...(typeof raw.recommendation === 'string' && raw.recommendation.trim()
            ? { recommendation: raw.recommendation.trim() }
            : {}),
        ...(typeof raw.ruleId === 'string' && raw.ruleId.trim()
            ? { ruleId: raw.ruleId.trim() }
            : {}),
        ...(typeof raw.fixable === 'boolean' ? { fixable: raw.fixable } : {}),
    };
}

function truncateDiff(
    diff: string,
    limit: number,
): { diff: string; truncated: boolean } {
    if (diff.length <= limit) {
        return { diff, truncated: false };
    }
    const head = diff.slice(0, Math.floor(limit * 0.7));
    const tail = diff.slice(diff.length - Math.floor(limit * 0.3));
    return {
        diff: `${head}\n\n[... diff truncated for Hermes Codex local review: ${diff.length - limit} characters omitted ...]\n\n${tail}`,
        truncated: true,
    };
}

function buildPrompt(input: {
    diff: string;
    truncated: boolean;
    options: HermesCodexReviewOptions;
}): string {
    const modeHints = [
        input.options.rulesOnly ? 'rules-only review requested' : undefined,
        input.options.fast ? 'fast review requested' : undefined,
        input.options.focus ? `focus: ${input.options.focus}` : undefined,
        input.truncated
            ? 'diff was truncated; explicitly mention this limitation in the summary if it affects confidence'
            : undefined,
    ]
        .filter(Boolean)
        .join('\n- ');

    return `You are Kody, the Kodus code review engine running locally through Hermes internal Codex.

Review the git diff below for bugs, security issues, maintainability risks, regressions, and code-quality problems. Return ONLY valid JSON with this exact shape:
{
  "summary": "short review summary",
  "filesAnalyzed": 0,
  "issues": [
    {
      "file": "path/to/file.ts",
      "line": 123,
      "endLine": 124,
      "severity": "critical|error|warning|info",
      "message": "what is wrong",
      "suggestion": "specific fix",
      "recommendation": "optional extra guidance",
      "ruleId": "optional rule id",
      "fixable": false
    }
  ]
}

Rules:
- Be concrete. Prefer fewer high-signal issues over noise.
- Use real file paths and line numbers from the diff when possible.
- Do not invent files or APIs.
- If there are no meaningful issues, return an empty issues array and say so in summary.
- No markdown, no prose outside JSON.
${modeHints ? `\nAdditional mode/context:\n- ${modeHints}\n` : ''}

DIFF:
${input.diff}`;
}

class HermesCodexReviewService {
    async analyze(
        diff: string,
        options: HermesCodexReviewOptions = {},
    ): Promise<ReviewResult> {
        const started = Date.now();
        const diffLimit =
            options.diffCharLimit ??
            Number(
                process.env.KODUS_HERMES_CODEX_DIFF_LIMIT ??
                    DEFAULT_DIFF_CHAR_LIMIT,
            );
        const truncated = truncateDiff(diff, diffLimit);
        const prompt = buildPrompt({
            diff: truncated.diff,
            truncated: truncated.truncated,
            options,
        });

        const hermesBin = process.env.KODUS_HERMES_BIN || DEFAULT_HERMES_BIN;
        const provider = process.env.KODUS_HERMES_PROVIDER || DEFAULT_PROVIDER;
        const model = process.env.KODUS_HERMES_MODEL || DEFAULT_MODEL;
        const timeoutMs =
            options.timeoutMs ??
            Number(process.env.KODUS_HERMES_TIMEOUT_MS ?? 10 * 60 * 1000);

        const { stdout } = await execa(
            hermesBin,
            [
                '--oneshot',
                prompt,
                '--provider',
                provider,
                '--model',
                model,
                '--toolsets',
                '',
                '--ignore-rules',
            ],
            {
                timeout: timeoutMs,
                maxBuffer: 10 * 1024 * 1024,
                env: {
                    ...process.env,
                    HERMES_ACCEPT_HOOKS: '1',
                },
            },
        );

        const raw = extractJsonObject(stdout);
        const rawIssues = Array.isArray(raw.issues) ? raw.issues : [];
        const issues = rawIssues.map((issue) =>
            normalizeIssue(issue as HermesCodexRawIssue),
        );

        const filesAnalyzed =
            typeof raw.filesAnalyzed === 'number'
                ? raw.filesAnalyzed
                : new Set(
                      Array.from(
                          diff.matchAll(/^diff --git a\/(.*?) b\//gm),
                      ).map((match) => match[1]),
                  ).size;

        return {
            summary:
                typeof raw.summary === 'string' && raw.summary.trim()
                    ? raw.summary.trim()
                    : `Hermes Codex reviewed ${filesAnalyzed} file(s) and found ${issues.length} issue(s).`,
            issues,
            filesAnalyzed,
            duration: Date.now() - started,
        };
    }
}

export const hermesCodexReviewService = new HermesCodexReviewService();
