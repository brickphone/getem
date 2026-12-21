import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type LogLevel = "info" | "warn" | "error";

export interface LoggerOptions {
  logFile?: string;
  secrets?: string[];
  silent?: boolean;
  sink?: (line: string) => void;
}

export interface Logger {
  info(message: string, context?: unknown): void;
  warn(message: string, context?: unknown): void;
  error(message: string, context?: unknown): void;
  redact(text: string): string;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectSecrets(extraSecrets?: readonly string[]): string[] {
  const raw = new Set<string>();

  const envToken = process.env.META_ACCESS_TOKEN?.trim();
  if (envToken) {
    raw.add(envToken);
  }

  if (extraSecrets) {
    for (const secret of extraSecrets) {
      const trimmed = secret.trim();
      if (trimmed) {
        raw.add(trimmed);
      }
    }
  }

  const expanded = new Set<string>();
  for (const secret of raw) {
    expanded.add(secret);
    const encodedOnce = encodeURIComponent(secret);
    if (encodedOnce !== secret) {
      expanded.add(encodedOnce);
    }
    const encodedTwice = encodeURIComponent(encodedOnce);
    if (encodedTwice !== encodedOnce) {
      expanded.add(encodedTwice);
    }
  }

  return Array.from(expanded).sort((a, b) => b.length - a.length);
}

export function redactSecrets(
  input: string,
  extraSecrets?: readonly string[],
): string {
  let output = input;

  // 1. Always strip Meta snapshot URLs completely — URL-encoded (single or double) and raw
  output = output.replace(
    /https?(?:%253A|%3A)(?:%252F|%2F){2}[^\s"'<>&]*facebook\.com(?:%252F|%2F|\/)ads(?:%252F|%2F|\/)archive(?:%252F|%2F|\/)render_ad[^\s"'<>&]*/gi,
    "[REDACTED_META_SNAPSHOT_URL]",
  );
  output = output.replace(
    /https?:\/\/[^\s"'<>]*facebook\.com(?:%252F|%2F|\/)ads(?:%252F|%2F|\/)archive(?:%252F|%2F|\/)render_ad[^\s"'<>]*/gi,
    "[REDACTED_META_SNAPSHOT_URL]",
  );
  output = output.replace(
    /[^\s"'<>&]*facebook\.com(?:%252F|%2F|\/)ads(?:%252F|%2F|\/)archive(?:%252F|%2F|\/)render_ad[^\s"'<>&]*/gi,
    "[REDACTED_META_SNAPSHOT_URL]",
  );

  // 2. Redact any explicit configured secrets (including META_ACCESS_TOKEN)
  for (const secret of collectSecrets(extraSecrets)) {
    output = output.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED]");
  }

  // 3. Redact URL-encoded access_token%3D... / access_token%253D... (even if token is not in .env)
  output = output.replace(
    /(access_token(?:%253D|%3D))(?:(?!(?:%2526|%26|[&\s"'<>])).)+/gi,
    "$1[REDACTED]",
  );

  // 4. Redact raw access_token in query strings, form payloads, or key-value/JSON text
  output = output.replace(
    /([?&]access_token=)[^&\s"'<>]+/gi,
    "$1[REDACTED]",
  );
  output = output.replace(
    /("?access_token"?\s*[:=]\s*"?)([^"\s,&}\]]+)/gi,
    "$1[REDACTED]",
  );

  // 5. Redact Bearer authorization tokens (raw or URL-encoded space)
  output = output.replace(
    /(Bearer(?:\s+|%20))[A-Za-z0-9._~+/=-]+/gi,
    "$1[REDACTED]",
  );

  // 6. Redact Meta Graph API user/app tokens (EAA...)
  output = output.replace(/\bEAA[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_META_TOKEN]");

  return output;
}

function redactValue(
  value: unknown,
  extraSecrets?: readonly string[],
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") {
    return redactSecrets(value, extraSecrets);
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (value instanceof Error) {
    const serialized: Record<string, unknown> = {
      name: redactSecrets(value.name, extraSecrets),
      message: redactSecrets(value.message, extraSecrets),
    };
    if (value.stack) {
      serialized.stack = redactSecrets(value.stack, extraSecrets);
    }
    if ("cause" in value && value.cause !== undefined) {
      serialized.cause = redactValue(value.cause, extraSecrets, seen);
    }
    return serialized;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, extraSecrets, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactValue(v, extraSecrets, seen);
  }
  return out;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const { logFile, secrets, silent = false, sink } = options;

  function emit(level: LogLevel, message: string, context?: unknown): void {
    const timestamp = new Date().toISOString();
    const safeMessage = redactSecrets(message, secrets);

    let line = `[${timestamp}] [${level.toUpperCase()}] ${safeMessage}`;
    if (context !== undefined) {
      const safeContext = redactValue(context, secrets);
      line += ` ${JSON.stringify(safeContext)}`;
    }

    // Final defense-in-depth pass over the entire serialized log line
    const finalLine = redactSecrets(line, secrets);

    if (sink) {
      sink(finalLine);
    }

    if (!silent) {
      if (level === "error") {
        console.error(finalLine);
      } else if (level === "warn") {
        console.warn(finalLine);
      } else {
        console.log(finalLine);
      }
    }

    if (logFile) {
      mkdirSync(dirname(logFile), { recursive: true });
      appendFileSync(logFile, `${finalLine}\n`, "utf8");
    }
  }

  return {
    info: (message, context) => emit("info", message, context),
    warn: (message, context) => emit("warn", message, context),
    error: (message, context) => emit("error", message, context),
    redact: (text) => redactSecrets(text, secrets),
  };
}
