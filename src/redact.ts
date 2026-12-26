/** Masks credentials and CPFs. Runs before anything is printed or stored. */
const MASK = "[REDACTED]";

const RULES: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  [/\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/g, MASK],
  [/\b(?:sk|pk|rk)[-_][\w-]{16,}/g, MASK],
  [/\bAIza[\w-]{30,}/g, MASK],
  [/\b(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-)[\w-]{10,}/g, MASK],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK],
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${MASK}`],
  // Greedy up to the last @ so a password containing @ is masked whole.
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/]+@/gi, `$1${MASK}@`],
  [
    /((?:password|passwd|pwd|senha|secret|token|api[_-]?key|account[_-]?key|access[_-]?key|sharedaccesskey)[\w-]*["'`*]*\s*[:=]\s*["'`*]*)(?!\[REDACTED\])[^\s"'`;,]+/gi,
    `$1${MASK}`,
  ],
  [/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, MASK],
  // Long mixed-case tokens. Hex digests and UUIDs have no uppercase/lowercase mix and stay readable.
  [/\b(?=[\w+-]*[a-z])(?=[\w+-]*[A-Z])(?=[\w+-]*\d)[\w+-]{40,}={0,2}/g, MASK],
];

export function redact(text: string): string {
  return RULES.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), text);
}
