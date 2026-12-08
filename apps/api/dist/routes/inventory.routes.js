import mongoose from 'mongoose';
import { Router } from 'express';
import multer from 'multer';
import { FinishedGoodsInventoryModel, ProductModel, StockMovementModel, } from '@fahrul-store/database';
import { authenticate, requireAdmin } from '../middlewares/auth.middleware.js';
import { parseFinishedGoodsExcel } from '../utils/finished-goods-excel.js';
const router = Router();
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
});
router.use(authenticate, requireAdmin);
/**
 * GET /api/inventory
 * Menampilkan seluruh finished goods inventory.
 */
router.get('/', async (_req, res) => {
    try {
        const inventory = await FinishedGoodsInventoryModel.find()
            .populate('product', 'name version body')
            .sort({ updatedAt: -1 });
        return res.json({ success: true, data: inventory });
    }
    catch (error) {
        console.error('GET /api/inventory error:', error);
        return res.status(500).json({
            success: false,
            message: 'Gagal mengambil inventory.',
        });
    }
});
/**
 * POST /api/inventory/import
 * One-time/manual migration import. Updates balances to the file's values and
 * records only the physical stock delta as a stock movement.
 */
router.post('/import', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: 'File Excel wajib diupload dengan field "file".',
            });
        }
        const fileName = req.file.originalname.toLowerCase();
        if (!fileName.endsWith('.xlsx') && !fileName.endsWith('.xls')) {
            return res.status(400).json({
                success: false,
                message: 'File harus berformat .xlsx atau .xls.',
            });
        }
        const rows = parseFinishedGoodsExcel(req.file.buffer);
        if (rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'Excel tidak memiliki baris data inventory.',
            });
        }
        const products = await ProductModel.find()
            .select('_id name version body')
            .lean();
        const productByKey = new Map();
        const duplicateKeys = new Set();
        for (const product of products) {
            const key = `${product.version.trim().toUpperCase()}::${(product.body ?? '').trim().toUpperCase()}`;
            if (productByKey.has(key))
                duplicateKeys.add(key);
            else
                productByKey.set(key, product);
        }
        const seenRows = new Set();
        const errors = [];
        const resolvedRows = [];
        for (const row of rows) {
            const key = `${row.version}::${row.body}`;
            if (seenRows.has(key)) {
                errors.push({
                    rowNumber: row.rowNumber,
                    message: 'Product muncul lebih dari sekali di file.',
                });
                continue;
            }
            seenRows.add(key);
            if (duplicateKeys.has(key)) {
                errors.push({
                    rowNumber: row.rowNumber,
                    message: `Product ${row.version} ${row.body} memiliki lebih dari satu record master.`,
                });
                continue;
            }
            const product = productByKey.get(key);
            if (!product) {
                errors.push({
                    rowNumber: row.rowNumber,
                    message: `Product ${row.version} ${row.body} belum ada di master product.`,
                });
                continue;
            }
            resolvedRows.push({
                rowNumber: row.rowNumber,
                product,
                stock: row.stock,
                allocated: row.allocated,
                available: row.available,
            });
        }
        if (errors.length > 0) {
            return res.status(400).json({
                success: false,
                message: 'Import dibatalkan; perbaiki data yang bermasalah lalu coba lagi.',
                data: { total: rows.length, imported: 0, errors },
            });
        }
        const importId = new mongoose.Types.ObjectId();
        let movementsCreated = 0;
        let skippedAlreadyImported = 0;
        let imported = 0;
        const transactionErrors = [];
        // Keep each transaction short. Large inventory sheets can contain over
        // 1,000 products, which can exceed MongoDB's transaction lifetime when
        // processed as one transaction.
        const batchSize = 25;
        for (let start = 0; start < resolvedRows.length; start += batchSize) {
            const batch = resolvedRows.slice(start, start + batchSize);
            const session = await mongoose.startSession();
            let batchImported = 0;
            let batchSkipped = 0;
            let batchMovementsCreated = 0;
            try {
                await session.withTransaction(async () => {
                    // withTransaction can retry its callback, so reset these counters
                    // every time the callback starts.
                    batchImported = 0;
                    batchSkipped = 0;
                    batchMovementsCreated = 0;
                    for (const row of batch) {
                        const previousInitialStockMovement = await StockMovementModel.exists({
                            referenceType: 'stock_import',
                            referenceItemId: row.product._id,
                        }).session(session);
                        if (previousInitialStockMovement) {
                            batchSkipped += 1;
                            continue;
                        }
                        await FinishedGoodsInventoryModel.findOneAndUpdate({ product: row.product._id }, {
                            $set: {
                                quantity: row.stock,
                                allocatedQuantity: row.allocated,
                            },
                        }, { new: true, upsert: true, session, setDefaultsOnInsert: true });
                        await StockMovementModel.create([
                            {
                                product: row.product._id,
                                type: 'IN',
                                quantity: row.stock,
                                referenceType: 'stock_import',
                                referenceId: importId,
                                referenceItemId: row.product._id,
                                idempotencyKey: `stock-import-initial:${String(row.product._id)}`,
                            },
                        ], { session });
                        batchMovementsCreated += 1;
                        batchImported += 1;
                    }
                });
                imported += batchImported;
                skippedAlreadyImported += batchSkipped;
                movementsCreated += batchMovementsCreated;
            }
            catch (error) {
                const lastRow = batch[batch.length - 1];
                console.error(`POST /api/inventory/import transaction failed for rows ${batch[0]?.rowNumber}-${lastRow?.rowNumber}:`, error);
                for (const row of batch) {
                    transactionErrors.push({
                        rowNumber: row.rowNumber,
                        message: error instanceof Error
                            ? error.message
                            : 'Transaksi database gagal.',
                    });
                }
            }
            finally {
                await session.endSession();
            }
        }
        return res.status(transactionErrors.length > 0 ? 207 : 200).json({
            success: transactionErrors.length === 0,
            message: transactionErrors.length > 0
                ? 'Import selesai sebagian. Baris yang gagal dapat dicoba ulang; baris yang sudah berhasil akan dilewati otomatis.'
                : 'Finished goods inventory berhasil dimigrasikan.',
            data: {
                importId: importId.toString(),
                total: rows.length,
                imported,
                skippedAlreadyImported,
                movementsCreated,
                errors: transactionErrors,
            },
        });
    }
    catch (error) {
        console.error('POST /api/inventory/import error:', error);
        return res.status(400).json({
            success: false,
            message: error instanceof Error
                ? error.message
                : 'Gagal mengimport finished goods inventory.',
        });
    }
});
/**
 * POST /api/inventory/transfer
 * Memindahkan stok dari satu produk ke produk lain.
 * Membutuhkan MongoDB replica set (MongoDB Atlas mendukung transaksi).
 */
