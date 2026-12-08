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
export declare function parseProductExcel(buffer: Buffer): ProductImportRow[];
//# sourceMappingURL=product-excel.d.ts.map