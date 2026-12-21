export type CsvRecord =
  | { ok: true; rowNumber: number; fields: string[] }
  | { ok: false; rowNumber: number; error: string };

/**
 * Parse RFC-4180 CSV content into records, preserving UTF-8 characters (å/ä/ö)
 * and supporting embedded line breaks (\n or \r\n) inside quoted cells.
 * Tracks the 1-based starting line number of each record.
 */
export function parseCsvRecords(content: string): CsvRecord[] {
  const text = content.replace(/^\uFEFF/, "");
  const records: CsvRecord[] = [];

  let i = 0;
  let lineNumber = 1;
  const len = text.length;

  function skipToNextLine(): void {
    while (i < len) {
      const ch = text[i];
      if (ch === "\r") {
        i += text[i + 1] === "\n" ? 2 : 1;
        lineNumber += 1;
        return;
      }
      if (ch === "\n") {
        i += 1;
        lineNumber += 1;
        return;
      }
      i += 1;
    }
  }

  while (i < len) {
    // Skip completely empty/whitespace-only lines between records
    let lookahead = i;
    while (lookahead < len && (text[lookahead] === " " || text[lookahead] === "\t")) {
      lookahead += 1;
    }
    if (lookahead === len) {
      break;
    }
    if (text[lookahead] === "\r" || text[lookahead] === "\n") {
      i = lookahead + (text[lookahead] === "\r" && text[lookahead + 1] === "\n" ? 2 : 1);
      lineNumber += 1;
      continue;
    }

    const rowNumber = lineNumber;
    const fields: string[] = [];
    let current = "";
    let inQuotes = false;
    let recordError: string | undefined;

    while (i < len) {
      const ch = text[i]!;

      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            current += '"';
            i += 2;
            continue;
          }
          inQuotes = false;
          i += 1;
          if (i < len) {
            const next = text[i]!;
            if (next !== "," && next !== "\r" && next !== "\n") {
              recordError = `Unexpected character "${next}" after closing quote`;
              skipToNextLine();
              break;
            }
          }
          continue;
        }

        if (ch === "\r") {
          if (text[i + 1] === "\n") {
            current += "\r\n";
            i += 2;
          } else {
            current += "\r";
            i += 1;
          }
          lineNumber += 1;
          continue;
        }

        if (ch === "\n") {
          current += "\n";
          i += 1;
          lineNumber += 1;
          continue;
        }

        current += ch;
        i += 1;
        continue;
      }

      if (ch === ",") {
        fields.push(current);
        current = "";
        i += 1;
        continue;
      }

      if (ch === '"') {
        if (current.length > 0) {
          recordError = "Unexpected quote inside unquoted field";
          skipToNextLine();
          break;
        }
        inQuotes = true;
        i += 1;
        continue;
      }

      if (ch === "\r") {
        i += text[i + 1] === "\n" ? 2 : 1;
        lineNumber += 1;
        break;
      }

      if (ch === "\n") {
        i += 1;
        lineNumber += 1;
        break;
      }

      current += ch;
      i += 1;
    }

    if (recordError) {
      records.push({ ok: false, rowNumber, error: recordError });
    } else if (inQuotes) {
      records.push({ ok: false, rowNumber, error: "Unclosed quoted field" });
    } else {
      fields.push(current);
      records.push({ ok: true, rowNumber, fields });
    }
  }

  return records;
}

export function formatCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function formatCsvRow(cells: readonly string[]): string {
  return cells.map(formatCsvCell).join(",");
}

export function serializeCsv(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const lines = [formatCsvRow(headers), ...rows.map(formatCsvRow)];
  return `${lines.join("\n")}\n`;
}