router.post('/transfer', async (req, res) => {
    const { sourceProductId, destinationProductId, quantity } = req.body ?? {};
    if (!mongoose.isValidObjectId(sourceProductId) ||
        !mongoose.isValidObjectId(destinationProductId)) {
        return res.status(400).json({
            success: false,
            message: 'Source product atau destination product ID tidak valid.',
        });
    }
    if (String(sourceProductId) === String(destinationProductId)) {
        return res.status(400).json({
            success: false,
            message: 'Produk asal dan tujuan tidak boleh sama.',
        });
    }
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
        return res.status(400).json({
            success: false,
            message: 'Quantity transfer harus berupa bilangan bulat lebih dari 0.',
        });
    }
    const session = await mongoose.startSession();
    const transferId = new mongoose.Types.ObjectId();
    try {
        let result;
        await session.withTransaction(async () => {
            // Product model sudah terdaftar karena inventory menggunakan ref Product.
            const ProductModel = mongoose.model('Product');
            const [sourceProductExists, destinationProductExists] = await Promise.all([
                ProductModel.exists({ _id: sourceProductId }).session(session),
                ProductModel.exists({ _id: destinationProductId }).session(session),
            ]);
            if (!sourceProductExists || !destinationProductExists) {
                const error = new Error('Produk asal atau tujuan tidak ditemukan.');
                error.statusCode = 404;
                throw error;
            }
            const sourceInventory = await FinishedGoodsInventoryModel.findOne({
                product: sourceProductId,
            }).session(session);
            const sourceQuantity = sourceInventory?.quantity ?? 0;
            const sourceAllocated = sourceInventory?.allocatedQuantity ?? 0;
            const sourceAvailable = Math.max(sourceQuantity - sourceAllocated, 0);
            if (!sourceInventory || sourceAvailable < quantity) {
                const error = new Error(`Stok tersedia tidak cukup. Stok fisik: ${sourceQuantity}, dialokasikan: ${sourceAllocated}, tersedia untuk transfer: ${sourceAvailable}.`);
                error.statusCode = 400;
                throw error;
            }
            // Pastikan dokumen tujuan ada; jika belum ada, buat dengan stok 0.
            let destinationInventory = await FinishedGoodsInventoryModel.findOne({
                product: destinationProductId,
            }).session(session);
            if (!destinationInventory) {
                destinationInventory = new FinishedGoodsInventoryModel({
                    product: destinationProductId,
                    quantity: 0,
                    allocatedQuantity: 0,
                });
                await destinationInventory.save({ session });
            }
            sourceInventory.quantity = sourceQuantity - quantity;
            destinationInventory.quantity =
                (destinationInventory.quantity ?? 0) + quantity;
            await sourceInventory.save({ session });
            await destinationInventory.save({ session });
            await StockMovementModel.create([
                {
                    product: sourceProductId,
                    type: 'OUT',
                    quantity,
                    referenceType: 'stock_transfer',
                    referenceId: transferId,
                    referenceItemId: sourceProductId,
                    idempotencyKey: `stock-transfer:${transferId.toString()}:OUT`,
                },
                {
                    product: destinationProductId,
                    type: 'IN',
                    quantity,
                    referenceType: 'stock_transfer',
                    referenceId: transferId,
                    referenceItemId: destinationProductId,
                    idempotencyKey: `stock-transfer:${transferId.toString()}:IN`,
                },
            ], { session, ordered: true });
            result = {
                transferId: transferId.toString(),
                source: {
                    productId: String(sourceProductId),
                    quantity: sourceInventory.quantity,
                },
                destination: {
                    productId: String(destinationProductId),
                    quantity: destinationInventory.quantity,
                },
            };
        });
        return res.status(200).json({
            success: true,
            message: 'Transfer stock berhasil.',
            data: result,
        });
    }
    catch (error) {
        const statusCode = typeof error === 'object' && error !== null && 'statusCode' in error
            ? Number(error.statusCode) || 500
            : 500;
        if (statusCode >= 500) {
            console.error('POST /api/inventory/transfer error:', error);
        }
        return res.status(statusCode).json({
            success: false,
            message: error instanceof Error
                ? error.message
                : 'Gagal melakukan transfer stock.',
        });
    }
    finally {
        await session.endSession();
    }
});
/**
 * GET /api/inventory/:productId/movements
 * Diletakkan sebelum GET /:productId untuk menjaga urutan route yang jelas.
 */
