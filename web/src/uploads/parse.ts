import * as XLSX from 'xlsx';
import type { UploadEntityConfig } from './config';

export interface ParsedUploadRow {
  rowNumber: number;
  cells: Record<string, string>;
}

export interface ParsedUpload {
  rows: ParsedUploadRow[];
}

export class UploadParseError extends Error {}

const MAX_ROWS = 5_000;
const MAX_BYTES = 8 * 1024 * 1024;

function normalizeHeader(raw: unknown): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** Cell text with leading zeros preserved (formatted value `.w` preferred). */
function cellText(cell: unknown): string {
  if (cell == null) return '';
  if (typeof cell === 'string') return cell.trim();
  if (typeof cell === 'number' || typeof cell === 'boolean') return String(cell).trim();
  const c = cell as { w?: string; v?: unknown };
  if (typeof c.w === 'string') return c.w.trim();
  if (c.v != null) return String(c.v).trim();
  return '';
}

/**
 * Parses an Excel file against an entity config.
 *
 * Robustness rules:
 *  - any sheet whose header row contains every required column is accepted;
 *  - headers are matched case/space/underscore-insensitively against aliases;
 *  - blank rows are skipped (not errors) — a blank required cell still is;
 *  - only cells under mapped columns are kept, extras are ignored;
 *  - formula cells read their cached value; a formula with no cached value
 *    surfaces as blank and is caught by the server-side row validation.
 */
export async function parseUploadFile(
  file: File,
  cfg: UploadEntityConfig,
): Promise<ParsedUpload> {
  const name = file.name.toLowerCase();
  if (!name.endsWith('.xlsx') && !name.endsWith('.xls')) {
    throw new UploadParseError('File must be an Excel workbook (.xlsx or .xls).');
  }
  if (file.size > MAX_BYTES) {
    throw new UploadParseError('File is larger than 8 MB — split it and upload in parts.');
  }

  const buffer = await file.arrayBuffer();
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(new Uint8Array(buffer), { type: 'array', cellDates: true, cellNF: false, cellText: true });
  } catch {
    throw new UploadParseError('Could not read the file — it may be corrupt or not a real Excel workbook.');
  }
  if (!wb.SheetNames.length) {
    throw new UploadParseError('The workbook has no sheets.');
  }

  const requiredKeys = cfg.columns
    .filter(c => c.required && !(cfg.fixedBatchCode && c.key === 'batchCode'))
    .map(c => c.key);
  const aliasToKey = new Map<string, string>();
  for (const col of cfg.columns) {
    aliasToKey.set(normalizeHeader(col.label), col.key);
    for (const alias of col.aliases) aliasToKey.set(normalizeHeader(alias), col.key);
  }

  for (const sheetName of wb.SheetNames) {
    // raw:false returns formatted text (`.w`) — "007" stays "007".
    const matrix = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheetName]!,
      { header: 1, raw: false, defval: '' }) as unknown[][];
    if (!matrix.length) continue;

      // Find the header row: first row within the first 10 that maps every
      // required column. Tolerates title/banner rows above the real header.
      for (let h = 0; h < Math.min(matrix.length, 10); h++) {
        const headerCells = matrix[h] ?? [];
        const colIndexByKey = new Map<string, number>();
        headerCells.forEach((cell, idx) => {
          const key = aliasToKey.get(normalizeHeader(cellText(cell)));
          if (key && !colIndexByKey.has(key)) colIndexByKey.set(key, idx);
        });
        if (!requiredKeys.every(k => colIndexByKey.has(k))) continue;

      const rows: ParsedUploadRow[] = [];
      for (let r = h + 1; r < matrix.length; r++) {
        const line = matrix[r] ?? [];
        const cells: Record<string, string> = {};
        let anyValue = false;
        for (const col of cfg.columns) {
          const idx = colIndexByKey.get(col.key);
          const text = idx == null ? '' : cellText(line[idx]);
          cells[col.key] = text;
          if (text) anyValue = true;
        }
        if (!anyValue) continue; // blank row — skip silently
        if (cfg.fixedBatchCode) cells.batchCode = cfg.fixedBatchCode;
        rows.push({ rowNumber: r + 1, cells });
        if (rows.length > MAX_ROWS) {
          throw new UploadParseError(`File has more than ${MAX_ROWS.toLocaleString()} data rows — split it and upload in parts.`);
        }
      }
      if (rows.length === 0) {
        throw new UploadParseError('No data rows found under the header row.');
      }
      return { rows };
    }
  }

  const missingList = cfg.columns.filter(c => c.required).map(c => c.label).join(', ');
  throw new UploadParseError(
    `No sheet has the required columns. This upload needs: ${missingList}. Use the downloadable template.`,
  );
}

/** Builds the template workbook: an empty "Upload" sheet plus filled "Examples". */
export function downloadTemplate(cfg: UploadEntityConfig): void {
  const header = cfg.columns.map(c => c.label);
  const upload = XLSX.utils.aoa_to_sheet([header]);
  upload['!cols'] = cfg.columns.map(c => ({ wch: c.width }));

  const exampleRow = cfg.columns.map(c => cfg.examples[c.key] ?? '');
  const examples = XLSX.utils.aoa_to_sheet([header, exampleRow]);
  examples['!cols'] = cfg.columns.map(c => ({ wch: c.width }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, upload, 'Upload');
  XLSX.utils.book_append_sheet(wb, examples, 'Examples');
  XLSX.writeFile(wb, `${cfg.entity}-upload-template.xlsx`);
}
