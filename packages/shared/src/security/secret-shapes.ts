// The one owner of high-confidence credential shapes: tokens whose shape alone identifies them (provider prefixes, AWS key ids,
// JWTs). Logging (logging/redact.ts) and filesystem content policy (filesystem/secret-policy.ts) both apply this list, each with
// its own consequences; neither keeps a second list. A shape added here is redacted by both, and the shared test corpus fails if
// one consumer drifts. Only shapes that rarely occur in ordinary text belong here: no entropy guessing.

const KNOWN_SHAPES: readonly RegExp[] = [
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g, // GitLab
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\bsk-[A-Za-z0-9_-]{20,}\b/g, // OpenAI / Anthropic style
  /\b[spr]k_(?:live|test)_[A-Za-z0-9]{10,}\b/g, // Stripe
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
  /\b(?:(?:sk|pk|rk|ghp|gho|ghs|xox[abp])[-_][A-Za-z0-9_-]{16,})\b/g, // generic provider prefixes, kept from the logging list
];

/** Replaces every known credential shape in `text` with `replacement()`; the callback lets a caller count what it replaced. */
export function replaceSecretShapes(text: string, replacement: () => string): string {
  let out = text;
  for (const shape of KNOWN_SHAPES) out = out.replace(shape, replacement); // replace() with a /g pattern resets lastIndex itself
  return out;
}
