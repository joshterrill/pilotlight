export const SECRET_ENV_NAMES = ["LAB_INFERENCE_TOKEN", "HF_TOKEN", "TAVILY_API_KEY", "EXA_API_KEY"] as const;

const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED:private-key]"],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [REDACTED]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED:aws-key-id]"],
  [/((?:aws_secret_access_key|aws_session_token|SecretAccessKey|SessionToken)"?\s*[=:]\s*"?)[A-Za-z0-9/+=]{16,}/gi, "$1[REDACTED]"],
  [/\bhf_[A-Za-z0-9]{20,}\b/g, "[REDACTED:hf-token]"],
  [/\btskey-[A-Za-z0-9-]{10,}/g, "[REDACTED:tailscale-key]"],
];

export function redact(text: string, env: Record<string, string | undefined> = process.env): string {
  let out = text;
  for (const name of SECRET_ENV_NAMES) {
    const value = env[name];
    if (value && value.length >= 8) out = out.replaceAll(value, `[REDACTED:${name}]`);
  }
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}
