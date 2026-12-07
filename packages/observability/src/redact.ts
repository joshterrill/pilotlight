/** Mirrors gpu/supervisor/logs.py. */
const PATTERNS: Array<[RegExp, string]> = [
  [/(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]"],
  [/\bhf_[A-Za-z0-9]{16,}\b/g, "[REDACTED_HF_TOKEN]"],
  [/\btskey-[A-Za-z0-9-]{8,}\b/g, "[REDACTED_TS_KEY]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/\b(api[_-]?key|token|secret|password|authorization)("?\s*[:=]\s*"?)[^\s",;]{6,}/gi, "$1$2[REDACTED]"],
];

export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}
