import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { FinishedGoodsInventoryModel, ProductModel, ProductionBatchModel, ProductionLotModel, ProductionOrderModel, ProductionResultModel, ProductionTransferModel, StockMovementModel, User, } from '@fahrul-store/database';
import { buildProductionSteps, WorkflowValidationError, } from '../utils/build-production-steps.js';
import { authenticate, requireAdmin, } from '../middlewares/auth.middleware.js';
const router = Router();
router.use(authenticate);
router.use((req, res, next) => {
    // Admin Produksi boleh membaca daftar dan detail Production Order
    // untuk kebutuhan halaman Planning. Hak tulis tetap mengikuti middleware
    // admin yang sudah ada.
    const role = req.user?.role;
    const isProductionPlanningRead = req.method === 'GET' && (role === 'admin' || role === 'admin-produksi');
    // Operator hanya boleh mengakses endpoint pencatatan hasil dan finalisasi PO.
    // Endpoint admin lainnya tetap dilindungi requireAdmin.
    const isOperatorProductionAction = req.method === 'POST' &&
        /^\/[^/]+\/steps\/[^/]+\/(?:results|complete-step|complete-production)\/?$/.test(req.path);
    if (isProductionPlanningRead || isOperatorProductionAction)
        return next();
    return requireAdmin(req, res, next);
});
const productionOrderSchema = z.object({
    batch: z.string().trim().min(1),
    product: z.string().trim().min(1),
    quantity: z.number().int().positive().safe(),
    status: z
        .enum(['planned', 'in_progress', 'completed', 'cancelled'])
        .optional(),
    notes: z.string().trim().optional(),
});
const updateProductionOrderSchema = productionOrderSchema;
const updateStepStatusSchema = z.object({
    status: z.enum(['planned', 'in_progress', 'completed', 'cancelled']),
    notes: z.string().trim().optional(),
});
const productionResultSchema = z
    .object({
    idempotencyKey: z.string().trim().min(1).max(200),
    notes: z.string().trim().max(2000).optional().default(''),
    completeStep: z.boolean().optional().default(false),
    allocations: z
        .array(z
        .object({
        inputLot: z.string().trim().optional(),
        quantityProcessed: z.number().int().positive().safe(),
        goodQuantity: z.number().int().min(0).safe(),
        scrapQuantity: z.number().int().min(0).safe(),
    })
        .strict())
        .min(1),
})
    .strict()
    .superRefine((input, ctx) => {
    input.allocations.forEach((a, index) => {
        if (a.goodQuantity + a.scrapQuantity !== a.quantityProcessed)
            ctx.addIssue({
                code: 'custom',
                path: ['allocations', index],
                message: 'goodQuantity + scrapQuantity harus sama dengan quantityProcessed.',
            });
    });
});
const completeStepSchema = z.object({ lotId: z.string().trim().optional() }).strict();
function httpError(status, message) {
    return Object.assign(new Error(message), { status });
}
function eligibleInputLotFilter(orderId, step) {
    const dependencies = (step.dependsOn ?? []);
    const filter = {
        productionOrder: orderId,
        status: 'active',
        availableQuantity: { $gt: 0 },
    };
    if (dependencies.length === 0) {
        filter.sourceStepId = null;
    }
    else {
        filter.sourceStepId = { $in: dependencies };
        filter.sourceResult = { $ne: null };
    }
    return filter;
}
function operatorEligibleInputLotFilter(orderId, step, operatorId) {
    const assignedLotIds = (step.assignments ?? [])
        .filter((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
        assignment.lotId != null)
        .map((assignment) => assignment.lotId);
    const dependencies = (step.dependsOn ?? []);
    // Assignment menentukan siapa yang berhak mengerjakan, bukan melewati
    // ketergantungan proses. Input harus berasal dari root lot atau output step
    // dependency langsung.
    const eligibleSources = [
        dependencies.length === 0
            ? { sourceStepId: null }
            : { sourceStepId: { $in: dependencies }, sourceResult: { $ne: null } },
    ];
    // Transfer yang ditautkan eksplisit ke assignment proses boleh dikerjakan
    // walau operator memilih urutan proses berbeda dari dependency workflow.
    if (assignedLotIds.length) {
        eligibleSources.push({ _id: { $in: assignedLotIds } });
    }
    const ownershipFilters = [
        { assignedOperator: new mongoose.Types.ObjectId(operatorId) },
    ];
    // Assignment per lot adalah sumber otoritatif. Lot yang sudah ditugaskan
    // lewat assignment tetap boleh diproses walau assignedOperator lot lama null.
    if (assignedLotIds.length) {
        ownershipFilters.push({ _id: { $in: assignedLotIds } });
    }
    if (String(step.ownerOperator ?? '') === operatorId) {
        ownershipFilters.push({ assignedOperator: null });
    }
    return {
        $and: [
            {
                productionOrder: orderId,
                status: 'active',
                availableQuantity: { $gt: 0 },
                $or: eligibleSources,
            },
            { $or: ownershipFilters },
        ],
    };
}
async function restoreLinkedTransferAssignments(order, step, operatorId, session) {
    const transferFilter = {
        productionOrder: order._id,
        $or: [
            { targetStepId: step._id },
            { targetStepIds: step._id },
        ],
    };
    if (operatorId) {
        transferFilter.assignedOperator = new mongoose.Types.ObjectId(operatorId);
    }
    const transfers = (await ProductionTransferModel.find(transferFilter)
        .session(session)
        .lean());
    step.assignments ??= [];
    for (const transfer of transfers) {
        const transferOperatorId = String(transfer.assignedOperator ?? '');
        if (!transferOperatorId || !transfer.targetLot)
            continue;
        const alreadyAssigned = step.assignments.some((assignment) => String(assignment.assignedOperator ?? '') === transferOperatorId &&
            String(assignment.lotId ?? '') === String(transfer.targetLot ?? ''));
        if (alreadyAssigned)
            continue;
        step.assignments.push({
            assignedBy: transfer.transferredBy,
            assignedOperator: transfer.assignedOperator,
            lotId: transfer.targetLot,
            quantity: Number(transfer.quantity ?? 0),
            sourceTransfer: transfer._id,
            assignedAt: transfer.transferredAt ?? new Date(),
            claimedAt: transfer.transferredAt ?? new Date(),
            completedAt: null,
            notes: transfer.notes ?? '',
        });
    }
}
function isValidId(value) {
    return mongoose.isValidObjectId(value);
}
function sanitizeLotCode(value) {
    return value.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 180);
}
async function generateOrderNumber() {
    const now = new Date();
    const prefix = `PO-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-`;
    const last = await ProductionOrderModel.findOne({
        orderNumber: { $regex: `^${prefix}\\d+$` },
    })
        .sort({ orderNumber: -1 })
        .lean();
    const sequence = last
        ? Number(String(last.orderNumber).replace(prefix, '')) + 1
        : 1;
    return `${prefix}${String(Number.isFinite(sequence) ? sequence : 1).padStart(3, '0')}`;
}
async function createRootLot(order, session) {
    const lotCode = sanitizeLotCode(`${order.orderNumber}-ROOT`);
    let lot = await ProductionLotModel.findOne({
        productionOrder: order._id,
        lotCode,
    }).session(session);
    if (!lot) {
        lot = new ProductionLotModel({
            productionOrder: order._id,
            product: order.product,
            lotCode,
            parentLot: null,
            sourceStepId: null,
            sourceResult: null,
            quantity: order.quantity,
            availableQuantity: order.quantity,
            status: 'active',
            notes: '',
        });
        await lot.save({ session });
    }
    return lot;
}
function isFinalStep(steps, stepId) {
    return !steps.some((step) => (step.dependsOn ?? []).some((dependency) => String(dependency) === stepId));
}
function getUniqueFinishedGoodQuantity(lots) {
    // Lot akhir dari beberapa step dapat mewakili unit PO yang sama ketika
    // operator mengerjakan proses dalam cabang/urutan berbeda. Jumlahkan pecahan
    // lot di tiap step, lalu gunakan total terkecil agar unit yang sama tidak
    // dihitung ulang untuk setiap step.
    const quantitiesByStep = new Map();
    for (const lot of lots) {
        const stepId = lot.sourceStepId ? String(lot.sourceStepId) : String(lot._id);
        quantitiesByStep.set(stepId, (quantitiesByStep.get(stepId) ?? 0) + Math.max(0, Number(lot.availableQuantity ?? 0)));
    }
    const stepQuantities = [...quantitiesByStep.values()];
    return stepQuantities.length > 1
        ? Math.min(...stepQuantities)
        : (stepQuantities[0] ?? 0);
}
function logFinishedGoodCalculation(order, lots, quantity, source) {
    const lotsByStep = new Map();
    for (const lot of lots) {
        const stepId = lot.sourceStepId ? String(lot.sourceStepId) : String(lot._id);
        const stepLots = lotsByStep.get(stepId) ?? [];
        stepLots.push(lot);
        lotsByStep.set(stepId, stepLots);
    }
    const details = {
        source,
        orderId: String(order._id),
        orderNumber: order.orderNumber,
        orderQuantity: Number(order.quantity ?? 0),
        productId: String(order.product?._id ?? order.product),
        finalGoodQuantity: quantity,
        rule: lotsByStep.size > 1 ? 'minimum-total-across-steps' : 'sum-single-step',
        stepTotals: [...lotsByStep.entries()].map(([stepId, stepLots]) => ({
            stepId,
            quantity: stepLots.reduce((sum, lot) => sum + Math.max(0, Number(lot.availableQuantity ?? 0)), 0),
            lots: stepLots.map((lot) => ({
                lotId: String(lot._id),
                lotCode: lot.lotCode,
                parentLotId: lot.parentLot ? String(lot.parentLot) : null,
                sourceStepId: lot.sourceStepId ? String(lot.sourceStepId) : null,
                sourceResultId: lot.sourceResult ? String(lot.sourceResult) : null,
                availableQuantity: Number(lot.availableQuantity ?? 0),
            })),
        })),
    };
    console.info('[FG QUANTITY CALCULATION]', JSON.stringify(details, null, 2));
}
async function finalizeProductionOrderIfReady(order, session, diagnostics) {
    const block = (reason) => {
        if (diagnostics)
            diagnostics.blockedReason = reason;
        return false;
    };
    const steps = order.steps ?? [];
    if (steps.length === 0 ||
        !steps.some((step) => step.status === 'completed') ||
        ['completed', 'cancelled'].includes(String(order.status))) {
        return block('Belum ada proses selesai pada PO ini.');
    }
    const openAssignment = steps
        .flatMap((step) => (step.assignments ?? []).map((assignment) => ({ step, assignment })))
        .find(({ assignment }) => assignment.lotId != null && !assignment.completedAt);
    if (openAssignment) {
        const lot = await ProductionLotModel.findById(openAssignment.assignment.lotId)
            .select('lotCode')
            .session(session)
            .lean();
        return block(`Lot ${String(lot?.lotCode ?? openAssignment.assignment.lotId)} pada proses ${String(openAssignment.step.processName ?? '')} masih ditugaskan dan belum diselesaikan.`);
    }
    // Jangan finalisasi PO selama masih ada lot transfer aktif yang belum
    // diproses, termasuk transfer yang penerimanya belum menekan Kerjakan.
    const pendingTransfers = (await ProductionTransferModel.find({
        productionOrder: order._id,
        targetLot: { $ne: null },
    })
        .select('targetLot targetStepId targetStepIds')
        .session(session)
        .lean());
    const pendingLotIds = pendingTransfers.map((transfer) => transfer.targetLot);
    const pendingLot = pendingLotIds.length
        ? await ProductionLotModel.findOne({
            _id: { $in: pendingLotIds },
            status: 'active',
            availableQuantity: { $gt: 0 },
        })
            .session(session)
            .lean()
        : null;
    if (pendingLot) {
        return block(`Lot ${String(pendingLot.lotCode ?? pendingLot._id)} masih memiliki transfer aktif yang belum diproses.`);
    }
    // Periksa penyelesaian per lot melalui rantai parentLot. Dependensi workflow
    // saja tidak cukup: operator boleh mengerjakan proses dalam urutan berbeda,
    // sehingga lot hasil proses terminal masih bisa cocok sebagai input menurut
    // urutan default walau proses tersebut sudah tercatat pada leluhurnya.
    const availableOutputLots = (await ProductionLotModel.find({
        productionOrder: order._id,
        sourceResult: { $ne: null },
        status: 'active',
        availableQuantity: { $gt: 0 },
    })
        .select('_id parentLot sourceStepId sourceResult availableQuantity lotCode')
        .session(session)
        .lean());
    // Hanya lot output di ujung rantai yang menjadi FG. Lot hasil tahap antara
    // juga bisa masih berstatus active, tetapi sudah punya child lot untuk tahap
    // berikutnya; menjumlahkan semuanya akan menghitung unit yang sama berulang.
    const outputLotIds = availableOutputLots.map((lot) => lot._id);
    const outputChildren = outputLotIds.length
        ? (await ProductionLotModel.find({
            productionOrder: order._id,
            parentLot: { $in: outputLotIds },
            sourceResult: { $ne: null },
        })
            .select('parentLot')
            .session(session)
            .lean())
        : [];
    const parentOutputLotIds = new Set(outputChildren.map((lot) => String(lot.parentLot ?? '')));
    const finalLots = availableOutputLots.filter((lot) => !parentOutputLotIds.has(String(lot._id)));
    if (finalLots.length > 0) {
        const lineageLots = (await ProductionLotModel.find({
            productionOrder: order._id,
        })
            .select('_id parentLot sourceStepId')
            .session(session)
            .lean());
        const lotsById = new Map(lineageLots.map((lot) => [String(lot._id), lot]));
        const results = (await ProductionResultModel.find({
            productionOrder: order._id,
        })
            .select('stepId allocations.inputLot')
            .session(session)
            .lean());
        const inputLotIdsByStep = new Map();
        for (const result of results) {
            const stepId = String(result.stepId ?? '');
            if (!stepId)
                continue;
            const inputLotIds = inputLotIdsByStep.get(stepId) ?? new Set();
            for (const allocation of result.allocations ?? []) {
                if (allocation.inputLot != null) {
                    inputLotIds.add(String(allocation.inputLot));
                }
            }
            inputLotIdsByStep.set(stepId, inputLotIds);
        }
        for (const finalLot of finalLots) {
            const completedStepIds = new Set();
            const requiredStepIds = new Set();
            const visitedLotIds = new Set();
            let current = finalLot;
            while (current) {
                const currentLotId = String(current._id);
                if (visitedLotIds.has(currentLotId))
                    break;
                visitedLotIds.add(currentLotId);
                if (current.sourceStepId != null) {
                    completedStepIds.add(String(current.sourceStepId));
                }
                const parentLotId = current.parentLot
                    ? String(current.parentLot)
                    : '';
                current = parentLotId ? lotsById.get(parentLotId) : undefined;
            }
            for (const [stepId, inputLotIds] of inputLotIdsByStep) {
                if ([...inputLotIds].some((lotId) => visitedLotIds.has(lotId))) {
                    completedStepIds.add(stepId);
                }
            }
            // Proses yang wajib untuk lot ini berasal dari assignment/transfer yang
            // tertaut pada rantai lotnya. Step PO lain bisa berlaku untuk lot cabang
            // berbeda dan tidak boleh menahan FG lot ini.
            for (const step of steps) {
                if (String(step.status) === 'cancelled')
                    continue;
                if ((step.assignments ?? []).some((assignment) => visitedLotIds.has(String(assignment.lotId ?? '')))) {
                    requiredStepIds.add(String(step._id));
                }
            }
            for (const transfer of pendingTransfers) {
                if (!visitedLotIds.has(String(transfer.targetLot ?? '')))
                    continue;
                if (transfer.targetStepId != null) {
                    requiredStepIds.add(String(transfer.targetStepId));
                }
                for (const targetStepId of transfer.targetStepIds ?? []) {
                    requiredStepIds.add(String(targetStepId));
                }
            }
            const missingStep = steps.find((step) => String(step.status) !== 'cancelled' &&
                requiredStepIds.has(String(step._id)) &&
                !completedStepIds.has(String(step._id)));
            if (missingStep) {
                return block(`Lot ${String(finalLot.lotCode ?? finalLot._id)} belum memiliki pencatatan proses ${String(missingStep.processName ?? missingStep.sequence ?? '')}.`);
            }
        }
    }
    // Lot aktif tanpa hasil proses (termasuk root lot) tidak boleh masuk FG.
    const finalLotIds = finalLots.map((lot) => lot._id);
    const unprocessedLot = await ProductionLotModel.findOne({
        productionOrder: order._id,
        status: 'active',
        availableQuantity: { $gt: 0 },
        _id: { $nin: finalLotIds },
    })
        .session(session)
        .lean();
    if (unprocessedLot) {
        return block(`Lot ${String(unprocessedLot.lotCode ?? unprocessedLot._id)} masih memiliki input tersedia yang belum menjadi hasil proses.`);
    }
    const finalGoodQuantity = getUniqueFinishedGoodQuantity(finalLots);
    logFinishedGoodCalculation(order, finalLots, finalGoodQuantity, 'automatic-finalization');
    if (finalGoodQuantity <= 0) {
        return block('Tidak ada lot hasil baik yang tersedia untuk dimasukkan ke FG.');
    }
    const finalMovementKey = `production-order-final:${String(order._id)}`;
    const existingFinalMovement = await StockMovementModel.findOne({
        idempotencyKey: finalMovementKey,
    })
        .session(session)
        .lean();
    if (!existingFinalMovement && finalGoodQuantity > 0) {
        await FinishedGoodsInventoryModel.updateOne({ product: order.product }, {
            $inc: { quantity: finalGoodQuantity },
            $setOnInsert: { allocatedQuantity: 0 },
        }, { upsert: true, session, setDefaultsOnInsert: true });
        await StockMovementModel.create([
            {
                product: order.product,
                type: 'IN',
                quantity: finalGoodQuantity,
                referenceType: 'production_order',
                referenceId: order._id,
                referenceItemId: null,
                idempotencyKey: finalMovementKey,
            },
        ], { session });
    }
    if (finalLots.length > 0) {
        await ProductionLotModel.updateMany({
            _id: { $in: finalLots.map((lot) => lot._id) },
            status: 'active',
        }, { $set: { status: 'finished', availableQuantity: 0 } }, { session });
    }
    order.finalGoodQuantity = finalGoodQuantity;
    order.shortfallQuantity = Math.max(0, Number(order.quantity ?? 0) - finalGoodQuantity);
    order.status = 'completed';
    order.completedAt = new Date();
    await order.save({ session });
    return true;
}
router.get('/', async (_req, res) => {
    try {
        const orders = await ProductionOrderModel.find()
            .populate('batch')
            .populate('product')
            .sort({ createdAt: -1 })
            .lean();
        // Sertakan lot input aktif per proses untuk form Catat Hasil Admin Produksi.
        // Helper ini juga dipakai oleh proses pencatatan hasil agar aturan lot konsisten.
        const ordersWithInputLots = await Promise.all(orders.map(async (order) => {
            const steps = await Promise.all((order.steps ?? []).map(async (step) => {
                const inputLots = await ProductionLotModel.find(eligibleInputLotFilter(order._id, step))
                    .select('_id lotCode quantity availableQuantity sourceStepId status')
                    .lean();
                // Lot tujuan transfer juga memakai sourceStepId/sourceResult dari
                // proses asal. Jangan tampilkan lot transfer sebagai output baru
                // yang bisa dikirim ulang oleh proses asal setelah halaman di-refresh.
                // Sisa pada lot sumber asli tetap bisa ditransfer secara parsial.
                const transferredTargetLotIds = await ProductionTransferModel.distinct('targetLot', {
                    productionOrder: order._id,
                    sourceStepId: step._id,
                    targetLot: { $ne: null },
                });
                const outputLots = await ProductionLotModel.find({
                    productionOrder: order._id,
                    sourceStepId: step._id,
                    sourceResult: { $ne: null },
                    status: 'active',
                    availableQuantity: { $gt: 0 },
                    _id: { $nin: transferredTargetLotIds },
                })
                    .select('_id lotCode quantity availableQuantity sourceStepId status')
                    .lean();
                return {
                    ...step,
                    inputLots,
                    outputLots,
                    // Riwayat transfer tetap dikirim meskipun semua output lot
                    // sudah habis/tertransfer dan outputLots menjadi array kosong.
                    hasTransferredOutput: transferredTargetLotIds.length > 0,
                };
            }));
            return { ...order, steps };
        }));
        return res.json({ success: true, data: ordersWithInputLots });
    }
    catch (error) {
        console.error('Get production orders:', error);
        return res
            .status(500)
            .json({ success: false, message: 'Gagal mengambil production orders.' });
    }
});
// Riwayat rinci PO untuk modal pada tab Selesai Admin Produksi.
router.get('/:id/history', async (req, res) => {
    const id = String(req.params.id ?? '');
    if (!isValidId(id))
        return res.status(400).json({ success: false, message: 'ID production order tidak valid.' });
    try {
        const order = (await ProductionOrderModel.findById(id)
            .populate('batch', 'batchNumber')
            .populate('product', 'name')
            .lean());
        if (!order)
            return res.status(404).json({ success: false, message: 'Production order tidak ditemukan.' });
        const [results, transfers] = await Promise.all([
            ProductionResultModel.find({ productionOrder: order._id }).sort({ recordedAt: 1 }).lean(),
            ProductionTransferModel.find({ productionOrder: order._id }).sort({ transferredAt: 1, createdAt: 1 }).lean(),
        ]);
        const steps = order.steps ?? [];
        const lotIds = new Set();
        const userIds = new Set();
        for (const result of results) {
            if (result.operator)
                userIds.add(String(result.operator));
            for (const allocation of result.allocations ?? []) {
                for (const key of ['inputLot', 'goodLot', 'scrapLot'])
                    if (allocation[key])
                        lotIds.add(String(allocation[key]));
            }
        }
        for (const transfer of transfers) {
            for (const key of ['sourceLot', 'targetLot'])
                if (transfer[key])
                    lotIds.add(String(transfer[key]));
            for (const key of ['transferredBy', 'assignedOperator'])
                if (transfer[key])
                    userIds.add(String(transfer[key]));
        }
        for (const step of steps) {
            if (step.ownerOperator)
                userIds.add(String(step.ownerOperator));
            for (const assignment of step.assignments ?? []) {
                if (assignment.lotId)
                    lotIds.add(String(assignment.lotId));
                for (const key of ['assignedOperator', 'assignedBy'])
                    if (assignment[key])
                        userIds.add(String(assignment[key]));
            }
        }
        const [lots, users] = await Promise.all([
            ProductionLotModel.find({ _id: { $in: [...lotIds].filter(isValidId).map((lotId) => new mongoose.Types.ObjectId(lotId)) } })
                .select('_id lotCode quantity availableQuantity status assignedOperator parentLot')
                .lean(),
            User.find({ _id: { $in: [...userIds].filter(isValidId).map((userId) => new mongoose.Types.ObjectId(userId)) } })
                .select('_id username')
                .lean(),
        ]);
        const lotById = new Map(lots.map((lot) => [String(lot._id), lot]));
        const userById = new Map(users.map((user) => [String(user._id), user.username]));
        const stepById = new Map(steps.map((step) => [String(step._id), step]));
        const lotCreatorById = new Map();
        for (const step of steps) {
            for (const assignment of step.assignments ?? []) {
                if (assignment.lotId && assignment.assignedBy)
                    lotCreatorById.set(String(assignment.lotId), userById.get(String(assignment.assignedBy)) ?? 'Admin');
            }
        }
        for (const result of results) {
            for (const allocation of result.allocations ?? []) {
                for (const key of ['goodLot', 'scrapLot']) {
                    if (allocation[key])
                        lotCreatorById.set(String(allocation[key]), userById.get(String(result.operator)) ?? 'Operator');
                }
            }
        }
        for (const transfer of transfers) {
            if (transfer.targetLot)
                lotCreatorById.set(String(transfer.targetLot), userById.get(String(transfer.transferredBy)) ?? 'Operator');
        }
        const lotDisplayName = (lotId) => {
            const lot = lotById.get(String(lotId));
            if (!lot)
                return 'Lot';
            const creator = lotCreatorById.get(String(lotId)) ?? 'Admin';
            return `${creator}-${Number(lot.quantity ?? 0)}pcs`;
        };
        const resultHistory = results.map((result) => {
            const step = stepById.get(String(result.stepId));
            return {
                id: String(result._id),
                processName: step?.processName ?? `Proses ${result.sequence}`,
                sequence: result.sequence,
                operatorName: userById.get(String(result.operator)) ?? 'Operator',
                recordedAt: result.recordedAt,
                notes: result.notes ?? '',
                inspectedQuantity: Number(result.inspectedQuantity ?? 0),
                goodQuantity: Number(result.goodQuantity ?? 0),
                scrapQuantity: Number(result.scrapQuantity ?? 0),
                allocations: (result.allocations ?? []).map((allocation) => ({
                    inputLot: lotDisplayName(allocation.inputLot),
                    quantityProcessed: Number(allocation.quantityProcessed ?? 0),
                    goodQuantity: Number(allocation.goodQuantity ?? 0),
                    scrapQuantity: Number(allocation.scrapQuantity ?? 0),
                    goodLot: allocation.goodLot ? lotDisplayName(allocation.goodLot) : null,
                    scrapLot: allocation.scrapLot ? lotDisplayName(allocation.scrapLot) : null,
                })),
            };
        });
        const transferHistory = transfers.map((transfer) => {
            const sourceStep = stepById.get(String(transfer.sourceStepId));
            const targetStep = stepById.get(String(transfer.targetStepId)) ??
                steps.find((step) => (step.assignments ?? []).some((assignment) => String(assignment.sourceTransfer ?? '') === String(transfer._id)));
            const targetLot = lotById.get(String(transfer.targetLot));
            const recipientId = String(transfer.assignedOperator ?? targetLot?.assignedOperator ?? '');
            return {
                id: String(transfer._id),
                lotCode: lotDisplayName(transfer.targetLot) !== 'Lot'
                    ? lotDisplayName(transfer.targetLot)
                    : lotDisplayName(transfer.sourceLot),
                quantity: Number(transfer.quantity ?? 0),
                fromProcess: sourceStep?.processName ?? 'Produksi',
                toProcess: targetStep?.processName ?? 'Menunggu proses dipilih',
                senderName: userById.get(String(transfer.transferredBy)) ?? 'Admin/Operator',
                recipientName: userById.get(recipientId) ?? 'Operator',
                transferredAt: transfer.transferredAt ?? transfer.createdAt,
                notes: transfer.notes ?? '',
                status: targetStep?.status ?? 'waiting_process_selection',
            };
        });
        return res.json({
            success: true,
            data: {
                orderNumber: order.orderNumber,
                productName: typeof order.product === 'object' ? order.product?.name : '',
                orderQuantity: order.quantity,
                orderStatus: order.status,
                completedAt: order.completedAt ?? null,
                resultHistory,
                transferHistory,
            },
        });
    }
    catch (error) {
        console.error('Get production order history:', error);
        return res.status(500).json({ success: false, message: 'Gagal mengambil riwayat production order.' });
    }
});
router.get('/:id', async (req, res) => {
    const id = String(req.params.id ?? '');
    if (!isValidId(id))
        return res
            .status(400)
            .json({ success: false, message: 'ID production order tidak valid.' });
    try {
        const order = await ProductionOrderModel.findById(id)
            .populate('batch')
            .populate('product')
            .lean();
        if (!order)
            return res
                .status(404)
                .json({ success: false, message: 'Production order tidak ditemukan.' });
        return res.json({ success: true, data: order });
    }
    catch (error) {
        console.error('Get production order:', error);
        return res
            .status(500)
            .json({ success: false, message: 'Gagal mengambil production order.' });
    }
});
router.post('/', async (req, res) => {
    const parsed = productionOrderSchema.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({
            success: false,
            message: parsed.error.issues[0]?.message ?? 'Data production order tidak valid.',
        });
    const { batch, product, quantity, status, notes } = parsed.data;
    if (!isValidId(batch) || !isValidId(product))
        return res
            .status(400)
            .json({ success: false, message: 'ID batch atau product tidak valid.' });
    if (status && status !== 'planned')
        return res.status(400).json({
            success: false,
            message: 'Production Order baru harus berstatus planned.',
        });
    try {
        const [batchData, productData] = await Promise.all([
            ProductionBatchModel.findById(batch).lean(),
            ProductModel.findById(product)
                .populate('workflow.process')
                .lean(),
        ]);
        if (!batchData)
            return res
                .status(404)
                .json({ success: false, message: 'Production batch tidak ditemukan.' });
        if (['completed', 'cancelled'].includes(String(batchData.status)))
            return res.status(400).json({
                success: false,
                message: 'Production Order tidak bisa dibuat untuk batch yang sudah selesai atau dibatalkan.',
            });
        if (!productData)
            return res
                .status(404)
                .json({ success: false, message: 'Product tidak ditemukan.' });
        const orderNumber = await generateOrderNumber();
        const workflow = (productData.workflow ?? []);
        const steps = buildProductionSteps(workflow);
        const session = await mongoose.startSession();
        let order;
        try {
            await session.withTransaction(async () => {
                const docs = await ProductionOrderModel.create([
                    {
                        orderNumber,
                        batch,
                        product,
                        quantity,
                        status: 'planned',
                        steps,
                        notes: notes ?? '',
                    },
                ], { session });
                order = docs[0];
                await createRootLot(order, session);
            });
        }
        finally {
            await session.endSession();
        }
        await order.populate([{ path: 'batch' }, { path: 'product' }]);
        return res.status(201).json({
            success: true,
            message: 'Production order berhasil dibuat.',
            data: order,
        });
    }
    catch (error) {
        if (error instanceof WorkflowValidationError)
            return res.status(400).json({ success: false, message: error.message });
        console.error('Create production order:', error);
        return res
            .status(500)
            .json({ success: false, message: 'Gagal membuat production order.' });
    }
});
router.put('/:id', async (req, res) => {
    const orderId = String(req.params.id ?? '');
    if (!isValidId(orderId))
        return res
            .status(400)
            .json({ success: false, message: 'ID production order tidak valid.' });
    const parsed = updateProductionOrderSchema.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({
            success: false,
            message: parsed.error.issues[0]?.message ?? 'Data production order tidak valid.',
        });
    const { batch, product, quantity, status, notes } = parsed.data;
    if (!isValidId(batch) || !isValidId(product))
        return res
            .status(400)
            .json({ success: false, message: 'ID batch atau product tidak valid.' });
    if (status && status !== 'planned')
        return res.status(400).json({
            success: false,
            message: 'Status produksi tidak dapat diubah melalui endpoint edit order.',
        });
    try {
        const order = await ProductionOrderModel.findById(orderId);
        if (!order)
            return res
                .status(404)
                .json({ success: false, message: 'Production order tidak ditemukan.' });
        if (order.status !== 'planned' ||
            order.steps.some((step) => step.quantityProcessed > 0 ||
                ['in_progress', 'partially_completed', 'completed'].includes(step.status)))
            return res.status(409).json({
                success: false,
                message: 'Production Order tidak bisa diedit setelah proses produksi dimulai.',
            });
        const [batchData, productData] = await Promise.all([
            ProductionBatchModel.findById(batch).lean(),
            ProductModel.findById(product)
                .populate('workflow.process')
                .lean(),
        ]);
        if (!batchData)
            return res
                .status(404)
                .json({ success: false, message: 'Production batch tidak ditemukan.' });
        if (['completed', 'cancelled'].includes(String(batchData.status)))
            return res.status(400).json({
                success: false,
                message: 'Production Order tidak bisa dipindahkan ke batch yang sudah selesai atau dibatalkan.',
            });
        if (!productData)
            return res
                .status(404)
                .json({ success: false, message: 'Product tidak ditemukan.' });
        const existingLots = await ProductionLotModel.countDocuments({
            productionOrder: order._id,
        });
        if (existingLots > 1)
            return res.status(409).json({
                success: false,
                message: 'Order memiliki lot tambahan dan tidak dapat diedit.',
            });
        order.batch = new mongoose.Types.ObjectId(batch);
        order.product = new mongoose.Types.ObjectId(product);
        order.quantity = quantity;
        order.status = 'planned';
        const workflow = (productData.workflow ?? []);
        order.steps = buildProductionSteps(workflow);
        if (notes !== undefined)
            order.notes = notes;
        await order.save();
        await ProductionLotModel.updateOne({ productionOrder: order._id, sourceStepId: null }, {
            $set: { product: order.product, quantity, availableQuantity: quantity },
        });
        await order.populate([{ path: 'batch' }, { path: 'product' }]);
        return res.json({
            success: true,
            message: 'Production order berhasil diperbarui.',
            data: order,
        });
    }
    catch (error) {
        if (error instanceof WorkflowValidationError)
            return res.status(400).json({ success: false, message: error.message });
        console.error('Update production order:', error);
        return res
            .status(500)
            .json({ success: false, message: 'Gagal memperbarui production order.' });
    }
});
router.patch('/:id/steps/:stepId', async (req, res) => {
    const orderId = String(req.params.id ?? ''), stepId = String(req.params.stepId ?? '');
    if (!isValidId(orderId) || !isValidId(stepId))
        return res.status(400).json({
            success: false,
            message: 'ID production order atau step tidak valid.',
        });
    const parsed = updateStepStatusSchema.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({
            success: false,
            message: parsed.error.issues[0]?.message ?? 'Data production step tidak valid.',
        });
    const { status, notes } = parsed.data;
    try {
        const order = await ProductionOrderModel.findById(orderId);
        if (!order)
            return res
                .status(404)
                .json({ success: false, message: 'Production order tidak ditemukan.' });
        if (['completed', 'cancelled'].includes(order.status))
            return res.status(409).json({
                success: false,
                message: 'Production Order yang sudah selesai atau dibatalkan tidak bisa diubah.',
            });
        const step = order.steps.find((item) => String(item._id) === stepId);
        if (!step)
            return res
                .status(404)
                .json({ success: false, message: 'Production step tidak ditemukan.' });
        if (status === 'completed')
            return res.status(409).json({
                success: false,
                message: 'Step harus diselesaikan melalui pencatatan hasil produksi.',
            });
        if (status === 'planned' && step.quantityProcessed > 0)
            return res.status(409).json({
                success: false,
                message: 'Step yang sudah memiliki hasil inspeksi tidak bisa dikembalikan ke planned.',
            });
        if (status === 'in_progress') {
            if (step.status === 'cancelled')
                return res.status(409).json({
                    success: false,
                    message: 'Step yang dibatalkan tidak bisa dimulai kembali.',
                });
            const available = await ProductionLotModel.aggregate([
                {
                    $match: {
                        productionOrder: order._id,
                        ...(step.dependsOn.length
                            ? { sourceStepId: { $in: step.dependsOn } }
                            : { sourceStepId: null }),
                        status: 'active',
                        availableQuantity: { $gt: 0 },
                    },
                },
                { $group: { _id: null, quantity: { $sum: '$availableQuantity' } } },
            ]);
            if (Number(available[0]?.quantity ?? 0) < 1)
                return res.status(409).json({
                    success: false,
                    message: 'Belum ada barang tersedia dari proses sebelumnya.',
                });
            step.startedAt ??= new Date();
        }
        if (status === 'planned') {
            step.startedAt = null;
            step.completedAt = null;
        }
        if (status === 'cancelled') {
            if (step.quantityProcessed > 0)
                return res.status(409).json({
                    success: false,
                    message: 'Step yang sudah memiliki hasil inspeksi tidak bisa dibatalkan.',
                });
            step.completedAt = null;
        }
        step.status = status;
        if (notes !== undefined)
            step.notes = notes;
        order.status = order.steps.every((s) => s.status === 'cancelled')
            ? 'cancelled'
            : order.steps.some((s) => ['in_progress', 'partially_completed', 'completed'].includes(s.status))
                ? 'in_progress'
                : 'planned';
        await order.save();
        await order.populate([{ path: 'batch' }, { path: 'product' }]);
        return res.json({
            success: true,
            message: 'Status production step berhasil diperbarui.',
            data: order,
        });
    }
    catch (error) {
        console.error('Update production step:', error);
        return res
            .status(500)
            .json({ success: false, message: 'Gagal memperbarui production step.' });
    }
});
/**
 * POST /:id/steps/:stepId/complete-step
 * Menandai proses selesai tanpa membuat hasil/lot baru.
 * Hanya boleh bila proses sudah pernah mencatat hasil dan seluruh input eligible habis.
 */
