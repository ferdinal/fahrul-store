import * as XLSX from 'xlsx';

export interface ProductImportRow {
  version: string;
  body: string;
  rowNumber: number;
  processCodes: string[];
  workflow: Array<{
    processCode: string;
    sequence: number;
  }>;
}

export function parseProductExcel(buffer: Buffer): ProductImportRow[] {
  const workbook = XLSX.read(buffer, {
    type: 'buffer',
  });

  const firstSheetName = workbook.SheetNames[0];

  if (!firstSheetName) {
    throw new Error('Excel tidak memiliki worksheet');
  }

  const worksheet = workbook.Sheets[firstSheetName];

  if (!worksheet) {
    throw new Error('Worksheet tidak ditemukan');
  }

  const matrix = XLSX.utils.sheet_to_json<unknown[]>(worksheet, {
    header: 1,
    defval: '',
  });

  const headers = (matrix[0] ?? []).map((value) =>
    String(value ?? '').trim().toUpperCase(),
  );
  const versionIndex = Math.max(headers.indexOf('VERSION'), headers.indexOf('VERSI'));
  const bodyIndex = headers.indexOf('BODY');
  const ignoredHeaders = new Set([
    'PRODUCT',
    'NAME',
    'VERSION',
    'VERSI',
    'BODY',
    'STATUS',
  ]);
  const processColumns = headers
    .map((code, index) => ({ code, index }))
    .filter(({ code }) => code && !ignoredHeaders.has(code));

  if (versionIndex < 0) {
    throw new Error('Kolom VERSION wajib tersedia.');
  }

  if (processColumns.length === 0) {
    throw new Error('Kolom proses workflow tidak ditemukan.');
  }

  return matrix.slice(1).flatMap((cells, index) => {
    const version = String(cells[versionIndex] ?? '').trim();
    const body = String(bodyIndex < 0 ? '' : cells[bodyIndex] ?? '').trim();

    if (!version && !body && cells.every((value) => !String(value ?? '').trim())) {
      return [];
    }

    const workflow: ProductImportRow['workflow'] = [];

    for (const { code, index: columnIndex } of processColumns) {
      const rawSequence = cells[columnIndex];

      if (rawSequence === '' || rawSequence === null || rawSequence === undefined) {
        continue;
      }

      const sequence = Number(rawSequence);

      if (!Number.isInteger(sequence) || sequence < 1) {
        throw new Error(
          `Baris ${index + 2}, kolom ${code}: urutan proses harus angka bulat positif.`,
        );
      }

      workflow.push({ processCode: code, sequence });
    }

    return {
      version,
      body,
      rowNumber: index + 2,
      processCodes: processColumns.map(({ code }) => code),
      workflow,
    };
  });
}
