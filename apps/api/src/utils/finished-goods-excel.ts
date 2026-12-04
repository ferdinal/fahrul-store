import * as XLSX from 'xlsx';

export interface FinishedGoodsImportRow {
  rowNumber: number;
  productName: string;
  version: string;
  body: string;
  stock: number;
  allocated: number;
  available: number;
}

export function parseFinishedGoodsExcel(buffer: Buffer): FinishedGoodsImportRow[] {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) throw new Error('Excel tidak memiliki worksheet.');

  const worksheet = workbook.Sheets[firstSheetName];
  if (!worksheet) throw new Error('Worksheet tidak ditemukan.');

  const matrix = XLSX.utils.sheet_to_json<unknown[]>(worksheet, {
    header: 1,
    defval: '',
  });
  const headers = (matrix[0] ?? []).map((value) =>
    String(value ?? '').trim().toUpperCase(),
  );
  const indexes = {
    product: headers.indexOf('PRODUCT'),
    version: headers.indexOf('VERSION'),
    body: headers.indexOf('BODY'),
    stock: headers.indexOf('STOCK'),
    allocated: headers.indexOf('ALLOCATED'),
    available: headers.indexOf('AVAILABLE'),
  };

  const missingHeaders = Object.entries(indexes)
    .filter(([key, index]) => key !== 'product' && index < 0)
    .map(([key]) => key.toUpperCase());
  if (missingHeaders.length) {
    throw new Error(`Kolom wajib tidak ditemukan: ${missingHeaders.join(', ')}.`);
  }

  const rows: FinishedGoodsImportRow[] = [];
  for (const [index, cells] of matrix.slice(1).entries()) {
    if (cells.every((value) => !String(value ?? '').trim())) continue;

    const version = String(cells[indexes.version] ?? '').trim().toUpperCase();
    const body = String(cells[indexes.body] ?? '').trim().toUpperCase();
    const productName = String(cells[indexes.product] ?? '').trim().toUpperCase();

    const parseQuantity = (column: number, label: string): number => {
      const rawValue = cells[column];
      if (rawValue === '' || rawValue === null || rawValue === undefined) {
        throw new Error(`Baris ${index + 2}: ${label} wajib diisi.`);
      }
      const value = Number(rawValue);
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error(
          `Baris ${index + 2}: ${label} harus bilangan bulat minimal 0.`,
        );
      }
      return value;
    };

    if (!version) {
      throw new Error(`Baris ${index + 2}: VERSION wajib diisi.`);
    }

    const stock = parseQuantity(indexes.stock, 'STOCK');
    const allocated = parseQuantity(indexes.allocated, 'ALLOCATED');
    const available = parseQuantity(indexes.available, 'AVAILABLE');

    if (allocated > stock || available !== stock - allocated) {
      throw new Error(
        `Baris ${index + 2}: AVAILABLE harus sama dengan STOCK dikurangi ALLOCATED.`,
      );
    }

    rows.push({
      rowNumber: index + 2,
      productName,
      version,
      body,
      stock,
      allocated,
      available,
    });
  }

  return rows;
}
