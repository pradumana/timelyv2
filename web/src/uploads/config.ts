import type { UploadBatchRow, UploadEntity, UploadStudentRow, UploadTrainerRow } from '../api/types';

// ─── Entity upload definitions ────────────────────────────────────────────────
// One declarative config drives templates, parsing and the wizard UI for all
// three entities. Aliases absorb renamed columns ("Trainer Code" vs "Employee
// Code", underscores, stray spacing) without failing the whole file.

export type UploadColumnType = 'code' | 'text' | 'date' | 'time' | 'codes';

export interface UploadColumn {
  key: string;
  label: string;
  aliases: string[];
  type: UploadColumnType;
  required: boolean;
  width: number;
}

export interface UploadEntityConfig {
  entity: UploadEntity;
  title: string;
  columns: UploadColumn[];
  /** One example row per column key, rendered on the template's Examples sheet. */
  examples: Record<string, string>;
  /** Builds the typed JSON row the preview/commit endpoints expect. */
  buildRow: (cells: Record<string, string>, rowNumber: number) =>
    UploadTrainerRow | UploadBatchRow | UploadStudentRow;
  /** Fixed batch scope (per-batch student upload) — fills the Batch Code cell. */
  fixedBatchCode?: string;
}

function splitCodes(raw: string): string[] {
  return raw
    .split(/[,;]/)
    .map(s => s.trim())
    .filter(s => s.length > 0);
}

export const trainerUpload: UploadEntityConfig = {
  entity: 'trainers',
  title: 'trainers',
  columns: [
    { key: 'employeeCode', label: 'Employee Code', type: 'code', required: true, width: 18,
      aliases: ['employeeCode', 'employeecode', 'trainercode', 'code', 'employeeno', 'employeeid'] },
    { key: 'fullName', label: 'Full Name', type: 'text', required: true, width: 30,
      aliases: ['fullname', 'name', 'trainername'] },
    { key: 'batchCodes', label: 'Batch Codes (optional, comma-separated)', type: 'codes', required: false, width: 40,
      aliases: ['batchcodes', 'batches', 'batchcode', 'assignedbatches'] },
  ],
  examples: {
    employeeCode: 'TRN-101',
    fullName: 'Ananya Rao',
    batchCodes: 'BT-01, BT-02',
  },
  buildRow: (cells, rowNumber) => ({
    rowNumber,
    employeeCode: cells.employeeCode ?? '',
    fullName: cells.fullName ?? '',
    batchCodes: splitCodes(cells.batchCodes ?? ''),
  }),
};

export const batchUpload: UploadEntityConfig = {
  entity: 'batches',
  title: 'batches',
  columns: [
    { key: 'batchCode', label: 'Batch Code', type: 'code', required: true, width: 14,
      aliases: ['batchcode', 'code', 'batchid'] },
    { key: 'batchName', label: 'Batch Name', type: 'text', required: true, width: 26,
      aliases: ['batchname', 'name'] },
    { key: 'centerCode', label: 'Center Code', type: 'code', required: true, width: 14,
      aliases: ['centercode', 'centrecode', 'center', 'centre'] },
    { key: 'startsOn', label: 'Start Date', type: 'date', required: false, width: 14,
      aliases: ['startdate', 'startsOn', 'startson', 'from'] },
    { key: 'endsOn', label: 'End Date (optional)', type: 'date', required: false, width: 14,
      aliases: ['enddate', 'endsOn', 'endson', 'to'] },
    { key: 'scheduledStartTime', label: 'Daily Session Start (IST, HH:MM)', type: 'time', required: false, width: 16,
      aliases: ['dailysessionstart', 'scheduledstart', 'starttime', 'sessionstart'] },
    { key: 'scheduledEndTime', label: 'Daily Session End (IST, HH:MM)', type: 'time', required: false, width: 16,
      aliases: ['dailysessionend', 'scheduledend', 'endtime', 'sessionend'] },
    { key: 'trainerCodes', label: 'Trainer Codes (optional, comma-separated)', type: 'codes', required: false, width: 34,
      aliases: ['trainercodes', 'trainers', 'trainercode'] },
  ],
  examples: {
    batchCode: 'BT-04',
    batchName: 'Foundation Batch',
    centerCode: 'C1',
    startsOn: '2026-01-05',
    endsOn: '2026-03-31',
    scheduledStartTime: '09:00',
    scheduledEndTime: '17:00',
    trainerCodes: 'TRN-101, TRN-102',
  },
  buildRow: (cells, rowNumber) => ({
    rowNumber,
    batchCode: cells.batchCode ?? '',
    batchName: cells.batchName ?? '',
    centerCode: cells.centerCode ?? '',
    startsOn: cells.startsOn || null,
    endsOn: cells.endsOn || null,
    scheduledStartTime: cells.scheduledStartTime || null,
    scheduledEndTime: cells.scheduledEndTime || null,
    trainerCodes: splitCodes(cells.trainerCodes ?? ''),
  }),
};

export const studentUpload: UploadEntityConfig = {
  entity: 'students',
  title: 'students',
  columns: [
    { key: 'name', label: 'Student Name', type: 'text', required: true, width: 30,
      aliases: ['studentname', 'name', 'fullname'] },
    { key: 'afid', label: 'AFID', type: 'code', required: true, width: 16,
      aliases: ['afid', 'studentcode', 'studentid', 'id'] },
    { key: 'batchCode', label: 'Batch Code', type: 'code', required: true, width: 14,
      aliases: ['batchcode', 'batch', 'batchid'] },
  ],
  examples: {
    name: 'Deepa Nair',
    afid: '00123',
    batchCode: 'BT-01',
  },
  buildRow: (cells, rowNumber) => ({
    rowNumber,
    name: cells.name ?? '',
    afid: cells.afid ?? '',
    batchCode: cells.batchCode ?? '',
  }),
};

export function configFor(entity: UploadEntity): UploadEntityConfig {
  switch (entity) {
    case 'trainers': return trainerUpload;
    case 'batches':  return batchUpload;
    case 'students': return studentUpload;
  }
}

export function configWithBatchScope(entity: UploadEntity, batchCode: string): UploadEntityConfig {
  const cfg = configFor(entity);
  if (entity !== 'students') return cfg;
  return { ...cfg, fixedBatchCode: batchCode };
}
