import * as XLSX from 'xlsx';

export interface ProductImportRow {
  version: string;
  body: string;
  rowNumber: number;
  processCodes: string[];
  workflowDefined: boolean;
  workflow: Array<{
    processCode: string;
    sequence: number;
  }>;
}

function parseProductWorksheet(worksheet: XLSX.WorkSheet): ProductImportRow[] {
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
      workflowDefined: workflow.length > 0,
      workflow,
    };
  });
}

function productKey(row: Pick<ProductImportRow, 'version' | 'body'>) {
  return `${row.version.trim().toUpperCase()}::${row.body.trim().toUpperCase()}`;
}

export function parseProductExcel(buffer: Buffer): ProductImportRow[] {
  const workbook = XLSX.read(buffer, {
    type: 'buffer',
  });

  const productSheetName = workbook.SheetNames.find(
    (name) => name.trim().toUpperCase() === 'PRODUCTS',
  ) ?? workbook.SheetNames[0];
  if (!productSheetName) {
    throw new Error('Excel tidak memiliki worksheet');
  }

  const productWorksheet = workbook.Sheets[productSheetName];
  if (!productWorksheet) {
    throw new Error('Worksheet produk tidak ditemukan');
  }

  const productRows = parseProductWorksheet(productWorksheet);
  const workflowSheetName = workbook.SheetNames.find(
    (name) => name.trim().toUpperCase() === 'WORKFLOW',
  );
  if (!workflowSheetName || workflowSheetName === productSheetName) {
    return productRows;
  }

  const workflowWorksheet = workbook.Sheets[workflowSheetName];
  if (!workflowWorksheet) {
    return productRows;
  }

  const workflowRows = parseProductWorksheet(workflowWorksheet);
  const productRowsByKey = new Map<string, ProductImportRow>();
  for (const row of productRows) {
    productRowsByKey.set(productKey(row), row);
  }

  for (const workflowRow of workflowRows) {
    const matchingProduct = productRowsByKey.get(productKey(workflowRow));
    if (matchingProduct) {
      matchingProduct.workflow = workflowRow.workflow;
      matchingProduct.processCodes = workflowRow.processCodes;
      matchingProduct.workflowDefined = workflowRow.workflowDefined;
      continue;
    }

    // Workflow sheet juga memuat produk yang tidak tercantum di tab Products.
    // Tetap import sebagai product agar workflow memiliki product untuk ditautkan.
    productRows.push(workflowRow);
    productRowsByKey.set(productKey(workflowRow), workflowRow);
  }

  return productRows;
}
