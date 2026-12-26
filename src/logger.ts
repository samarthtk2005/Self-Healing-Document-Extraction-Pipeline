type LogFields = Record<string, unknown>;

const sensitiveKeyPattern =
  /api[_-]?key|authorization|access[_-]?token|secret|password|^key$/i;
const sensitiveValuePatterns = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /((?:api[_-]?key|access[_-]?token|secret|password|key)=)[^&\s]+/gi,
];

export function redactSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    return sensitiveValuePatterns.reduce(
      (redacted, pattern) => redacted.replace(pattern, "$1[REDACTED]"),
      value.replace(sensitiveValuePatterns[0]!, "Bearer [REDACTED]"),
    );
  }
  if (Array.isArray(value)) {
    return value.map(redactSecrets);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        sensitiveKeyPattern.test(key) ? "[REDACTED]" : redactSecrets(item),
      ]),
    );
  }
  return value;
}

function write(level: "info" | "warn" | "error", message: string, fields: LogFields): void {
  const record = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...redactSecrets(fields) as LogFields,
  };
  const line = JSON.stringify(record);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export const logger = {
  info: (message: string, fields: LogFields = {}) => write("info", message, fields),
  warn: (message: string, fields: LogFields = {}) => write("warn", message, fields),
  error: (message: string, fields: LogFields = {}) => write("error", message, fields),
};