router.post('/:id/steps/:stepId/complete-step', async (req, res) => {
    const orderId = String(req.params.id ?? '');
    const stepId = String(req.params.stepId ?? '');
    console.log('[COMPLETE STEP REQUEST]', {
        method: req.method,
        path: req.originalUrl,
        orderId,
        stepId,
        actorRole: String(req.user?.role ?? ''),
        userId: req.user?.userId ?? null,
    });
    if (!isValidId(orderId) || !isValidId(stepId)) {
        return res.status(400).json({
            success: false,
            message: 'ID production order atau step tidak valid.',
        });
    }
    if (!req.user?.userId || !isValidId(req.user.userId)) {
        return res.status(401).json({
            success: false,
            message: 'Akun pengguna tidak valid.',
        });
    }
    const parsedCompleteStep = completeStepSchema.safeParse(req.body ?? {});
    if (!parsedCompleteStep.success) {
        return res.status(400).json({
            success: false,
            message: 'Data penyelesaian proses tidak valid.',
            errors: parsedCompleteStep.error.issues,
        });
    }
    const requestedLotId = parsedCompleteStep.data.lotId;
    if (requestedLotId && !isValidId(requestedLotId)) {
        return res.status(400).json({
            success: false,
            message: 'Input lot ID tidak valid.',
        });
    }
    const actorRole = String(req.user.role ?? '');
    if (!['operator', 'admin', 'admin-produksi'].includes(actorRole)) {
        return res.status(403).json({
            success: false,
            message: 'Tidak memiliki izin menyelesaikan proses.',
        });
    }
    const session = await mongoose.startSession();
    try {
        // Mutated inside withTransaction; initialize as a record so TypeScript
        // does not narrow the post-transaction read to `never`.
        let responseData = {};
        let finalizationDiagnostics = {};
        await session.withTransaction(async () => {
            finalizationDiagnostics = {};
            const order = (await ProductionOrderModel.findById(orderId).session(session));
            if (!order)
                throw httpError(404, 'Production Order tidak ditemukan.');
            if (['completed', 'cancelled'].includes(String(order.status))) {
                throw httpError(409, 'Production Order sudah selesai atau dibatalkan.');
            }
            const step = (order.steps ?? []).find((item) => String(item._id) === stepId);
            if (!step)
                throw httpError(404, 'Proses tidak ditemukan pada Production Order.');
            if (step.status === 'cancelled') {
                throw httpError(409, 'Proses yang dibatalkan tidak dapat diselesaikan.');
            }
            const operatorId = String(req.user.userId);
            if (actorRole === 'operator') {
                // Pulihkan assignment transfer untuk semua step agar tombol selesai
                // dapat mengetahui apakah lot yang sama masih dipakai proses paralel.
                for (const linkedStep of order.steps ?? []) {
                    await restoreLinkedTransferAssignments(order, linkedStep, undefined, session);
                }
            }
            const isAssignedOwner = actorRole === 'operator' &&
                String(step.ownerOperator ?? '') === operatorId;
            const hasLotAssignment = (step.assignments ?? []).some((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
                assignment.lotId != null);
            if (actorRole === 'operator' && !isAssignedOwner && !hasLotAssignment)
                throw httpError(403, 'Operator hanya dapat menyelesaikan lot yang ditugaskan kepadanya.');
            const allOperatorLotAssignments = actorRole === 'operator'
                ? (step.assignments ?? []).filter((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
                    assignment.lotId != null)
                : [];
            const operatorLotAssignments = requestedLotId
                ? allOperatorLotAssignments.filter((assignment) => String(assignment.lotId) === requestedLotId)
                : allOperatorLotAssignments;
            if (actorRole === 'operator' &&
                requestedLotId &&
                operatorLotAssignments.length === 0) {
                throw httpError(403, 'Lot ini tidak ditugaskan kepada Anda pada proses tersebut.');
            }
            const assignmentQuantityByLot = new Map();
            for (const assignment of operatorLotAssignments) {
                const lotId = String(assignment.lotId);
                assignmentQuantityByLot.set(lotId, (assignmentQuantityByLot.get(lotId) ?? 0) +
                    Math.max(0, Number(assignment.quantity ?? 0)));
            }
            let remainingInputLot = null;
            if (assignmentQuantityByLot.size > 0) {
                const results = (await ProductionResultModel.find({
                    productionOrder: order._id,
                    stepId: step._id,
                    operator: new mongoose.Types.ObjectId(operatorId),
                })
                    .select('allocations')
                    .session(session)
                    .lean());
                const processedByLot = new Map();
                for (const result of results) {
                    for (const allocation of result.allocations ?? []) {
                        const lotId = String(allocation.inputLot ?? '');
                        processedByLot.set(lotId, (processedByLot.get(lotId) ?? 0) +
                            Math.max(0, Number(allocation.quantityProcessed ?? 0)));
                    }
                }
                for (const [lotId, assignedQuantity] of assignmentQuantityByLot) {
                    const pendingQuantity = Math.max(0, assignedQuantity - (processedByLot.get(lotId) ?? 0));
                    if (pendingQuantity > 0) {
                        const lot = await ProductionLotModel.findById(lotId)
                            .select('lotCode')
                            .session(session)
                            .lean();
                        throw httpError(409, `Proses ${String(step.processName ?? '')} belum dapat diselesaikan: lot ${String(lot?.lotCode ?? lotId)} masih memiliki ${pendingQuantity} unit yang belum dicatat.`);
                    }
                }
            }
            else {
                remainingInputLot = (await ProductionLotModel.findOne(actorRole === 'operator'
                    ? operatorEligibleInputLotFilter(order._id, step, operatorId)
                    : eligibleInputLotFilter(order._id, step))
                    .session(session)
                    .lean());
            }
            console.log('[COMPLETE STEP DEBUG]', {
                orderNumber: order.orderNumber,
                orderId: String(order._id),
                stepId: String(step._id),
                processName: step.processName,
                sequence: step.sequence,
                statusBefore: step.status,
                quantityProcessed: Number(step.quantityProcessed ?? 0),
                quantityGood: Number(step.quantityGood ?? 0),
                quantityScrap: Number(step.quantityScrap ?? 0),
                ownerOperator: step.ownerOperator ? String(step.ownerOperator) : null,
                actorRole,
                userId: req.user?.userId ?? null,
                remainingInputLot: remainingInputLot
                    ? {
                        lotId: String(remainingInputLot._id),
                        lotCode: String(remainingInputLot.lotCode ?? ''),
                        availableQuantity: Number(remainingInputLot.availableQuantity ?? 0),
                    }
                    : null,
            });
            if (remainingInputLot) {
                throw httpError(409, `Proses belum dapat diselesaikan: lot input ${String(remainingInputLot.lotCode)} masih memiliki ${Number(remainingInputLot.availableQuantity ?? 0)} unit. Catat sisa input terlebih dahulu.`);
            }
            if (Number(step.quantityProcessed ?? 0) <= 0) {
                throw httpError(409, 'Proses belum memiliki hasil produksi. Catat hasil terlebih dahulu.');
            }
            if (step.status === 'completed' && operatorLotAssignments.length === 0) {
                await finalizeProductionOrderIfReady(order, session, finalizationDiagnostics);
                responseData = {
                    orderId: order._id,
                    stepId: step._id,
                    status: step.status,
                    orderStatus: order.status,
                    finalGoodQuantity: Number(order.finalGoodQuantity ?? 0),
                    finalizationBlockedReason: finalizationDiagnostics.blockedReason,
                };
                return;
            }
            const now = new Date();
            if (actorRole === 'operator') {
                for (const assignment of operatorLotAssignments) {
                    assignment.completedAt = now;
                }
                // Beberapa proses paralel dapat memakai lot input yang sama. Lot
                // baru dikonsumsi satu kali setelah semua assignment untuk lot itu
                // selesai, sehingga transfer lama tidak terus menahan finalisasi FG.
                const completingLotIds = new Set();
                for (const assignment of operatorLotAssignments) {
                    const lotId = String(assignment.lotId ?? '');
                    if (lotId)
                        completingLotIds.add(lotId);
                }
                const quantityByLotAndStep = new Map();
                for (const linkedStep of order.steps ?? []) {
                    for (const assignment of linkedStep.assignments ?? []) {
                        const lotId = String(assignment.lotId ?? '');
                        if (!completingLotIds.has(lotId))
                            continue;
                        const quantitiesByStep = quantityByLotAndStep.get(lotId) ?? new Map();
                        quantitiesByStep.set(String(linkedStep._id), (quantitiesByStep.get(String(linkedStep._id)) ?? 0) +
                            Math.max(0, Number(assignment.quantity ?? 0)));
                        quantityByLotAndStep.set(lotId, quantitiesByStep);
                    }
                }
                const assignedQuantityByLot = new Map([...quantityByLotAndStep].map(([lotId, quantitiesByStep]) => [
                    lotId,
                    Math.max(0, ...quantitiesByStep.values()),
                ]));
                for (const [lotId, assignedQuantity] of assignedQuantityByLot) {
                    const lotHasOpenAssignment = (order.steps ?? []).some((linkedStep) => (linkedStep.assignments ?? []).some((assignment) => String(assignment.lotId ?? '') === lotId &&
                        !assignment.completedAt));
                    if (lotHasOpenAssignment || assignedQuantity <= 0)
                        continue;
                    const inputLot = await ProductionLotModel.findById(lotId)
                        .select('availableQuantity status')
                        .session(session)
                        .lean();
                    const availableQuantity = Number(inputLot?.availableQuantity ?? 0);
                    if (inputLot &&
                        inputLot.status === 'active' &&
                        availableQuantity > 0) {
                        const quantityToConsume = Math.min(availableQuantity, assignedQuantity);
                        await ProductionLotModel.updateOne({
                            _id: lotId,
                            status: 'active',
                            availableQuantity: { $gte: quantityToConsume },
                        }, { $inc: { availableQuantity: -quantityToConsume } }, { session });
                    }
                }
            }
            const outstandingAssignments = (step.assignments ?? []).some((assignment) => assignment.lotId && !assignment.completedAt);
            if (operatorLotAssignments.length > 0) {
                step.status = outstandingAssignments
                    ? 'partially_completed'
                    : 'completed';
                step.completedAt = outstandingAssignments ? null : now;
            }
            else {
                const anyRemainingInput = await ProductionLotModel.findOne(eligibleInputLotFilter(order._id, step))
                    .session(session)
                    .lean();
                step.status = anyRemainingInput ? 'partially_completed' : 'completed';
                step.completedAt = anyRemainingInput ? null : now;
            }
            order.status = 'in_progress';
            const productionFinished = await finalizeProductionOrderIfReady(order, session, finalizationDiagnostics);
            if (!productionFinished)
                await order.save({ session });
            console.log('[COMPLETE STEP SUCCESS]', {
                orderNumber: order.orderNumber,
                orderId: String(order._id),
                stepId: String(step._id),
                processName: step.processName,
                statusAfter: step.status,
                orderStatus: order.status,
                finalizationBlockedReason: finalizationDiagnostics.blockedReason ?? null,
            });
            responseData = {
                orderId: order._id,
                orderNumber: order.orderNumber,
                stepId: step._id,
                processName: step.processName,
                status: step.status,
                orderStatus: order.status,
                finalGoodQuantity: Number(order.finalGoodQuantity ?? 0),
                finalizationBlockedReason: productionFinished
                    ? undefined
                    : finalizationDiagnostics.blockedReason,
                quantityProcessed: Number(step.quantityProcessed ?? 0),
                quantityGood: Number(step.quantityGood ?? 0),
                quantityScrap: Number(step.quantityScrap ?? 0),
            };
        });
        return res.json({
            success: true,
            message: responseData?.orderStatus === 'completed'
                ? 'Proses dan produksi selesai. Barang baik otomatis masuk ke Finished Goods.'
                : responseData?.finalizationBlockedReason
                    ? `Proses selesai, tetapi FG belum dibuat: ${responseData.finalizationBlockedReason}`
                    : 'Proses ditandai selesai tanpa mencatat hasil baru.',
            data: responseData,
        });
    }
    catch (error) {
        const err = error;
        const status = err.status ?? 500;
        console.error('[COMPLETE STEP FAILED]', {
            orderId,
            stepId,
            status,
            message: err.message,
            error,
        });
        return res.status(status).json({
            success: false,
            message: err.message || 'Gagal menyelesaikan proses.',
        });
    }
    finally {
        await session.endSession();
    }
});
router.post('/:id/steps/:stepId/results', async (req, res) => {
    const orderId = String(req.params.id ?? ''), stepId = String(req.params.stepId ?? '');
    if (!isValidId(orderId) || !isValidId(stepId))
        return res.status(400).json({
            success: false,
            message: 'ID production order atau step tidak valid.',
        });
    if (!req.user?.userId || !isValidId(req.user.userId))
        return res
            .status(401)
            .json({ success: false, message: 'Akun pengguna tidak valid.' });
    const actorRole = String(req.user.role ?? '');
    if (!['operator', 'admin', 'admin-produksi'].includes(actorRole)) {
        return res.status(403).json({
            success: false,
            message: 'Tidak memiliki izin mencatat hasil produksi.',
        });
    }
    const parsed = productionResultSchema.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({
            success: false,
            message: 'Data hasil produksi tidak valid.',
            errors: parsed.error.issues,
        });
    const input = parsed.data;
    for (const a of input.allocations)
        if (a.inputLot && !isValidId(a.inputLot))
            return res
                .status(400)
                .json({ success: false, message: 'Input lot ID tidak valid.' });
    const previous = (await ProductionResultModel.findOne({
        idempotencyKey: input.idempotencyKey,
    }).lean());
    if (previous)
        return String(previous.productionOrder) === orderId &&
            String(previous.stepId) === stepId
            ? res.status(200).json({
                success: true,
                message: 'Hasil produksi sudah pernah dicatat.',
                data: previous,
            })
            : res.status(409).json({
                success: false,
                message: 'Idempotency key sudah digunakan oleh event lain.',
            });
    const session = await mongoose.startSession();
    try {
        // withTransaction mutates this value inside its callback, which TypeScript
        // cannot track for control-flow narrowing outside the callback.
        let resultResponse = {};
        await session.withTransaction(async () => {
            const order = (await ProductionOrderModel.findById(orderId).session(session));
            if (!order)
                throw httpError(404, 'Production Order tidak ditemukan.');
            const step = order.steps.find((s) => String(s._id) === stepId);
            if (!step)
                throw httpError(404, 'Production Step tidak ditemukan.');
            if (order.status === 'cancelled')
                throw httpError(409, 'Production Order sudah dibatalkan.');
            const operatorId = String(req.user.userId);
            const hasOpenOperatorLotAssignment = actorRole === 'operator' &&
                (step.assignments ?? []).some((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
                    assignment.lotId != null &&
                    !assignment.completedAt);
            if (order.status === 'completed' && !hasOpenOperatorLotAssignment)
                throw httpError(409, 'Production Order sudah selesai.');
            if (step.status === 'cancelled')
                throw httpError(409, 'Step yang dibatalkan tidak dapat menerima hasil.');
            if (actorRole === 'operator') {
                await restoreLinkedTransferAssignments(order, step, operatorId, session);
            }
            const operatorOwnsStep = actorRole === 'operator' &&
                String(step.ownerOperator ?? '') === operatorId;
            const operatorHasLotAssignment = (step.assignments ?? []).some((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
                assignment.lotId != null);
            if (actorRole === 'operator' &&
                !operatorOwnsStep &&
                !operatorHasLotAssignment) {
                throw httpError(403, 'Operator hanya dapat mencatat lot yang ditugaskan kepadanya.');
            }
            // Data lama mungkin telanjur berstatus completed meskipun masih ada input.
            // Izinkan pencatatan lanjutan hanya jika stok input eligible memang tersisa.
            if (step.status === 'completed') {
                const remainingInputLot = await ProductionLotModel.findOne(actorRole === 'operator'
                    ? operatorEligibleInputLotFilter(order._id, step, operatorId)
                    : eligibleInputLotFilter(order._id, step))
                    .session(session)
                    .lean();
                if (!remainingInputLot)
                    throw httpError(409, 'Step sudah selesai dan tidak memiliki input tersisa.');
            }
            const allocations = [];
            const seenLots = new Set();
            const assignmentQuantityByLot = new Map();
            const completingLotIds = new Set(input.completeStep
                ? input.allocations
                    .map((allocation) => allocation.inputLot)
                    .filter((lotId) => Boolean(lotId))
                : []);
            if (actorRole === 'operator') {
                for (const assignment of step.assignments ?? []) {
                    if (String(assignment.assignedOperator ?? '') !== operatorId)
                        continue;
                    const lotId = String(assignment.lotId ?? '');
                    if (!lotId)
                        continue;
                    if (input.completeStep && !completingLotIds.has(lotId))
                        continue;
                    assignmentQuantityByLot.set(lotId, (assignmentQuantityByLot.get(lotId) ?? 0) +
                        Math.max(0, Number(assignment.quantity ?? 0)));
                }
            }
            const priorStepResults = actorRole === 'operator' && assignmentQuantityByLot.size > 0
                ? (await ProductionResultModel.find({
                    productionOrder: order._id,
                    stepId: step._id,
                    operator: new mongoose.Types.ObjectId(operatorId),
                })
                    .select('allocations')
                    .session(session)
                    .lean())
                : [];
            const processedByLot = new Map();
            for (const result of priorStepResults) {
                for (const allocation of result.allocations ?? []) {
                    const lotId = String(allocation.inputLot ?? '');
                    processedByLot.set(lotId, (processedByLot.get(lotId) ?? 0) +
                        Math.max(0, Number(allocation.quantityProcessed ?? 0)));
                }
            }
            const currentProcessedByLot = new Map();
            let hasDeferredSiblingAssignments = false;
            let inspectedQuantity = 0, goodQuantity = 0, scrapQuantity = 0;
            for (const [index, a] of input.allocations.entries()) {
                const inputLotFilter = {
                    productionOrder: order._id,
                    product: order.product,
                    status: 'active',
                };
                if (a.inputLot)
                    inputLotFilter._id = a.inputLot;
                else if (step.dependsOn.length === 0)
                    inputLotFilter.sourceStepId = null;
                if (actorRole === 'operator') {
                    const assignedLotIds = (step.assignments ?? [])
                        .filter((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
                        assignment.lotId != null)
                        .map((assignment) => assignment.lotId);
                    inputLotFilter.$or = [
                        { assignedOperator: new mongoose.Types.ObjectId(operatorId) },
                        ...(assignedLotIds.length
                            ? [{ _id: { $in: assignedLotIds } }]
                            : []),
                        ...(operatorOwnsStep ? [{ assignedOperator: null }] : []),
                    ];
                }
                const inputLot = a.inputLot || step.dependsOn.length === 0
                    ? await ProductionLotModel.findOne(inputLotFilter).session(session)
                    : null;
                if (!inputLot)
                    throw httpError(400, 'Input lot wajib valid untuk step ini.');
                const lotKey = String(inputLot._id);
                const inputLotIsAssignedToOperator = actorRole === 'operator' &&
                    (String(inputLot.assignedOperator ?? '') === operatorId ||
                        (step.assignments ?? []).some((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
                            String(assignment.lotId ?? '') === lotKey));
                if (seenLots.has(lotKey))
                    throw httpError(400, 'Input lot yang sama tidak boleh muncul lebih dari sekali; gabungkan quantity dalam satu allocation.');
                seenLots.add(lotKey);
                if (assignmentQuantityByLot.has(lotKey)) {
                    const taskRemaining = Math.max(0, (assignmentQuantityByLot.get(lotKey) ?? 0) -
                        (processedByLot.get(lotKey) ?? 0));
                    if (a.quantityProcessed > taskRemaining)
                        throw httpError(409, `Jumlah proses melebihi sisa tugas lot (${taskRemaining} unit).`);
                    currentProcessedByLot.set(lotKey, a.quantityProcessed);
                }
                if (step.dependsOn.length === 0 &&
                    inputLot.sourceStepId != null &&
                    !inputLotIsAssignedToOperator)
                    throw httpError(400, 'Step pertama harus menggunakan root lot.');
                if (step.dependsOn.length > 0 &&
                    (!(step.dependsOn ?? []).some((id) => String(id) === String(inputLot.sourceStepId)) ||
                        inputLot.sourceResult == null) &&
                    !inputLotIsAssignedToOperator)
                    throw httpError(400, 'Input lot bukan keluaran produksi yang valid dari dependency step yang sesuai.');
                if (actorRole === 'operator' &&
                    String(inputLot.assignedOperator ?? '') === operatorId &&
                    (step.dependsOn ?? []).some((dependencyId) => String(dependencyId) === String(inputLot.sourceStepId))) {
                    // Jika operator mencatat lot transfer dari kartunya, tautkan transfer
                    // ke proses aktual agar riwayat tidak tetap berstatus menunggu dipilih.
                    const pendingTransfer = (await ProductionTransferModel.findOne({
                        productionOrder: order._id,
                        targetLot: inputLot._id,
                        assignedOperator: new mongoose.Types.ObjectId(operatorId),
                        targetStepId: null,
                    }).session(session));
                    if (pendingTransfer) {
                        pendingTransfer.targetStepId = step._id;
                        await pendingTransfer.save({ session });
                        step.assignments ??= [];
                        const alreadyAssigned = step.assignments.some((assignment) => String(assignment.lotId ?? '') === lotKey &&
                            String(assignment.assignedOperator ?? '') === operatorId);
                        if (!alreadyAssigned) {
                            step.assignments.push({
                                assignedBy: pendingTransfer.transferredBy,
                                assignedOperator: new mongoose.Types.ObjectId(operatorId),
                                lotId: inputLot._id,
                                quantity: Number(pendingTransfer.quantity ?? inputLot.quantity ?? 0),
                                sourceTransfer: pendingTransfer._id,
                                assignedAt: pendingTransfer.transferredAt ?? new Date(),
                                notes: pendingTransfer.notes ?? '',
                            });
                        }
                    }
                }
                const assignedTaskQuantity = assignmentQuantityByLot.get(lotKey);
                if (assignedTaskQuantity == null) {
                    const consumed = await ProductionLotModel.updateOne({
                        _id: inputLot._id,
                        availableQuantity: { $gte: a.quantityProcessed },
                        status: 'active',
                    }, { $inc: { availableQuantity: -a.quantityProcessed } }, { session });
                    if (consumed.modifiedCount !== 1)
                        throw httpError(409, `Stok lot ${inputLot.lotCode} tidak mencukupi.`);
                }
                else if (input.completeStep) {
                    const totalForThisTask = (processedByLot.get(lotKey) ?? 0) +
                        (currentProcessedByLot.get(lotKey) ?? 0);
                    if (totalForThisTask !== assignedTaskQuantity)
                        throw httpError(409, `Sisa ${Math.max(0, assignedTaskQuantity - totalForThisTask)} unit pada tugas proses ini belum dicatat.`);
                    const hasPendingSibling = (order.steps ?? []).some((otherStep) => String(otherStep._id) !== String(step._id) &&
                        (otherStep.assignments ?? []).some((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
                            String(assignment.lotId ?? '') === lotKey &&
                            !assignment.completedAt));
                    if (hasPendingSibling) {
                        hasDeferredSiblingAssignments = true;
                    }
                    else {
                        const consumed = await ProductionLotModel.updateOne({
                            _id: inputLot._id,
                            availableQuantity: { $gte: assignedTaskQuantity },
                            status: 'active',
                        }, { $inc: { availableQuantity: -assignedTaskQuantity } }, { session });
                        if (consumed.modifiedCount !== 1)
                            throw httpError(409, `Stok lot ${inputLot.lotCode} tidak mencukupi.`);
                    }
                }
                const prefix = sanitizeLotCode(`${order.orderNumber}-S${step.sequence}-${input.idempotencyKey}-A${index}`);
                let goodLotId = null, scrapLotId = null;
                if (a.goodQuantity > 0) {
                    const lot = new ProductionLotModel({
                        productionOrder: order._id,
                        product: order.product,
                        assignedOperator: actorRole === 'operator'
                            ? new mongoose.Types.ObjectId(operatorId)
                            : null,
                        lotCode: `${prefix}-G`,
                        parentLot: inputLot._id,
                        sourceStepId: step._id,
                        sourceResult: null,
                        quantity: a.goodQuantity,
                        availableQuantity: a.goodQuantity,
                        status: 'active',
                        notes: input.notes,
                    });
                    await lot.save({ session });
                    goodLotId = lot._id;
                }
                if (a.scrapQuantity > 0) {
                    const lot = new ProductionLotModel({
                        productionOrder: order._id,
                        product: order.product,
                        assignedOperator: actorRole === 'operator'
                            ? new mongoose.Types.ObjectId(operatorId)
                            : null,
                        lotCode: `${prefix}-X`,
                        parentLot: inputLot._id,
                        sourceStepId: step._id,
                        sourceResult: null,
                        quantity: a.scrapQuantity,
                        availableQuantity: 0,
                        status: 'scrap',
                        notes: input.notes,
                    });
                    await lot.save({ session });
                    scrapLotId = lot._id;
                }
                allocations.push({
                    inputLot: inputLot._id,
                    quantityProcessed: a.quantityProcessed,
                    goodQuantity: a.goodQuantity,
                    scrapQuantity: a.scrapQuantity,
                    goodLot: goodLotId,
                    scrapLot: scrapLotId,
                });
                inspectedQuantity += a.quantityProcessed;
                goodQuantity += a.goodQuantity;
                scrapQuantity += a.scrapQuantity;
            }
            // Jangan izinkan tombol Selesai proses menutup proses bila masih ada
            // input aktif yang belum diproses. Transaksi akan rollback bila ditolak.
            if (input.completeStep && assignmentQuantityByLot.size > 0) {
                for (const [lotId, assignedQuantity] of assignmentQuantityByLot) {
                    const totalProcessed = (processedByLot.get(lotId) ?? 0) +
                        (currentProcessedByLot.get(lotId) ?? 0);
                    if (totalProcessed !== assignedQuantity)
                        throw httpError(409, `Tugas proses belum lengkap: lot masih memiliki ${Math.max(0, assignedQuantity - totalProcessed)} unit yang belum dicatat.`);
                }
            }
            if (input.completeStep && !hasDeferredSiblingAssignments) {
                const remainingInputFilter = actorRole === 'operator'
                    ? operatorEligibleInputLotFilter(order._id, step, operatorId)
                    : eligibleInputLotFilter(order._id, step);
                if (actorRole === 'operator' && assignmentQuantityByLot.size > 0) {
                    remainingInputFilter._id = {
                        $in: [...assignmentQuantityByLot.keys()].map((lotId) => new mongoose.Types.ObjectId(lotId)),
                    };
                }
                const remainingInputLot = await ProductionLotModel.findOne(remainingInputFilter)
                    .session(session)
                    .lean();
                if (remainingInputLot) {
                    throw httpError(409, `Proses belum bisa diselesaikan karena lot input ${remainingInputLot.lotCode} masih memiliki ${Number(remainingInputLot.availableQuantity ?? 0)} unit belum diproses. Pencatatan ini dibatalkan dan tidak disimpan. Gunakan Simpan hasil untuk menyimpan hasil parsial, lanjutkan memproses sisa input, lalu pilih Selesai proses saat seluruh input sudah habis diproses.`);
                }
            }
            const productionResult = new ProductionResultModel({
                productionOrder: order._id,
                stepId: step._id,
                sequence: step.sequence,
                process: step.process,
                operator: new mongoose.Types.ObjectId(req.user.userId),
                inspectedQuantity,
                goodQuantity,
                scrapQuantity,
                allocations,
                notes: input.notes,
                recordedAt: new Date(),
                idempotencyKey: input.idempotencyKey,
            });
            await productionResult.save({ session });
            const outputIds = allocations.flatMap((a) => [a.goodLot, a.scrapLot].filter(Boolean));
            if (outputIds.length)
                await ProductionLotModel.updateMany({ _id: { $in: outputIds } }, { $set: { sourceResult: productionResult._id } }, { session });
            step.quantityProcessed =
                Number(step.quantityProcessed ?? 0) + inspectedQuantity;
            step.quantityGood = Number(step.quantityGood ?? 0) + goodQuantity;
            step.quantityScrap = Number(step.quantityScrap ?? 0) + scrapQuantity;
            step.startedAt ??= new Date();
            if (actorRole === 'operator' && !input.completeStep) {
                const recordedInputLotIds = new Set(allocations.map((allocation) => String(allocation.inputLot)));
                for (const assignment of step.assignments ?? []) {
                    if (String(assignment.assignedOperator ?? '') === operatorId &&
                        recordedInputLotIds.has(String(assignment.lotId ?? ''))) {
                        // Menyimpan hasil saja tidak menutup tugas lot ini.
                        assignment.completedAt = null;
                    }
                }
            }
            if (input.completeStep) {
                const completedAt = new Date();
                if (actorRole === 'operator' && assignmentQuantityByLot.size > 0) {
                    for (const assignment of step.assignments ?? []) {
                        if (String(assignment.assignedOperator ?? '') === operatorId &&
                            assignment.lotId &&
                            assignmentQuantityByLot.has(String(assignment.lotId))) {
                            assignment.completedAt = completedAt;
                        }
                    }
                    const outstandingAssignments = (step.assignments ?? []).some((assignment) => assignment.lotId && !assignment.completedAt);
                    step.status = outstandingAssignments
                        ? 'partially_completed'
                        : 'completed';
                    step.completedAt = outstandingAssignments ? null : completedAt;
                }
                else {
                    const anyRemainingInput = hasDeferredSiblingAssignments
                        ? null
                        : await ProductionLotModel.findOne(actorRole === 'operator'
                            ? operatorEligibleInputLotFilter(order._id, step, operatorId)
                            : eligibleInputLotFilter(order._id, step))
                            .session(session)
                            .lean();
                    step.status = anyRemainingInput ? 'partially_completed' : 'completed';
                    step.completedAt = anyRemainingInput ? null : completedAt;
                }
            }
            else {
                step.status = 'partially_completed';
                step.completedAt = null;
            }
            order.status = 'in_progress';
            const productionFinished = input.completeStep
                ? await finalizeProductionOrderIfReady(order, session)
                : false;
            if (!productionFinished)
                await order.save({ session });
            resultResponse = { result: productionResult, productionOrder: order };
        });
        return res.status(201).json({
            success: true,
            message: resultResponse.productionOrder?.status === 'completed'
                ? 'Hasil dicatat. Produksi selesai dan barang baik sudah masuk ke Finished Goods.'
                : 'Hasil produksi berhasil dicatat.',
            data: resultResponse,
        });
    }
    catch (error) {
        const err = error;
        if (err.code === 11000) {
            const duplicate = (await ProductionResultModel.findOne({
                idempotencyKey: input.idempotencyKey,
            }).lean());
            if (duplicate &&
                String(duplicate.productionOrder) === orderId &&
                String(duplicate.stepId) === stepId)
                return res.status(200).json({
                    success: true,
                    message: 'Hasil produksi sudah pernah dicatat.',
                    data: duplicate,
                });
            return res.status(409).json({
                success: false,
                message: 'Terjadi konflik idempotency key atau lotCode.',
            });
        }
        const status = err.status ?? 500;
        if (status === 500)
            console.error('Gagal mencatat hasil produksi:', error);
        return res.status(status).json({
            success: false,
            message: err.message || 'Gagal mencatat hasil produksi.',
        });
    }
    finally {
        await session.endSession();
    }
});
/**
 * POST /:id/steps/:stepId/complete-production
 * Finalisasi Production Order setelah semua proses terminal selesai.
 * Barang baik dari lot proses terakhir masuk ke inventori tepat satu kali.
 */
router.post('/:id/steps/:stepId/complete-production', async (req, res) => {
    const orderId = String(req.params.id ?? '');
    const stepId = String(req.params.stepId ?? '');
    if (!isValidId(orderId) || !isValidId(stepId)) {
        return res.status(400).json({
            success: false,
            message: 'ID production order atau step tidak valid.',
        });
    }
    if (!req.user?.userId || !isValidId(req.user.userId)) {
        return res
            .status(401)
            .json({ success: false, message: 'Akun pengguna tidak valid.' });
    }
    const actorRole = String(req.user.role ?? '');
    if (!['operator', 'admin', 'admin-produksi'].includes(actorRole)) {
        return res.status(403).json({
            success: false,
            message: 'Tidak memiliki izin menyelesaikan produksi.',
        });
    }
    const session = await mongoose.startSession();
    try {
        let responseData = null;
        let alreadyCompleted = false;
        await session.withTransaction(async () => {
            const order = (await ProductionOrderModel.findById(orderId).session(session));
            if (!order)
                throw httpError(404, 'Production Order tidak ditemukan.');
            const steps = order.steps ?? [];
            const selectedStep = steps.find((step) => String(step._id) === stepId);
            if (!selectedStep)
                throw httpError(404, 'Proses tidak ditemukan pada Production Order.');
            if (actorRole === 'operator' &&
                String(selectedStep.ownerOperator ?? '') !== String(req.user.userId) &&
                !(selectedStep.assignments ?? []).some((assignment) => String(assignment.assignedOperator ?? '') ===
                    String(req.user.userId) &&
                    assignment.lotId != null)) {
                throw httpError(403, 'Operator hanya dapat menyelesaikan produksi dari proses yang dimilikinya.');
            }
            if (order.status === 'completed') {
                alreadyCompleted = true;
                responseData = {
                    orderId: order._id,
                    orderNumber: order.orderNumber,
                    finalGoodQuantity: Number(order.finalGoodQuantity ?? 0),
                    status: order.status,
                };
                return;
            }
            if (order.status === 'cancelled')
                throw httpError(409, 'Production Order yang dibatalkan tidak dapat diselesaikan.');
            if (!steps.length)
                throw httpError(409, 'Production Order tidak memiliki proses.');
            if (!steps.every((step) => ['completed', 'cancelled'].includes(String(step.status)))) {
                throw httpError(409, 'Semua proses wajib selesai atau dibatalkan sebelum produksi difinalisasi.');
            }
            const unfinishedLotAssignment = steps.find((step) => (step.assignments ?? []).some((assignment) => assignment.lotId != null && !assignment.completedAt));
            if (unfinishedLotAssignment) {
                throw httpError(409, `Proses ${String(unfinishedLotAssignment.processName ?? unfinishedLotAssignment.sequence ?? '')} masih memiliki lot yang belum diselesaikan.`);
            }
            if (!steps.some((step) => step.status === 'completed')) {
                throw httpError(409, 'Tidak ada proses selesai yang dapat menghasilkan barang jadi.');
            }
            // Transfer masih menjadi pekerjaan terbuka walaupun penerima belum
            // memilih proses. Jangan mengakhiri PO dan menutup lotnya lebih dulu.
            const pendingTransfers = (await ProductionTransferModel.find({
                productionOrder: order._id,
                targetLot: { $ne: null },
            })
                .select('targetLot')
                .session(session)
                .lean());
            const pendingLotIds = pendingTransfers.map((transfer) => transfer.targetLot);
            const pendingLot = pendingLotIds.length
                ? await ProductionLotModel.findOne({
                    _id: { $in: pendingLotIds },
                    status: 'active',
                    availableQuantity: { $gt: 0 },
                })
                    .session(session)
                    .lean()
                : null;
            if (pendingLot) {
                throw httpError(409, `Produksi belum dapat difinalisasi: lot transfer ${String(pendingLot.lotCode ?? '')} masih menunggu dipilih proses.`);
            }
            const availableOutputLots = (await ProductionLotModel.find({
                productionOrder: order._id,
                sourceResult: { $ne: null },
                status: 'active',
                availableQuantity: { $gt: 0 },
            })
                .select('_id parentLot sourceResult availableQuantity')
                .session(session)
                .lean());
            const outputLotIds = availableOutputLots.map((lot) => lot._id);
            const outputChildren = outputLotIds.length
                ? (await ProductionLotModel.find({
                    productionOrder: order._id,
                    parentLot: { $in: outputLotIds },
                    sourceResult: { $ne: null },
                })
                    .select('parentLot')
                    .session(session)
                    .lean())
                : [];
            const parentOutputLotIds = new Set(outputChildren.map((lot) => String(lot.parentLot ?? '')));
            const finalLots = availableOutputLots.filter((lot) => !parentOutputLotIds.has(String(lot._id)));
            const unprocessedLot = await ProductionLotModel.findOne({
                productionOrder: order._id,
                status: 'active',
                availableQuantity: { $gt: 0 },
                _id: { $nin: finalLots.map((lot) => lot._id) },
            })
                .session(session)
                .lean();
            if (unprocessedLot) {
                throw httpError(409, `Produksi belum dapat difinalisasi: lot input ${String(unprocessedLot.lotCode ?? '')} masih memiliki ${Number(unprocessedLot.availableQuantity ?? 0)} unit.`);
            }
            const finalGoodQuantity = getUniqueFinishedGoodQuantity(finalLots);
            logFinishedGoodCalculation(order, finalLots, finalGoodQuantity, 'admin-finalization');
            // Idempotensi inventori ditentukan oleh StockMovement, bukan oleh
            // order.finalGoodQuantity. Field kuantitas akhir adalah hasil produksi,
            // bukan penanda bahwa inventori sudah pernah ditambah.
            const finalMovementKey = `production-order-final:${String(order._id)}`;
            const existingFinalMovement = await StockMovementModel.findOne({
                idempotencyKey: finalMovementKey,
            })
                .session(session)
                .lean();
            const quantityToAdd = existingFinalMovement ? 0 : finalGoodQuantity;
            if (quantityToAdd > 0) {
                await FinishedGoodsInventoryModel.updateOne({ product: order.product }, {
                    $inc: { quantity: quantityToAdd },
                    $setOnInsert: { allocatedQuantity: 0 },
                }, { upsert: true, session, setDefaultsOnInsert: true });
                await StockMovementModel.create([
                    {
                        product: order.product,
                        type: 'IN',
                        quantity: quantityToAdd,
                        referenceType: 'production_order',
                        referenceId: order._id,
                        referenceItemId: null,
                        idempotencyKey: finalMovementKey,
                    },
                ], { session });
            }
            if (finalLots.length > 0) {
                await ProductionLotModel.updateMany({
                    _id: { $in: finalLots.map((lot) => lot._id) },
                    status: 'active',
                }, { $set: { status: 'finished', availableQuantity: 0 } }, { session });
            }
            order.finalGoodQuantity = finalGoodQuantity;
            order.shortfallQuantity = Math.max(0, Number(order.quantity ?? 0) - finalGoodQuantity);
            order.status = 'completed';
            order.completedAt = new Date();
            await order.save({ session });
            responseData = {
                orderId: order._id,
                orderNumber: order.orderNumber,
                finalGoodQuantity,
                shortfallQuantity: order.shortfallQuantity,
                status: order.status,
            };
        });
        return res.json({
            success: true,
            message: alreadyCompleted
                ? 'Produksi sudah pernah diselesaikan; inventori tidak ditambah ulang.'
                : 'Produksi selesai dan barang baik sudah dimasukkan ke inventori.',
            data: responseData,
        });
    }
    catch (error) {
        const err = error;
        if (err.code === 11000) {
            return res.status(409).json({
                success: false,
                message: 'Finalisasi terdeteksi duplikat. Muat ulang data sebelum mencoba lagi.',
            });
        }
        const status = err.status ?? 500;
        if (status === 500)
            console.error('Complete production order:', error);
        return res.status(status).json({
            success: false,
            message: err.message || 'Gagal menyelesaikan produksi.',
        });
    }
    finally {
        await session.endSession();
    }
});
router.delete('/:id', async (req, res) => {
    const id = String(req.params.id ?? '');
    if (!isValidId(id))
        return res
            .status(400)
            .json({ success: false, message: 'ID production order tidak valid.' });
    try {
        const order = await ProductionOrderModel.findById(id);
        if (!order)
            return res
                .status(404)
                .json({ success: false, message: 'Production order tidak ditemukan.' });
        const activity = order.steps.some((s) => s.quantityProcessed > 0 ||
            ['in_progress', 'partially_completed', 'completed'].includes(s.status));
        if (order.status !== 'planned' || activity)
            return res.status(409).json({
                success: false,
                message: 'Production Order tidak bisa dihapus setelah produksi dimulai.',
            });
        await ProductionLotModel.deleteMany({
            productionOrder: order._id,
            sourceStepId: null,
        });
        await order.deleteOne();
        return res.json({
            success: true,
            message: 'Production order berhasil dihapus.',
            data: null,
        });
    }
    catch (error) {
        console.error('Delete production order:', error);
        return res
            .status(500)
            .json({ success: false, message: 'Gagal menghapus production order.' });
    }
});
export default router;
//# sourceMappingURL=production-orders.routes.js.map