router.get('/:productId/movements', async (req, res) => {
    try {
        const { productId } = req.params;
        if (!mongoose.isValidObjectId(productId)) {
            return res.status(400).json({
                success: false,
                message: 'Product ID tidak valid.',
            });
        }
        const movements = await StockMovementModel.find({ product: productId })
            .populate('product', 'name version body')
            .sort({ createdAt: -1 });
        return res.json({ success: true, data: movements });
    }
    catch (error) {
        console.error('GET /api/inventory/:productId/movements error:', error);
        return res.status(500).json({
            success: false,
            message: 'Gagal mengambil stock movement.',
        });
    }
});
/**
 * GET /api/inventory/:productId
 * Jika inventory belum ada, stok dikembalikan sebagai 0.
 */
router.get('/:productId', async (req, res) => {
    try {
        const { productId } = req.params;
        if (!mongoose.isValidObjectId(productId)) {
            return res.status(400).json({
                success: false,
                message: 'Product ID tidak valid.',
            });
        }
        const inventory = await FinishedGoodsInventoryModel.findOne({
            product: productId,
        }).populate('product', 'name version body');
        if (!inventory) {
            return res.json({
                success: true,
                data: { product: productId, quantity: 0, allocatedQuantity: 0 },
            });
        }
        return res.json({ success: true, data: inventory });
    }
    catch (error) {
        console.error('GET /api/inventory/:productId error:', error);
        return res.status(500).json({
            success: false,
            message: 'Gagal mengambil inventory.',
        });
    }
});
export default router;
//# sourceMappingURL=inventory.routes.js.map