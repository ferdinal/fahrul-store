import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { ProductionLotModel, ProductionOrderModel, ProductionResultModel, ProductionTransferModel, User, } from '@fahrul-store/database';
import { authenticate, } from '../middlewares/auth.middleware.js';
const router = Router();
router.use(authenticate);
// Operator tetap memiliki akses penuh ke seluruh endpoint Operator.
// Admin dan Admin Produksi hanya diberi akses untuk melihat daftar Operator
// dan membuat transfer dari halaman Admin Produksi.
router.use((req, res, next) => {
    const role = req.user?.role;
    const isProductionAdmin = role === 'admin' || role === 'admin-produksi';
    if (role === 'operator') {
        return next();
    }
    const isAdminOperatorLookup = isProductionAdmin &&
        req.method === 'GET' &&
        req.path.replace(/\/$/, '') === '/operators';
    const isAdminTransfer = isProductionAdmin &&
        req.method === 'POST' &&
        /^\/orders\/[^/]+\/steps\/[^/]+\/assignments\/?$/.test(req.path);
    if (isAdminOperatorLookup || isAdminTransfer) {
        return next();
    }
    return res.status(403).json({
        success: false,
        message: 'Anda tidak memiliki akses ke fitur Operator.',
    });
});
const oid = (value) => new mongoose.Types.ObjectId(value);
const transferSchema = z
    .object({
    targetOperatorIds: z
        .array(z.string().refine(mongoose.isValidObjectId))
        .min(1)
        .max(50)
        .refine((ids) => new Set(ids).size === ids.length, 'Operator penerima tidak boleh duplikat.'),
    sourceLotId: z.string().refine(mongoose.isValidObjectId),
    quantity: z.number().int().positive().safe(),
    idempotencyKey: z.string().trim().min(1).max(150),
    notes: z.string().trim().max(2000).optional().default(''),
})
    .strict();
function httpError(status, message) {
    return Object.assign(new Error(message), { status });
}
function serializeStep(step) {
    return {
        _id: step._id,
        process: step.process,
        processName: step.processName,
        processCode: step.processCode,
        sequence: step.sequence,
        dependsOn: step.dependsOn ?? [],
        status: step.status,
        assignments: step.assignments ?? [],
        ownerOperator: step.ownerOperator ?? null,
        claimedAt: step.claimedAt ?? null,
        startedAt: step.startedAt ?? null,
        completedAt: step.completedAt ?? null,
        quantityProcessed: step.quantityProcessed ?? 0,
        quantityGood: step.quantityGood ?? 0,
        quantityScrap: step.quantityScrap ?? 0,
    };
}
function serializeOrder(order) {
    return {
        _id: order._id,
        orderNumber: order.orderNumber,
        quantity: order.quantity,
        product: order.product,
        batch: order.batch,
        status: order.status,
        steps: (order.steps ?? []).map((step) => serializeStep(step)),
    };
}
function isAssigned(step, operatorId) {
    return (step.assignments ?? []).some((assignment) => String(assignment.assignedOperator ?? '') === operatorId);
}
// Assignment dicatat pada proses yang memang dikirim ke operator.
function isOrderAssigned(order, operatorId) {
    return (order.steps ?? []).some((step) => isAssigned(step, operatorId));
}
function restoreDirectAssignmentsFromLots(order, assignedLots, operatorId) {
    const initialSteps = (order.steps ?? [])
        .filter((step) => !(step.dependsOn ?? []).length)
        .sort((a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0));
    // Assignment awal admin hanya ditujukan ke proses tanpa dependency.
    // Pulihkan dari lot hanya bila proses awalnya tunggal, agar lot tidak
    // tertaut secara spekulatif ke beberapa proses.
    if (initialSteps.length !== 1)
        return;
    const step = initialSteps[0];
    step.assignments ??= [];
    for (const lot of assignedLots) {
        const lotId = String(lot._id);
        if (step.assignments.some((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
            String(assignment.lotId ?? '') === lotId))
            continue;
        step.assignments.push({
            assignedOperator: oid(operatorId),
            lotId: lot._id,
            quantity: Number(lot.quantity ?? 0),
            assignedAt: lot.createdAt ?? new Date(),
            claimedAt: null,
            completedAt: null,
            sourceTransfer: null,
        });
    }
}
async function hasIncomingTransferForStep(orderId, step, operatorId) {
    const dependencyIds = (step.dependsOn ?? [])
        .map(String)
        .filter(mongoose.isValidObjectId);
    if (dependencyIds.length === 0)
        return false;
    return Boolean(await ProductionTransferModel.exists({
        productionOrder: orderId,
        assignedOperator: oid(operatorId),
        targetStepId: null,
        sourceStepId: { $in: dependencyIds.map(oid) },
    }));
}
function stepInputLotQuery(orderId, step) {
    const dependencies = (step.dependsOn ?? []).map(String);
    if (!dependencies.length) {
        return {
            productionOrder: orderId,
            sourceStepId: null,
            status: 'active',
            availableQuantity: { $gt: 0 },
        };
    }
    return {
        productionOrder: orderId,
        sourceStepId: { $in: dependencies.map(oid) },
        sourceResult: { $ne: null },
        status: 'active',
        availableQuantity: { $gt: 0 },
    };
}
function operatorInputLotQuery(orderId, step, operatorId, requireAvailable = true) {
    const dependencies = (step.dependsOn ?? []).map(String);
    const assignedLotIds = (step.assignments ?? [])
        .filter((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
        assignment.lotId != null)
        .map((assignment) => assignment.lotId);
    // Assignment memberi hak operator atas tugas, tetapi tidak boleh melewati
    // urutan proses. Proses lanjutan hanya menerima output dari dependency-nya.
    const eligibleSources = assignedLotIds.length
        ? [{ _id: { $in: assignedLotIds } }]
        : [];
    eligibleSources.push({
        ...(dependencies.length
            ? {
                sourceStepId: { $in: dependencies.map(oid) },
                sourceResult: { $ne: null },
            }
            : { sourceStepId: null }),
        status: 'active',
        ...(requireAvailable ? { availableQuantity: { $gt: 0 } } : {}),
    });
    return {
        productionOrder: orderId,
        // Kartu riwayat tetap perlu menampilkan lot yang ditugaskan langsung
        // meskipun lot sudah berstatus finished setelah proses terakhir selesai.
        ...(requireAvailable ? { status: 'active' } : {}),
        ...(requireAvailable ? { availableQuantity: { $gt: 0 } } : {}),
        $or: eligibleSources,
    };
}
function getDownstreamStepIds(steps, sourceStepId) {
    const downstream = new Set();
    let changed = true;
    while (changed) {
        changed = false;
        for (const step of steps) {
            const stepId = String(step._id);
            if (stepId === sourceStepId || downstream.has(stepId))
                continue;
            const dependsOn = (step.dependsOn ?? []).map(String);
            if (dependsOn.some((dependencyId) => dependencyId === sourceStepId || downstream.has(dependencyId))) {
                downstream.add(stepId);
                changed = true;
            }
        }
    }
    return downstream;
}
function getCompletedStepIdsForLot(lotId, lots, results) {
    const lotsById = new Map(lots.map((lot) => [String(lot._id), lot]));
    const resultsById = new Map(results.map((result) => [String(result._id), result]));
    const processedQuantityByInputLot = new Map();
    for (const result of results) {
        const stepId = String(result.stepId ?? '');
        if (!stepId)
            continue;
        for (const allocation of result.allocations ?? []) {
            const inputLotId = String(allocation.inputLot ?? '');
            if (!inputLotId)
                continue;
            const quantities = processedQuantityByInputLot.get(inputLotId) ?? new Map();
            quantities.set(stepId, (quantities.get(stepId) ?? 0) +
                Math.max(0, Number(allocation.quantityProcessed ?? 0)));
            processedQuantityByInputLot.set(inputLotId, quantities);
        }
    }
    const completedStepIds = new Set();
    const visitedLotIds = new Set();
    const visitLot = (currentLotId) => {
        const id = String(currentLotId ?? '');
        if (!id || visitedLotIds.has(id))
            return;
        visitedLotIds.add(id);
        const lot = lotsById.get(id);
        if (!lot)
            return;
        if (lot.parentLot != null)
            visitLot(lot.parentLot);
        // Beberapa proses bisa dikerjakan dari lot input yang sama. Ikut hitung
        // hasil proses lain pada lot tersebut, tetapi hanya jika seluruh kuantitas
        // lot sudah diproses pada step itu.
        if (lot.sourceResult != null) {
            for (const [stepId, processedQuantity] of processedQuantityByInputLot.get(id) ?? []) {
                if (processedQuantity >= Number(lot.quantity ?? 0)) {
                    completedStepIds.add(stepId);
                }
            }
        }
        const result = resultsById.get(String(lot.sourceResult ?? ''));
        if (!result)
            return;
        if (result.stepId != null)
            completedStepIds.add(String(result.stepId));
        for (const allocation of result.allocations ?? []) {
            if (allocation.inputLot != null)
                visitLot(allocation.inputLot);
        }
    };
    visitLot(lotId);
    return completedStepIds;
}
function getAvailableTransferStepIds(steps, sourceStepId, completedStepIdsForLot) {
    const isStillNeededForLot = (step) => step.status !== 'cancelled' &&
        !completedStepIdsForLot.has(String(step._id));
    const downstreamStepIds = getDownstreamStepIds(steps, sourceStepId);
    const availableDownstreamSteps = steps.filter((step) => String(step._id) !== sourceStepId &&
        isStillNeededForLot(step) &&
        downstreamStepIds.has(String(step._id)));
    // Saat proses sumber tidak punya proses lanjutan, pilih hanya proses yang
    // belum tercatat pada lineage lot ini. Status step global tidak cukup karena
    // lot lain dalam PO yang sama bisa sudah menyelesaikan proses tersebut.
    const otherStepsStillNeededForLot = steps.filter((step) => String(step._id) !== sourceStepId &&
        isStillNeededForLot(step));
    return new Set((availableDownstreamSteps.length
        ? availableDownstreamSteps
        : otherStepsStillNeededForLot).map((step) => String(step._id)));
}
// GET /available
// Mengirim semua proses dari setiap Production Order yang ditugaskan kepada
// operator. Proses yang belum siap tetap ditampilkan dengan canStart=false,
// agar operator melihat alur proses produk secara utuh.
router.get('/available', async (req, res) => {
    const operatorId = req.user?.userId;
    if (!operatorId || !mongoose.isValidObjectId(operatorId)) {
        return res.status(401).json({
            success: false,
            message: 'Operator tidak valid.',
        });
    }
    try {
        const directAssignedLots = (await ProductionLotModel.find({
            assignedOperator: oid(operatorId),
            parentLot: { $ne: null },
            sourceStepId: null,
            sourceResult: null,
            status: 'active',
            availableQuantity: { $gt: 0 },
        })
            .select('_id productionOrder quantity createdAt')
            .lean());
        const directAssignedOrderIds = [
            ...new Set(directAssignedLots.map((lot) => String(lot.productionOrder))),
        ].filter(mongoose.isValidObjectId);
        const incomingOrderIds = await ProductionTransferModel.distinct('productionOrder', { assignedOperator: oid(operatorId), targetStepId: null });
        const orders = (await ProductionOrderModel.find({
            // Status PO bisa lebih dulu menjadi completed karena operator lain
            // menyelesaikan lotnya. Assignment lot operator lain tetap merupakan
            // tugas terbuka dan tidak boleh hilang dari daftar Baru.
            status: { $ne: 'cancelled' },
            $or: [
                { 'steps.assignments.assignedOperator': oid(operatorId) },
                { _id: { $in: incomingOrderIds } },
                { _id: { $in: directAssignedOrderIds.map(oid) } },
            ],
        })
            .populate('product', 'name')
            .populate('batch', 'batchNumber')
            .lean());
        const data = [];
        for (const order of orders) {
            restoreDirectAssignmentsFromLots(order, directAssignedLots.filter((lot) => String(lot.productionOrder) === String(order._id)), operatorId);
            const steps = (order.steps ?? []);
            if (!isOrderAssigned(order, operatorId) &&
                !incomingOrderIds.some((id) => String(id) === String(order._id)))
                continue;
            for (const step of steps) {
                const assignedToCurrentOperator = isAssigned(step, operatorId);
                const assignedToAnotherOperator = (step.assignments ?? []).some((assignment) => String(assignment.assignedOperator ?? '') !== operatorId);
                const hasTransferForStep = await hasIncomingTransferForStep(order._id, step, operatorId);
                const assignedLotIds = new Set((step.assignments ?? [])
                    .filter((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
                    assignment.lotId)
                    .map((assignment) => String(assignment.lotId)));
                const hasAssignedLot = assignedLotIds.size > 0;
                const hasOpenAssignedLot = (step.assignments ?? []).some((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
                    assignment.lotId != null &&
                    !assignment.completedAt);
                if (step.status === 'cancelled' ||
                    (step.status === 'completed' &&
                        !hasTransferForStep &&
                        !hasOpenAssignedLot) ||
                    (step.ownerOperator != null &&
                        String(step.ownerOperator) !== operatorId &&
                        !hasTransferForStep &&
                        !hasAssignedLot) ||
                    (assignedToAnotherOperator &&
                        !assignedToCurrentOperator &&
                        !hasTransferForStep))
                    continue;
                let lots = (await ProductionLotModel.find(operatorInputLotQuery(order._id, step, operatorId))
                    .select('_id lotCode availableQuantity quantity sourceStepId status sourceResult assignedOperator')
                    .lean());
                if (hasTransferForStep) {
                    const incomingLots = (await ProductionTransferModel.find({
                        productionOrder: order._id,
                        assignedOperator: oid(operatorId),
                        targetStepId: null,
                    })
                        .select('targetLot')
                        .lean());
                    const incomingLotIds = new Set(incomingLots.map((transfer) => String(transfer.targetLot)));
                    lots = lots.filter((lot) => String(lot.assignedOperator ?? '') === operatorId ||
                        incomingLotIds.has(String(lot._id)));
                }
                else if (hasAssignedLot) {
                    lots = lots.filter((lot) => assignedLotIds.has(String(lot._id)) ||
                        String(lot.assignedOperator ?? '') === operatorId);
                }
                const availableQuantity = lots.reduce((sum, lot) => sum + Number(lot.availableQuantity ?? 0), 0);
                let canStart = true;
                let blockedReason = '';
                const ownsSeparateAssignedLot = hasOpenAssignedLot && String(step.ownerOperator ?? '') !== operatorId;
                if (step.ownerOperator != null && !ownsSeparateAssignedLot) {
                    canStart = false;
                    blockedReason =
                        String(step.ownerOperator) === operatorId
                            ? 'Proses sudah menjadi tanggung jawab Anda.'
                            : 'Proses sudah diambil operator lain.';
                }
                else if (!['planned', 'partially_completed'].includes(step.status) &&
                    !(ownsSeparateAssignedLot &&
                        ['in_progress', 'completed'].includes(step.status)) &&
                    !(hasOpenAssignedLot && step.ownerOperator == null && step.status === 'completed')) {
                    canStart = false;
                    blockedReason =
                        step.status === 'completed'
                            ? 'Proses sudah selesai.'
                            : step.status === 'cancelled'
                                ? 'Proses dibatalkan.'
                                : 'Status proses belum dapat dimulai.';
                }
                else if (availableQuantity < 1) {
                    canStart = false;
                    blockedReason = 'Belum ada stok input yang tersedia.';
                }
                data.push({
                    order: serializeOrder(order),
                    step: serializeStep(step),
                    inputLots: lots,
                    assignedQuantity: lots.reduce((sum, lot) => sum + Number(lot.quantity ?? 0), 0),
                    availableQuantity,
                    canStart,
                    blockedReason,
                    canClaim: (['planned', 'partially_completed'].includes(String(step.status)) ||
                        hasTransferForStep ||
                        (hasOpenAssignedLot &&
                            ['in_progress', 'completed'].includes(step.status))) &&
                        (!assignedToAnotherOperator ||
                            assignedToCurrentOperator ||
                            hasTransferForStep),
                    showInNew: assignedToCurrentOperator || hasTransferForStep,
                });
            }
        }
        data.sort((a, b) => {
            const orderCompare = String(a.order.orderNumber).localeCompare(String(b.order.orderNumber));
            return (orderCompare ||
                Number(a.step.sequence ?? 0) - Number(b.step.sequence ?? 0));
        });
        return res.json({ success: true, data });
    }
    catch (error) {
        console.error('GET operator-work/available:', error);
        return res.status(500).json({
            success: false,
            message: 'Gagal mengambil daftar proses Production Order.',
        });
    }
});
// GET /mine
router.get('/mine', async (req, res) => {
    const operatorId = req.user?.userId;
    if (!operatorId || !mongoose.isValidObjectId(operatorId)) {
        return res
            .status(401)
            .json({ success: false, message: 'Operator tidak valid.' });
    }
    try {
        const directAssignedLots = (await ProductionLotModel.find({
            assignedOperator: oid(operatorId),
            parentLot: { $ne: null },
            sourceStepId: null,
            sourceResult: null,
            status: 'active',
            availableQuantity: { $gt: 0 },
        })
            .select('_id productionOrder quantity createdAt')
            .lean());
        const directAssignedOrderIds = [
            ...new Set(directAssignedLots.map((lot) => String(lot.productionOrder))),
        ].filter(mongoose.isValidObjectId);
        const linkedTransferOrderIds = await ProductionTransferModel.distinct('productionOrder', {
            assignedOperator: oid(operatorId),
            $or: [
                { targetStepId: { $ne: null } },
                { targetStepIds: { $exists: true, $ne: [] } },
            ],
        });
        const orders = (await ProductionOrderModel.find({
            $or: [
                { 'steps.ownerOperator': oid(operatorId) },
                { 'steps.assignments.assignedOperator': oid(operatorId) },
                { _id: { $in: linkedTransferOrderIds } },
                { _id: { $in: directAssignedOrderIds.map(oid) } },
            ],
            status: { $nin: ['cancelled'] },
        })
            .populate('product', 'name')
            .populate('batch', 'batchNumber')
            .lean());
        const data = [];
        for (const order of orders) {
            restoreDirectAssignmentsFromLots(order, directAssignedLots.filter((lot) => String(lot.productionOrder) === String(order._id)), operatorId);
            for (const step of (order.steps ?? [])) {
                const ownsStep = String(step.ownerOperator ?? '') === operatorId;
                // Transfer yang sudah memilih proses adalah assignment lot yang sah,
                // sekalipun dokumen PO lama belum menyimpan subdokumen assignments.
                const linkedTransfers = (await ProductionTransferModel.find({
                    productionOrder: order._id,
                    $or: [
                        { targetStepId: step._id },
                        { targetStepIds: step._id },
                    ],
                })
                    .select('_id targetLot quantity transferredBy transferredAt assignedOperator notes')
                    .lean());
                const allStepAssignments = [...(step.assignments ?? [])];
                for (const transfer of linkedTransfers) {
                    const targetLotId = String(transfer.targetLot ?? '');
                    const assignedOperatorId = String(transfer.assignedOperator ?? '');
                    if (!targetLotId ||
                        !assignedOperatorId ||
                        allStepAssignments.some((assignment) => String(assignment.assignedOperator ?? '') === assignedOperatorId &&
                            String(assignment.lotId ?? '') === targetLotId))
                        continue;
                    allStepAssignments.push({
                        assignedBy: transfer.transferredBy,
                        assignedOperator: transfer.assignedOperator,
                        lotId: transfer.targetLot,
                        quantity: transfer.quantity,
                        sourceTransfer: transfer._id,
                        assignedAt: transfer.transferredAt,
                        claimedAt: transfer.transferredAt,
                        completedAt: null,
                        notes: transfer.notes ?? '',
                    });
                }
                const currentOperatorAssignments = allStepAssignments.filter((assignment) => String(assignment.assignedOperator ?? '') === operatorId);
                if (!ownsStep && currentOperatorAssignments.length === 0)
                    continue;
                const operatorStep = { ...step, assignments: allStepAssignments };
                const inputLotHistoryQuery = operatorInputLotQuery(order._id, operatorStep, operatorId, false);
                const allInputLots = (await ProductionLotModel.find(inputLotHistoryQuery)
                    .select('_id lotCode availableQuantity quantity sourceStepId status assignedOperator')
                    .lean());
                const assignedLotIds = new Set(currentOperatorAssignments
                    .map((assignment) => String(assignment.lotId ?? ''))
                    .filter(Boolean));
                const missingLinkedLotIds = linkedTransfers
                    .filter((transfer) => String(transfer.assignedOperator ?? '') === operatorId)
                    .map((transfer) => String(transfer.targetLot ?? ''))
                    .filter((lotId) => mongoose.isValidObjectId(lotId) &&
                    !allInputLots.some((lot) => String(lot._id) === lotId));
                if (missingLinkedLotIds.length > 0) {
                    const linkedLots = (await ProductionLotModel.find({
                        _id: { $in: missingLinkedLotIds.map(oid) },
                        productionOrder: order._id,
                    })
                        .select('_id lotCode availableQuantity quantity sourceStepId status assignedOperator')
                        .lean());
                    allInputLots.push(...linkedLots);
                }
                let inputLots = allInputLots.filter((lot) => assignedLotIds.size > 0
                    ? assignedLotIds.has(String(lot._id))
                    : String(lot.assignedOperator ?? '') === operatorId ||
                        (ownsStep && lot.assignedOperator == null));
                if (currentOperatorAssignments.length > 0) {
                    const processResults = (await ProductionResultModel.find({
                        productionOrder: order._id,
                        stepId: step._id,
                        operator: oid(operatorId),
                    })
                        .select('allocations')
                        .lean());
                    const processedByLot = new Map();
                    for (const result of processResults) {
                        for (const allocation of result.allocations ?? []) {
                            const lotId = String(allocation.inputLot ?? '');
                            processedByLot.set(lotId, (processedByLot.get(lotId) ?? 0) +
                                Math.max(0, Number(allocation.quantityProcessed ?? 0)));
                        }
                    }
                    const assignedQuantityByLot = new Map();
                    for (const assignment of currentOperatorAssignments) {
                        const lotId = String(assignment.lotId ?? '');
                        if (!lotId)
                            continue;
                        assignedQuantityByLot.set(lotId, (assignedQuantityByLot.get(lotId) ?? 0) +
                            Math.max(0, Number(assignment.quantity ?? 0)));
                    }
                    inputLots = inputLots.map((lot) => {
                        const lotId = String(lot._id);
                        const taskQuantity = assignedQuantityByLot.get(lotId);
                        return taskQuantity == null
                            ? lot
                            : {
                                ...lot,
                                // Stok tugas dihitung per proses agar lot yang sama tetap
                                // bisa diproses pada tugas proses lainnya.
                                availableQuantity: Math.max(0, taskQuantity - (processedByLot.get(lotId) ?? 0)),
                            };
                    });
                }
                // Tampilkan sisa input lot yang sedang menjadi tanggung jawab operator
                // lain pada proses yang sama. Ini tidak mengubah status assignment mereka.
                const remainingLotsForOtherOperators = allInputLots.filter((lot) => Number(lot.availableQuantity ?? 0) > 0 &&
                    lot.assignedOperator != null &&
                    String(lot.assignedOperator) !== operatorId);
                const otherOperatorIds = [
                    ...new Set(remainingLotsForOtherOperators
                        .map((lot) => String(lot.assignedOperator))
                        .filter(mongoose.isValidObjectId)),
                ];
                const otherOperators = otherOperatorIds.length
                    ? (await User.find({ _id: { $in: otherOperatorIds.map(oid) } })
                        .select('_id username')
                        .lean())
                    : [];
                const otherOperatorNames = new Map(otherOperators.map((user) => [String(user._id), user.username]));
                const remainingOperatorLots = remainingLotsForOtherOperators.map((lot) => ({
                    lotCode: lot.lotCode,
                    quantity: Number(lot.availableQuantity ?? 0),
                    operatorName: otherOperatorNames.get(String(lot.assignedOperator)) ??
                        'Operator lain',
                }));
                const quantityFromAssignments = currentOperatorAssignments.reduce((sum, assignment) => sum + Math.max(0, Number(assignment.quantity ?? 0)), 0);
                const assignedLotHistoryIds = [
                    ...new Set(currentOperatorAssignments
                        .map((assignment) => String(assignment.lotId ?? ''))
                        .filter(mongoose.isValidObjectId)),
                ];
                const assignedLotHistory = assignedLotHistoryIds.length
                    ? (await ProductionLotModel.find({
                        _id: { $in: assignedLotHistoryIds.map((id) => oid(String(id))) },
                    })
                        .select('_id quantity')
                        .lean())
                    : [];
                const quantityFromAssignedLots = assignedLotHistory.reduce((sum, lot) => sum + Math.max(0, Number(lot.quantity ?? 0)), 0);
                const quantityFromInputLots = inputLots.reduce((sum, lot) => sum + Math.max(0, Number(lot.quantity ?? 0)), 0);
                // Data assignment lama bisa belum menyimpan quantity. Dalam kondisi itu,
                // lot yang sudah ditugaskan langsung ke operator juga tetap dihitung.
                const assignedQuantity = quantityFromInputLots > 0
                    ? quantityFromInputLots
                    : quantityFromAssignments > 0
                        ? quantityFromAssignments
                        : quantityFromAssignedLots > 0
                            ? quantityFromAssignedLots
                            : 0;
                const [transferredTargetLotIds, transferTotals] = await Promise.all([
                    ProductionTransferModel.distinct('targetLot', {
                        productionOrder: order._id,
                        sourceStepId: step._id,
                    }),
                    ProductionTransferModel.aggregate([
                        {
                            $match: {
                                productionOrder: order._id,
                                sourceStepId: step._id,
                            },
                        },
                        {
                            $group: {
                                _id: '$sourceLot',
                                quantity: { $sum: '$quantity' },
                            },
                        },
                    ]),
                ]);
                // Output lot yang masih punya sisa tetap bisa dikirim lagi.
                // Lot tujuan transfer sendiri bukan output dari proses penerima.
                const allOutputLots = (await ProductionLotModel.find({
                    productionOrder: order._id,
                    sourceStepId: step._id,
                    sourceResult: { $ne: null },
                    status: 'active',
                    ...(ownsStep
                        ? {
                            $or: [
                                { assignedOperator: oid(operatorId) },
                                { assignedOperator: null },
                            ],
                        }
                        : { assignedOperator: oid(operatorId) }),
                    _id: { $nin: transferredTargetLotIds },
                })
                    .select('_id lotCode availableQuantity quantity sourceStepId status sourceResult assignedOperator')
                    .lean());
                const transferredQuantityByLot = new Map(transferTotals.map((item) => [
                    String(item._id),
                    Number(item.quantity ?? 0),
                ]));
                const outputLots = allOutputLots.filter((lot) => Number(lot.availableQuantity ?? 0) > 0);
                const outputLotsTransferred = allOutputLots.length > 0 &&
                    allOutputLots.every((lot) => (transferredQuantityByLot.get(String(lot._id)) ?? 0) >=
                        Number(lot.quantity ?? 0));
                const orderWithEffectiveStepAssignments = {
                    ...order,
                    steps: (order.steps ?? []).map((orderStep) => String(orderStep._id) === String(step._id)
                        ? operatorStep
                        : orderStep),
                };
                data.push({
                    order: serializeOrder(orderWithEffectiveStepAssignments),
                    step: serializeStep(operatorStep),
                    inputLots,
                    remainingOperatorLots,
                    assignedQuantity,
                    availableQuantity: inputLots.reduce((sum, lot) => sum + Number(lot.availableQuantity ?? 0), 0),
                    outputLots,
                    outputLotsTransferred,
                    outputAvailableQuantity: outputLots.reduce((sum, lot) => sum + Number(lot.availableQuantity ?? 0), 0),
                });
            }
        }
        return res.json({ success: true, data });
    }
    catch (error) {
        console.error('GET operator-work/mine:', error);
        return res.status(500).json({
            success: false,
            message: 'Gagal mengambil proses milik Operator.',
        });
    }
});
// POST /orders/:orderId/steps/:stepId/start
router.post('/orders/:orderId/steps/:stepId/start', async (req, res) => {
    const orderId = String(req.params.orderId ?? '');
    const stepId = String(req.params.stepId ?? '');
    const operatorId = req.user?.userId;
    const requestedLotId = String(req.body?.lotId ?? '');
    if (!mongoose.isValidObjectId(orderId) ||
        !mongoose.isValidObjectId(stepId) ||
        (requestedLotId && !mongoose.isValidObjectId(requestedLotId))) {
        return res.status(400).json({
            success: false,
            message: 'ID Production Order atau step tidak valid.',
        });
    }
    if (!operatorId || !mongoose.isValidObjectId(operatorId)) {
        return res.status(401).json({
            success: false,
            message: 'Operator tidak valid.',
        });
    }
    try {
        const order = (await ProductionOrderModel.findById(orderId).lean());
        if (!order) {
            return res.status(404).json({
                success: false,
                message: 'Production Order tidak ditemukan.',
            });
        }
        const step = (order.steps ?? []).find((item) => String(item._id) === stepId);
        if (!step) {
            return res.status(404).json({
                success: false,
                message: 'Step tidak ditemukan.',
            });
        }
        // Jika assignment awal lama hilang dari subdokumen step, ProductionLot
        // tetap menyimpan operator penerima. Pulihkan saat operator benar-benar
        // menekan Kerjakan, bukan hanya saat halaman daftar dibuka.
        const hasRequestedLotAssignment = (step.assignments ?? []).some((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
            String(assignment.lotId ?? '') === requestedLotId);
        if (requestedLotId && !hasRequestedLotAssignment) {
            const initialSteps = (order.steps ?? []).filter((item) => !(item.dependsOn ?? []).length);
            const directLot = (await ProductionLotModel.findOne({
                _id: oid(requestedLotId),
                productionOrder: order._id,
                assignedOperator: oid(operatorId),
                parentLot: { $ne: null },
                sourceStepId: null,
                sourceResult: null,
                status: 'active',
                availableQuantity: { $gt: 0 },
            }).lean());
            if (directLot &&
                initialSteps.length === 1 &&
                String(initialSteps[0]._id) === stepId) {
                const restoredAssignment = {
                    assignedBy: oid(operatorId),
                    assignedOperator: oid(operatorId),
                    lotId: directLot._id,
                    quantity: Number(directLot.quantity ?? 0),
                    assignedAt: directLot.createdAt ?? new Date(),
                    claimedAt: null,
                    completedAt: null,
                    sourceTransfer: null,
                };
                const restored = await ProductionOrderModel.updateOne({
                    _id: order._id,
                    steps: {
                        $elemMatch: {
                            _id: oid(stepId),
                            assignments: {
                                $not: {
                                    $elemMatch: {
                                        assignedOperator: oid(operatorId),
                                        lotId: oid(requestedLotId),
                                    },
                                },
                            },
                        },
                    },
                }, {
                    $push: { 'steps.$[target].assignments': restoredAssignment },
                }, { arrayFilters: [{ 'target._id': oid(stepId) }] });
                if (restored.modifiedCount > 0) {
                    step.assignments ??= [];
                    step.assignments.push(restoredAssignment);
                }
                else {
                    return res.status(409).json({
                        success: false,
                        message: 'Assignment lot berubah. Muat ulang daftar tugas.',
                    });
                }
            }
        }
        const operatorLotAssignments = (step.assignments ?? []).filter((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
            Boolean(assignment.lotId) &&
            !assignment.completedAt &&
            (!requestedLotId || String(assignment.lotId) === requestedLotId));
        const hasAssignedLot = operatorLotAssignments.length > 0;
        const isAdditionalLotClaim = String(step.ownerOperator ?? '') === operatorId && hasAssignedLot;
        if (String(step.ownerOperator ?? '') === operatorId && !isAdditionalLotClaim) {
            return res.status(409).json({
                success: false,
                message: 'Proses sudah diklaim oleh akun ini. Lanjutkan dari tab Pekerjaan saya; proses tidak perlu dipilih ulang.',
            });
        }
        const isParallelLotClaim = step.ownerOperator != null &&
            String(step.ownerOperator) !== operatorId &&
            hasAssignedLot;
        const isOpenLotOnCompletedStep = step.status === 'completed' &&
            hasAssignedLot &&
            String(step.ownerOperator ?? '') !== operatorId;
        if (step.ownerOperator != null && !isParallelLotClaim && !isAdditionalLotClaim) {
            return res.status(409).json({
                success: false,
                message: 'Proses sudah dimiliki Operator lain.',
            });
        }
        if (!['planned', 'partially_completed'].includes(step.status) &&
            !((isParallelLotClaim || isAdditionalLotClaim) && step.status === 'in_progress') &&
            !isOpenLotOnCompletedStep) {
            return res.status(409).json({
                success: false,
                message: 'Status proses tidak dapat dimulai.',
            });
        }
        const assignedToAnotherOperator = (step.assignments ?? []).some((assignment) => String(assignment.assignedOperator ?? '') !== operatorId);
        const hasOrderTask = isOrderAssigned(order, operatorId) ||
            Boolean(await ProductionTransferModel.exists({
                productionOrder: order._id,
                assignedOperator: oid(operatorId),
            }));
        if (!hasOrderTask ||
            (!isAssigned(step, operatorId) && assignedToAnotherOperator) ||
            (requestedLotId && !hasAssignedLot)) {
            return res.status(403).json({
                success: false,
                message: 'Proses ini tidak tersedia untuk akun Anda.',
            });
        }
        // Klaim hanya mengunci step yang dipilih. Operator boleh mengambil proses
        // lebih awal meskipun lot input/dependency belum tersedia; pencatatan hasil
        // tetap memerlukan lot input aktif.
        const now = new Date();
        // `arrayFilters` memastikan hanya elemen dengan _id == stepId yang diubah.
        const claimed = (await ProductionOrderModel.findOneAndUpdate({
            _id: oid(orderId),
            // PO dapat sudah ditandai selesai oleh lot operator lain. Izinkan
            // klaim hanya jika validasi di atas menemukan assignment lot milik
            // operator yang masih terbuka pada step yang sudah completed.
            status: isOpenLotOnCompletedStep
                ? { $ne: 'cancelled' }
                : { $nin: ['cancelled', 'completed'] },
            steps: {
                $elemMatch: {
                    _id: oid(stepId),
                    ...(isParallelLotClaim || isAdditionalLotClaim
                        ? { ownerOperator: oid(String(step.ownerOperator)) }
                        : { ownerOperator: null }),
                    status: isOpenLotOnCompletedStep
                        ? 'completed'
                        : isParallelLotClaim || isAdditionalLotClaim
                            ? 'in_progress'
                            : { $in: ['planned', 'partially_completed'] },
                },
            },
        }, {
            $set: {
                ...(isOpenLotOnCompletedStep ||
                    isParallelLotClaim ||
                    isAdditionalLotClaim
                    ? {}
                    : { 'steps.$[target].ownerOperator': oid(operatorId) }),
                'steps.$[target].assignments.$[assignment].claimedAt': now,
                ...(isOpenLotOnCompletedStep
                    ? {}
                    : {
                        'steps.$[target].claimedAt': now,
                        'steps.$[target].startedAt': now,
                        'steps.$[target].status': 'in_progress',
                        status: 'in_progress',
                        startedAt: now,
                    }),
            },
        }, {
            new: true,
            runValidators: true,
            arrayFilters: [
                {
                    'target._id': oid(stepId),
                    ...(isParallelLotClaim || isAdditionalLotClaim
                        ? { 'target.ownerOperator': oid(String(step.ownerOperator)) }
                        : { 'target.ownerOperator': null }),
                    'target.status': isOpenLotOnCompletedStep
                        ? 'completed'
                        : isParallelLotClaim || isAdditionalLotClaim
                            ? 'in_progress'
                            : { $in: ['planned', 'partially_completed'] },
                    'assignment.assignedOperator': oid(operatorId),
                    'assignment.lotId': requestedLotId
                        ? oid(requestedLotId)
                        : { $ne: null },
                    'assignment.claimedAt': null,
                },
            ],
        }).lean());
        if (!claimed) {
            return res.status(409).json({
                success: false,
                message: 'Proses telah diambil operator lain atau datanya berubah. Muat ulang pekerjaan.',
            });
        }
        const claimedStep = (claimed.steps ?? []).find((item) => String(item._id) === stepId);
        return res.json({
            success: true,
            message: 'Proses berhasil dimulai.',
            data: {
                orderId,
                step: claimedStep ? serializeStep(claimedStep) : null,
            },
        });
    }
    catch (error) {
        console.error('POST operator-work/start:', error);
        return res.status(500).json({
            success: false,
            message: 'Gagal memulai proses.',
        });
    }
});
// POST /orders/:orderId/steps/:sourceStepId/assignments
// Transfer kuantitas dilakukan dalam satu transaksi; proses tujuan dipilih penerima.
router.post('/orders/:orderId/steps/:sourceStepId/assignments', async (req, res) => {
    const orderId = String(req.params.orderId ?? '');
    const sourceStepId = String(req.params.sourceStepId ?? '');
    const operatorId = req.user?.userId;
    if (!mongoose.isValidObjectId(orderId) ||
        !mongoose.isValidObjectId(sourceStepId)) {
        return res.status(400).json({
            success: false,
            message: 'ID Production Order atau step sumber tidak valid.',
        });
    }
    if (!operatorId || !mongoose.isValidObjectId(operatorId)) {
        return res.status(401).json({
            success: false,
            message: 'Operator tidak valid.',
        });
    }
    const parsed = transferSchema.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({
            success: false,
            message: 'Data transfer tidak valid.',
            errors: parsed.error.issues,
        });
    }
    const input = parsed.data;
    const session = await mongoose.startSession();
    try {
        // Gunakan holder object karena TypeScript tidak selalu melacak assignment
        // yang terjadi di dalam callback withTransaction.
        const responseHolder = {
            value: null,
        };
        await session.withTransaction(async () => {
            const transferKeys = input.targetOperatorIds.map((recipientId) => `${input.idempotencyKey}-${recipientId}`);
            const duplicates = await ProductionTransferModel.find({
                productionOrder: oid(orderId),
                idempotencyKey: { $in: transferKeys },
            })
                .session(session)
                .lean();
            if (duplicates.length > 0) {
                if (duplicates.length !== input.targetOperatorIds.length) {
                    throw httpError(409, 'Ditemukan transfer sebagian dengan idempotency key yang sama. Muat ulang data sebelum mencoba lagi.');
                }
                responseHolder.value = { duplicate: true, transfers: duplicates };
                return;
            }
            const order = (await ProductionOrderModel.findById(orderId).session(session));
            if (!order) {
                throw httpError(404, 'Production Order tidak ditemukan.');
            }
            const steps = order.steps ?? [];
            const sourceStep = steps.find((step) => String(step._id) === sourceStepId);
            if (!sourceStep) {
                throw httpError(404, 'Step sumber tidak ditemukan.');
            }
            const isProductionAdmin = req.user?.role === 'admin-produksi';
            if (!['completed', 'partially_completed'].includes(String(sourceStep.status))) {
                throw httpError(409, 'Catat hasil baik terlebih dahulu sebelum hasilnya dapat ditransfer.');
            }
            const [lineageLots, lineageResults] = await Promise.all([
                ProductionLotModel.find({ productionOrder: order._id })
                    .select('_id parentLot sourceResult')
                    .session(session)
                    .lean(),
                ProductionResultModel.find({ productionOrder: order._id })
                    .select('_id stepId allocations.inputLot')
                    .session(session)
                    .lean(),
            ]);
            const completedStepIdsForLot = getCompletedStepIdsForLot(input.sourceLotId, lineageLots, lineageResults);
            const availableTransferStepIds = getAvailableTransferStepIds(steps, sourceStepId, completedStepIdsForLot);
            if (availableTransferStepIds.size === 0) {
                throw httpError(409, 'Proses sumber tidak memiliki proses lanjutan yang menerima transfer.');
            }
            if (!isProductionAdmin) {
                const reachableStepIds = new Set([sourceStepId]);
                let foundDownstream = true;
                while (foundDownstream) {
                    foundDownstream = false;
                    for (const step of steps) {
                        if (step.status !== 'cancelled' &&
                            !reachableStepIds.has(String(step._id)) &&
                            (step.dependsOn ?? []).some((dependencyId) => reachableStepIds.has(String(dependencyId)))) {
                            reachableStepIds.add(String(step._id));
                            foundDownstream = true;
                        }
                    }
                }
                const downstreamSteps = steps.filter((step) => String(step._id) !== sourceStepId &&
                    reachableStepIds.has(String(step._id)));
                if (downstreamSteps.length > 0 &&
                    downstreamSteps.every((step) => String(step.ownerOperator ?? '') === operatorId)) {
                    throw httpError(409, 'Semua proses lanjutan sudah Anda ambil. Lot tidak dapat dikirim ke Operator lain.');
                }
            }
            if (input.targetOperatorIds.includes(operatorId)) {
                throw httpError(400, 'Operator tidak dapat menjadi penerima transfer untuk dirinya sendiri.');
            }
            const recipients = await User.find({
                _id: { $in: input.targetOperatorIds.map(oid) },
                role: 'operator',
            })
                .select('_id username email')
                .session(session)
                .lean();
            if (recipients.length !== input.targetOperatorIds.length) {
                throw httpError(400, 'Satu atau beberapa Operator penerima tidak valid.');
            }
            if (input.quantity < recipients.length) {
                throw httpError(400, 'Jumlah transfer harus minimal satu unit untuk setiap operator penerima.');
            }
            // Transfer hanya boleh mengambil output baik yang benar-benar dihasilkan
            // oleh proses sumber; root lot/input dependency tidak boleh ditransfer.
            const sourceLot = (await ProductionLotModel.findOne({
                _id: oid(input.sourceLotId),
                productionOrder: order._id,
                sourceStepId: sourceStep._id,
                sourceResult: { $ne: null },
                status: 'active',
                availableQuantity: { $gt: 0 },
            }).session(session));
            if (!sourceLot) {
                throw httpError(404, 'Lot sumber aktif tidak ditemukan, bukan lot input/keluaran proses ini, atau bukan milik Production Order ini.');
            }
            if (!isProductionAdmin &&
                String(sourceStep.ownerOperator ?? '') !== operatorId &&
                String(sourceLot.assignedOperator ?? '') !== operatorId) {
                throw httpError(403, 'Operator hanya dapat mentransfer proses miliknya atau lot keluaran yang ditugaskan kepadanya.');
            }
            const decremented = await ProductionLotModel.updateOne({
                _id: sourceLot._id,
                availableQuantity: { $gte: input.quantity },
                status: 'active',
            }, { $inc: { availableQuantity: -input.quantity } }, { session });
            if (decremented.modifiedCount !== 1) {
                throw httpError(409, 'Jumlah tersedia pada lot sumber tidak mencukupi. Muat ulang data lot.');
            }
            // Total kuantitas dikurangi dari lot sumber satu kali, lalu dibagi
            // rata ke penerima. Sisa pembagian diberikan ke penerima lebih awal.
            const baseQuantity = Math.floor(input.quantity / recipients.length);
            let remainder = input.quantity % recipients.length;
            const createdTransfers = [];
            for (const recipientId of input.targetOperatorIds) {
                const recipient = recipients.find((item) => String(item._id) === recipientId);
                if (!recipient) {
                    throw httpError(400, 'Operator penerima tidak valid.');
                }
                const recipientQuantity = baseQuantity + (remainder > 0 ? 1 : 0);
                if (remainder > 0)
                    remainder -= 1;
                const recipientKey = `${input.idempotencyKey}-${recipientId}`;
                const safeKey = recipientKey
                    .replace(/[^a-zA-Z0-9_-]/g, '-')
                    .slice(0, 150);
                const targetLot = new ProductionLotModel({
                    productionOrder: order._id,
                    product: order.product,
                    assignedOperator: oid(recipientId),
                    lotCode: `${String(order.orderNumber).replace(/[^a-zA-Z0-9_-]/g, '-')}-T-${safeKey}`.slice(0, 190),
                    parentLot: sourceLot._id,
                    sourceStepId: sourceStep._id,
                    // Lot transfer tetap merujuk hasil produksi yang menghasilkan output asli.
                    sourceResult: sourceLot.sourceResult,
                    quantity: recipientQuantity,
                    availableQuantity: recipientQuantity,
                    status: 'active',
                    notes: input.notes,
                });
                await targetLot.save({ session });
                const activeRecipientSteps = steps.filter((step) => String(step.ownerOperator ?? '') === recipientId &&
                    ['in_progress', 'partially_completed'].includes(String(step.status)) &&
                    (step.dependsOn ?? []).some((dependencyId) => String(dependencyId) === sourceStepId));
                const matchingActiveStep = activeRecipientSteps.length === 1 ? activeRecipientSteps[0] : null;
                const transfer = new ProductionTransferModel({
                    productionOrder: order._id,
                    sourceStepId: sourceStep._id,
                    targetStepId: matchingActiveStep?._id ?? null,
                    sourceLot: sourceLot._id,
                    targetLot: targetLot._id,
                    quantity: recipientQuantity,
                    transferredBy: oid(operatorId),
                    assignedOperator: oid(recipientId),
                    idempotencyKey: recipientKey,
                    notes: input.notes,
                    transferredAt: new Date(),
                });
                if (matchingActiveStep) {
                    matchingActiveStep.assignments ??= [];
                    matchingActiveStep.assignments.push({
                        assignedBy: oid(operatorId),
                        assignedOperator: oid(recipientId),
                        lotId: targetLot._id,
                        quantity: recipientQuantity,
                        sourceTransfer: transfer._id,
                        assignedAt: new Date(),
                        claimedAt: new Date(),
                        notes: input.notes,
                    });
                }
                await transfer.save({ session });
                createdTransfers.push({
                    transfer,
                    targetLot,
                    targetStep: matchingActiveStep,
                    assignedOperator: recipient,
                });
            }
            await order.save({ session });
            responseHolder.value = {
                duplicate: false,
                transfers: createdTransfers,
            };
        });
        // Baca hasil setelah transaksi selesai.
        const result = responseHolder.value;
        if (!result) {
            throw new Error('Transaksi selesai tanpa menghasilkan data transfer.');
        }
        if (result.duplicate) {
            return res.status(200).json({
                success: true,
                message: 'Transfer untuk operator terpilih sudah pernah dicatat.',
                data: result.transfers,
            });
        }
        return res.status(201).json({
            success: true,
            message: 'Transfer barang berhasil dibagi ke operator terpilih.',
            data: result.transfers,
        });
    }
    catch (error) {
        const err = error;
        if (err.code === 11000) {
            const duplicate = await ProductionTransferModel.find({
                productionOrder: oid(orderId),
                idempotencyKey: {
                    $in: input.targetOperatorIds.map((id) => `${input.idempotencyKey}-${id}`),
                },
            }).lean();
            if (duplicate.length === input.targetOperatorIds.length) {
                return res.status(200).json({
                    success: true,
                    message: 'Transfer untuk operator terpilih sudah pernah dicatat.',
                    data: duplicate,
                });
            }
        }
        const status = err.status ?? 500;
        if (status === 500) {
            console.error('POST operator-work/transfer:', error);
        }
        return res.status(status).json({
            success: false,
            message: err.message || 'Gagal mentransfer barang.',
        });
    }
    finally {
        await session.endSession();
    }
});
// GET /incoming-transfers
// Transfer yang sudah diterima operator tetapi proses tujuannya belum dipilih.
router.get('/incoming-transfers', async (req, res) => {
    const operatorId = req.user?.userId;
    if (!operatorId || !mongoose.isValidObjectId(operatorId)) {
        return res
            .status(401)
            .json({ success: false, message: 'Operator tidak valid.' });
    }
    try {
        const transfers = (await ProductionTransferModel.find({
            assignedOperator: oid(operatorId),
            targetStepId: null,
        })
            .sort({ transferredAt: -1 })
            .lean());
        const data = [];
        for (const transfer of transfers) {
            const order = (await ProductionOrderModel.findById(transfer.productionOrder)
                .populate('product', 'name')
                .populate('batch', 'batchNumber')
                .lean());
            if (!order)
                continue;
            const steps = order.steps ?? [];
            const sourceLot = (await ProductionLotModel.findOne({
                _id: transfer.sourceLot,
                productionOrder: order._id,
            })
                .select('sourceStepId sourceResult')
                .lean());
            // Transfer menyimpan proses asal yang dipakai untuk menghitung proses
            // lanjutan. Data lama kadang memiliki sourceStepId lot yang berbeda;
            // pilih ID transfer jika memiliki proses lanjutan, lalu fallback ke
            // provenance lot agar tugas penerima tidak tersaring oleh step yang salah.
            const transferSourceStep = steps.find((step) => String(step._id) === String(transfer.sourceStepId));
            const lotSourceStep = steps.find((step) => String(step._id) === String(sourceLot?.sourceStepId ?? '') &&
                sourceLot?.sourceStepId != null);
            const transferSourceHasDownstream = transferSourceStep
                ? getDownstreamStepIds(steps, String(transferSourceStep._id)).size > 0
                : false;
            const lotSourceHasDownstream = lotSourceStep
                ? getDownstreamStepIds(steps, String(lotSourceStep._id)).size > 0
                : false;
            const sourceStep = (transferSourceHasDownstream ? transferSourceStep : null) ??
                (lotSourceHasDownstream ? lotSourceStep : null) ??
                transferSourceStep ??
                lotSourceStep;
            if (!sourceStep)
                continue;
            const transferLot = (await ProductionLotModel.findOne({
                _id: transfer.targetLot,
                productionOrder: order._id,
                status: 'active',
                availableQuantity: { $gt: 0 },
            }).lean());
            // Transfer yang masih menunjuk proses sumber dan lot aktif tetap menjadi
            // tugas penerima, walaupun lot lama belum memiliki sourceResult.
            if (!transferLot)
                continue;
            const sender = (await User.findById(transfer.transferredBy)
                .select('_id username')
                .lean());
            const eligibleSteps = [];
            const claimedSteps = [];
            const [lineageLots, lineageResults] = await Promise.all([
                ProductionLotModel.find({ productionOrder: order._id })
                    .select('_id parentLot sourceResult')
                    .lean(),
                ProductionResultModel.find({ productionOrder: order._id })
                    .select('_id stepId allocations.inputLot')
                    .lean(),
            ]);
            const completedStepIdsForLot = getCompletedStepIdsForLot(transfer.targetLot, lineageLots, lineageResults);
            const eligibleStepIds = getAvailableTransferStepIds(steps, String(sourceStep._id), completedStepIdsForLot);
            // Proses yang sedang dikerjakan operator lain tetap ditampilkan di modal,
            // tetapi tidak boleh menjadi pilihan untuk transfer operator ini.
            const claimedByIds = [
                ...new Set(steps
                    .filter((step) => (step.dependsOn ?? []).some((id) => String(id) === String(sourceStep._id)) &&
                    String(step.ownerOperator ?? '') !== operatorId &&
                    ['in_progress', 'partially_completed'].includes(String(step.status)) &&
                    step.ownerOperator != null)
                    .map((step) => String(step.ownerOperator))
                    .filter(mongoose.isValidObjectId)),
            ];
            const claimedByUsers = claimedByIds.length
                ? await User.find({ _id: { $in: claimedByIds.map(oid) } })
                    .select('_id username')
                    .lean()
                : [];
            const claimedByName = new Map(claimedByUsers.map((user) => [
                String(user._id),
                String(user.username ?? 'Operator lain'),
            ]));
            for (const step of steps) {
                const ownerId = String(step.ownerOperator ?? '');
                if (ownerId &&
                    ownerId !== operatorId &&
                    ['in_progress', 'partially_completed'].includes(String(step.status)) &&
                    (step.dependsOn ?? []).some((id) => String(id) === String(sourceStep._id))) {
                    claimedSteps.push({
                        step: serializeStep(step),
                        claimedBy: claimedByName.get(ownerId) ?? 'Operator lain',
                    });
                }
            }
            for (const step of steps) {
                if (String(step._id) === String(sourceStep._id))
                    continue;
                const ownedByOperator = String(step.ownerOperator ?? '') === operatorId;
                const lotAssignedToOperator = String(transfer.assignedOperator ?? '') === operatorId;
                if (!['planned', 'partially_completed'].includes(step.status) &&
                    !(ownedByOperator && step.status === 'in_progress') &&
                    !(lotAssignedToOperator &&
                        ['in_progress', 'completed'].includes(step.status)))
                    continue;
                if (step.ownerOperator != null &&
                    !ownedByOperator &&
                    !lotAssignedToOperator)
                    continue;
                if (!ownedByOperator &&
                    !lotAssignedToOperator &&
                    (step.assignments ?? []).some((assignment) => String(assignment.assignedOperator ?? '') !== operatorId))
                    continue;
                if (!eligibleStepIds.has(String(step._id)))
                    continue;
                if ((step.assignments ?? []).some((assignment) => String(assignment.sourceTransfer ?? '') === String(transfer._id)))
                    continue;
                // Pemilihan proses adalah penugasan lebih awal untuk lot ini. Proses
                // turunannya boleh dipilih sebelum inputnya tersedia; pencatatan hasil
                // tetap divalidasi oleh endpoint record-result.
                eligibleSteps.push(serializeStep(step));
            }
            data.push({
                transfer: {
                    ...transfer,
                    senderName: sender?.username ?? 'Operator',
                    lotName: `${sender?.username ?? 'Operator'}-${Number(transfer.quantity ?? 0)}pcs`,
                    availableQuantity: Number(transferLot.availableQuantity ?? 0),
                },
                order: serializeOrder(order),
                sourceStep: sourceStep ? serializeStep(sourceStep) : null,
                eligibleSteps,
                claimedSteps,
            });
        }
        return res.json({ success: true, data });
    }
    catch (error) {
        console.error('GET operator-work/incoming-transfers:', error);
        return res
            .status(500)
            .json({ success: false, message: 'Gagal mengambil transfer masuk.' });
    }
});
const selectProcessesSchema = z
    .object({
    stepIds: z
        .array(z.string().refine(mongoose.isValidObjectId))
        .min(1)
        .max(20),
})
    .strict();
// POST /transfers/:transferId/select-processes
// Penerima menentukan proses setelah transfer masuk. Kuantitas lot tidak digandakan;
// semua proses terpilih merujuk ke lot transfer yang sama dan stoknya tetap dibatasi atomik.
router.post('/transfers/:transferId/select-processes', async (req, res) => {
    const transferId = String(req.params.transferId ?? '');
    const operatorId = req.user?.userId;
    if (!mongoose.isValidObjectId(transferId)) {
        return res
            .status(400)
            .json({ success: false, message: 'ID transfer tidak valid.' });
    }
    if (!operatorId || !mongoose.isValidObjectId(operatorId)) {
        return res
            .status(401)
            .json({ success: false, message: 'Operator tidak valid.' });
    }
    const parsed = selectProcessesSchema.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({
            success: false,
            message: 'Pilih minimal satu proses yang valid.',
            errors: parsed.error.issues,
        });
    }
    const uniqueStepIds = [...new Set(parsed.data.stepIds)];
    const session = await mongoose.startSession();
    try {
        let responseData = null;
        await session.withTransaction(async () => {
            const transfer = (await ProductionTransferModel.findOne({
                _id: oid(transferId),
                assignedOperator: oid(operatorId),
                targetStepId: null,
            }).session(session));
            if (!transfer)
                throw httpError(404, 'Transfer masuk tidak ditemukan atau sudah dipilih prosesnya.');
            const order = (await ProductionOrderModel.findById(transfer.productionOrder).session(session));
            if (!order)
                throw httpError(404, 'Production Order tidak ditemukan.');
            const steps = order.steps ?? [];
            const sourceLot = (await ProductionLotModel.findOne({
                _id: transfer.sourceLot,
                productionOrder: order._id,
                sourceResult: { $ne: null },
            })
                .select('sourceStepId sourceResult')
                .session(session)
                .lean());
            const sourceStep = steps.find((step) => sourceLot?.sourceStepId != null &&
                String(step._id) === String(sourceLot.sourceStepId)) ??
                steps.find((step) => String(step._id) === String(transfer.sourceStepId));
            if (!sourceStep) {
                throw httpError(409, 'Proses sumber transfer tidak ditemukan pada Production Order maupun lot sumber.');
            }
            const sourceStepId = String(sourceStep._id);
            const [lineageLots, lineageResults] = await Promise.all([
                ProductionLotModel.find({ productionOrder: order._id })
                    .select('_id parentLot sourceResult')
                    .session(session)
                    .lean(),
                ProductionResultModel.find({ productionOrder: order._id })
                    .select('_id stepId allocations.inputLot')
                    .session(session)
                    .lean(),
            ]);
            const completedStepIdsForLot = getCompletedStepIdsForLot(transfer.targetLot, lineageLots, lineageResults);
            const eligibleStepIds = getAvailableTransferStepIds(steps, sourceStepId, completedStepIdsForLot);
            const selectedSteps = [];
            const targetLot = (await ProductionLotModel.findOne({
                _id: transfer.targetLot,
                productionOrder: order._id,
                sourceResult: { $ne: null },
                status: 'active',
            }).session(session));
            if (!targetLot)
                throw httpError(409, 'Lot tujuan transfer tidak ditemukan atau tidak lagi aktif.');
            if (targetLot.assignedOperator != null &&
                String(targetLot.assignedOperator) !== operatorId)
                throw httpError(403, 'Lot ini ditugaskan kepada Operator lain.');
            if (Number(targetLot.availableQuantity ?? 0) <= 0)
                throw httpError(409, `Lot transfer sudah tidak memiliki stok tersedia (0 dari ${Number(targetLot.quantity ?? transfer.quantity)} unit). Muat ulang daftar tugas.`);
            if (targetLot.assignedOperator == null) {
                targetLot.assignedOperator = oid(operatorId);
            }
            else if (String(targetLot.assignedOperator) !== operatorId) {
                throw httpError(403, 'Lot ini ditugaskan kepada Operator lain.');
            }
            targetLot.sourceStepId = sourceStep._id;
            if (sourceLot?.sourceResult != null) {
                targetLot.sourceResult = sourceLot.sourceResult;
            }
            await targetLot.save({ session });
            transfer.sourceStepId = sourceStep._id;
            for (const stepId of uniqueStepIds) {
                const step = steps.find((item) => String(item._id) === stepId);
                if (!step)
                    throw httpError(404, `Proses ${stepId} tidak ditemukan pada Production Order.`);
                const alreadyOwnedByOperator = String(step.ownerOperator ?? '') === operatorId;
                const transferLotIsAssigned = String(transfer.assignedOperator ?? '') === operatorId;
                if (step.ownerOperator != null &&
                    !alreadyOwnedByOperator &&
                    !transferLotIsAssigned) {
                    const claimedBy = await User.findById(step.ownerOperator)
                        .select('username')
                        .session(session)
                        .lean();
                    throw httpError(409, `Proses ${step.processName ?? stepId} sudah diklaim oleh ${claimedBy?.username ?? 'operator lain'}.`);
                }
                if (!['planned', 'partially_completed'].includes(step.status) &&
                    !(alreadyOwnedByOperator && step.status === 'in_progress') &&
                    !(transferLotIsAssigned &&
                        ['in_progress', 'completed'].includes(step.status)))
                    throw httpError(409, `Proses ${step.processName ?? stepId} tidak dapat dipilih karena statusnya ${step.status}.`);
                if (!eligibleStepIds.has(stepId))
                    throw httpError(400, `Proses ${step.processName ?? stepId} bukan proses yang masih tersedia untuk menerima lot ini.`);
                const existingTransferAssignment = (step.assignments ?? []).some((assignment) => String(assignment.sourceTransfer ?? '') === transferId);
                if (existingTransferAssignment)
                    throw httpError(409, `Transfer ini sudah ditautkan ke proses ${step.processName ?? stepId}.`);
                selectedSteps.push(step);
            }
            for (const step of selectedSteps) {
                step.assignments = step.assignments ?? [];
                const alreadyLinkedToTransfer = step.assignments.some((assignment) => String(assignment.sourceTransfer ?? '') === transferId);
                if (!alreadyLinkedToTransfer) {
                    step.assignments.push({
                        assignedBy: transfer.transferredBy,
                        assignedOperator: oid(operatorId),
                        lotId: targetLot._id,
                        quantity: Number(transfer.quantity),
                        sourceTransfer: transfer._id,
                        assignedAt: new Date(),
                        claimedAt: new Date(),
                        notes: transfer.notes ?? '',
                    });
                }
                const transferAssignment = step.assignments.find((assignment) => String(assignment.sourceTransfer ?? '') === transferId);
                if (transferAssignment && !transferAssignment.claimedAt) {
                    transferAssignment.claimedAt = new Date();
                }
                // Untuk step yang belum memiliki owner, pilihan ini juga memulai
                // proses. Step completed tetap completed secara global; assignment
                // lot baru dilacak terpisah tanpa mengubah tugas operator lain.
                if (step.ownerOperator == null && step.status !== 'completed') {
                    step.ownerOperator = oid(operatorId);
                    step.claimedAt = new Date();
                    step.startedAt ??= new Date();
                    step.status = 'in_progress';
                }
                // Jangan membuka ulang status global step yang sudah completed.
                // Transfer ini hanya menambahkan assignment untuk lot penerima;
                // operator lain tetap melihat status dan tugas lot mereka sendiri.
            }
            // Simpan seluruh proses pilihan agar assignment per lot/operator bisa
            // dipulihkan untuk setiap proses, termasuk data assignment yang hilang.
            const firstSelectedStep = selectedSteps[0];
            if (!firstSelectedStep) {
                throw httpError(400, 'Pilih minimal satu proses.');
            }
            transfer.targetStepId = firstSelectedStep._id;
            transfer.targetStepIds = selectedSteps.map((step) => step._id);
            order.status = 'in_progress';
            order.startedAt ??= new Date();
            await order.save({ session });
            await transfer.save({ session });
            responseData = {
                transfer,
                selectedSteps: selectedSteps.map(serializeStep),
                orderId: order._id,
                quantity: Number(transfer.quantity),
            };
        });
        return res.json({
            success: true,
            message: 'Proses pilihan berhasil disimpan.',
            data: responseData,
        });
    }
    catch (error) {
        const err = error;
        if ((err.status ?? 500) === 500)
            console.error('POST operator-work/select-processes:', error);
        return res.status(err.status ?? 500).json({
            success: false,
            message: err.message || 'Gagal memilih proses.',
        });
    }
    finally {
        await session.endSession();
    }
});
// GET /orders/:orderId/steps/:stepId/transfer-history
router.get('/orders/:orderId/steps/:stepId/transfer-history', async (req, res) => {
    const operatorId = req.user?.userId;
    const orderId = String(req.params.orderId ?? '');
    const stepId = String(req.params.stepId ?? '');
    if (!operatorId || !mongoose.isValidObjectId(operatorId)) {
        return res.status(401).json({ success: false, message: 'Operator tidak valid.' });
    }
    if (!mongoose.isValidObjectId(orderId)) {
        return res.status(400).json({ success: false, message: 'ID Production Order tidak valid.' });
    }
    if (!mongoose.isValidObjectId(stepId)) {
        return res.status(400).json({ success: false, message: 'ID proses tidak valid.' });
    }
    try {
        const order = (await ProductionOrderModel.findById(orderId).lean());
        if (!order) {
            return res.status(404).json({ success: false, message: 'Production Order tidak ditemukan.' });
        }
        const steps = order.steps ?? [];
        const step = steps.find((item) => String(item._id) === stepId);
        if (!step) {
            return res.status(404).json({ success: false, message: 'Proses tidak ditemukan.' });
        }
        const assignments = (step.assignments ?? []).filter((assignment) => String(assignment.assignedOperator ?? '') === operatorId &&
            Boolean(assignment.lotId));
        if (String(step.ownerOperator ?? '') !== operatorId &&
            assignments.length === 0) {
            return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke riwayat proses ini.' });
        }
        const outgoingTransfers = (await ProductionTransferModel.find({
            productionOrder: order._id,
            sourceStepId: step._id,
            transferredBy: oid(operatorId),
        })
            .sort({ transferredAt: 1, createdAt: 1 })
            .lean());
        const assignmentLotIds = assignments.map((item) => item.lotId);
        const assignmentTransferIds = assignments
            .map((item) => item.sourceTransfer)
            .filter(Boolean);
        const incomingTransfers = (await ProductionTransferModel.find({
            productionOrder: order._id,
            $or: [
                { _id: { $in: assignmentTransferIds } },
                { targetLot: { $in: assignmentLotIds } },
            ],
        })
            .sort({ transferredAt: 1, createdAt: 1 })
            .lean());
        const resultHistory = (await ProductionResultModel.find({
            productionOrder: order._id,
            stepId: step._id,
            $or: [
                { operator: oid(operatorId) },
                { 'allocations.inputLot': { $in: assignmentLotIds } },
            ],
        })
            .select('_id operator inspectedQuantity goodQuantity scrapQuantity recordedAt')
            .sort({ recordedAt: 1 })
            .lean());
        const transfers = [
            ...new Map([...incomingTransfers, ...outgoingTransfers].map((item) => [String(item._id), item])).values(),
        ];
        // Tampilkan seluruh lot yang keluar dari proses ini, termasuk lot yang
        // diteruskan operator lain, agar progres parsial dapat ditelusuri.
        const processLots = (await ProductionLotModel.find({
            productionOrder: order._id,
            sourceStepId: step._id,
            status: { $ne: 'scrap' },
        })
            .select('_id lotCode quantity availableQuantity assignedOperator status')
            .lean());
        const processLotIds = processLots.map((lot) => lot._id);
        const processTransfers = (await ProductionTransferModel.find({
            productionOrder: order._id,
            sourceStepId: step._id,
            $or: [
                { sourceLot: { $in: processLotIds } },
                { targetLot: { $in: processLotIds } },
            ],
        }).lean());
        const dependencies = (step.dependsOn ?? []).map(String).filter(mongoose.isValidObjectId);
        const inputSourceFilter = dependencies.length
            ? { sourceStepId: { $in: dependencies.map(oid) }, sourceResult: { $ne: null } }
            : { sourceStepId: null };
        const assignmentInputLotIds = assignments
            .map((assignment) => assignment.lotId)
            .filter(Boolean);
        const inputOwnershipFilters = [
            { assignedOperator: oid(operatorId) },
            ...(String(step.ownerOperator ?? '') === operatorId ? [{ assignedOperator: null }] : []),
            ...(assignmentInputLotIds.length ? [{ _id: { $in: assignmentInputLotIds } }] : []),
        ];
        const remainingInputLots = (await ProductionLotModel.find({
            $and: [
                {
                    productionOrder: order._id,
                    status: 'active',
                    availableQuantity: { $gt: 0 },
                    ...inputSourceFilter,
                },
                { $or: inputOwnershipFilters },
            ],
        })
            .select('_id lotCode availableQuantity')
            .lean());
        const processTransfersBySourceLot = new Map();
        for (const transfer of processTransfers) {
            const sourceLotId = String(transfer.sourceLot ?? '');
            if (!sourceLotId)
                continue;
            const sourceTransfers = processTransfersBySourceLot.get(sourceLotId) ?? [];
            sourceTransfers.push(transfer);
            processTransfersBySourceLot.set(sourceLotId, sourceTransfers);
        }
        const transferById = new Map(transfers.map((item) => [String(item._id), item]));
        const transferByLot = new Map(transfers.map((item) => [String(item.targetLot), item]));
        const relevantLotIds = [
            ...assignmentLotIds,
            ...outgoingTransfers.map((item) => item.targetLot),
        ];
        const lots = (await ProductionLotModel.find({ _id: { $in: relevantLotIds } })
            .select('_id lotCode quantity')
            .lean());
        const lotById = new Map(lots.map((lot) => [String(lot._id), lot]));
        const userIds = new Set();
        if (step.ownerOperator)
            userIds.add(String(step.ownerOperator));
        for (const assignment of assignments) {
            if (assignment.assignedBy)
                userIds.add(String(assignment.assignedBy));
            if (assignment.assignedOperator)
                userIds.add(String(assignment.assignedOperator));
        }
        for (const transfer of outgoingTransfers) {
            if (transfer.transferredBy)
                userIds.add(String(transfer.transferredBy));
            if (transfer.assignedOperator)
                userIds.add(String(transfer.assignedOperator));
        }
        for (const transfer of transfers) {
            if (transfer.transferredBy)
                userIds.add(String(transfer.transferredBy));
            if (transfer.assignedOperator)
                userIds.add(String(transfer.assignedOperator));
        }
        for (const lot of processLots) {
            if (lot.assignedOperator)
                userIds.add(String(lot.assignedOperator));
        }
        for (const transfer of processTransfers) {
            if (transfer.assignedOperator)
                userIds.add(String(transfer.assignedOperator));
        }
        for (const result of resultHistory) {
            if (result.operator)
                userIds.add(String(result.operator));
        }
        const users = await User.find({
            _id: { $in: [...userIds].filter(mongoose.isValidObjectId).map(oid) },
        })
            .select('_id username')
            .lean();
        const userNames = new Map(users.map((user) => [String(user._id), user.username]));
        const incomingHistory = assignments.map((assignment) => {
            const lotId = String(assignment.lotId);
            const transfer = transferById.get(String(assignment.sourceTransfer ?? '')) ?? transferByLot.get(lotId);
            const senderId = String(transfer?.transferredBy ?? assignment.assignedBy ?? '');
            const recipientId = String(transfer?.assignedOperator ?? assignment.assignedOperator ?? '');
            const currentOperatorId = String(step.ownerOperator ?? recipientId);
            const quantity = Number(assignment.quantity ?? transfer?.quantity ?? lotById.get(lotId)?.quantity ?? 0);
            const senderName = userNames.get(senderId) ?? 'Pengirim';
            return {
                id: String(transfer?._id ?? assignment._id ?? lotId),
                direction: 'incoming',
                lotName: `${senderName}-${quantity}pcs`,
                quantity,
                transferredAt: transfer?.transferredAt ?? transfer?.createdAt ?? assignment.assignedAt,
                senderName: userNames.get(senderId) ?? 'Pengirim',
                recipientName: userNames.get(recipientId) ?? 'Operator',
                sourceProcess: steps.find((item) => String(item._id) === String(transfer?.sourceStepId))?.processName ?? 'Proses sebelumnya',
                targetProcess: step.processName ?? `Proses ${step.sequence ?? ''}`,
                currentOperatorName: userNames.get(currentOperatorId) ?? 'Operator',
                lastStatus: step.status,
            };
        });
        const outgoingHistory = outgoingTransfers.map((transfer) => {
            const targetStep = steps.find((item) => String(item._id) === String(transfer.targetStepId) ||
                (item.assignments ?? []).some((assignment) => String(assignment.sourceTransfer ?? '') === String(transfer._id)));
            const lotId = String(transfer.targetLot);
            const recipientId = String(transfer.assignedOperator ?? '');
            const currentOperatorId = String(targetStep?.ownerOperator ?? recipientId);
            const quantity = Number(transfer.quantity ?? lotById.get(lotId)?.quantity ?? 0);
            const senderName = userNames.get(String(transfer.transferredBy ?? '')) ?? 'Pengirim';
            return {
                id: String(transfer._id),
                direction: 'outgoing',
                lotName: `${senderName}-${quantity}pcs`,
                quantity,
                transferredAt: transfer.transferredAt ?? transfer.createdAt,
                senderName: userNames.get(String(transfer.transferredBy ?? '')) ?? 'Pengirim',
                recipientName: userNames.get(recipientId) ?? 'Operator',
                sourceProcess: step.processName ?? `Proses ${step.sequence ?? ''}`,
                targetProcess: targetStep?.processName ?? (transfer.targetStepId ? 'Proses tujuan' : null),
                currentOperatorName: userNames.get(currentOperatorId) ?? 'Operator',
                lastStatus: targetStep?.status ?? 'waiting_process_selection',
            };
        });
        const targetLotIds = new Set(processTransfers.map((transfer) => String(transfer.targetLot)));
        const targetLotResultHistory = targetLotIds.size
            ? (await ProductionResultModel.find({
                productionOrder: order._id,
                'allocations.inputLot': {
                    $in: [...targetLotIds].filter(mongoose.isValidObjectId).map(oid),
                },
            })
                .select('stepId operator recordedAt allocations.inputLot')
                .sort({ recordedAt: 1 })
                .lean())
            : [];
        const consumedTargetLotPositions = new Map();
        for (const result of targetLotResultHistory) {
            for (const allocation of result.allocations ?? []) {
                const lotId = String(allocation.inputLot ?? '');
                if (targetLotIds.has(lotId)) {
                    consumedTargetLotPositions.set(lotId, {
                        stepId: String(result.stepId ?? ''),
                        operatorId: String(result.operator ?? ''),
                    });
                }
            }
        }
        const processLotHistory = processLots.flatMap((lot) => {
            const lotId = String(lot._id);
            // Lot tujuan transfer mewakili jumlah yang saat ini berada di penerima.
            // Jangan tampilkan lot sumber yang sudah habis sebagai posisi terkini.
            if (targetLotIds.has(lotId))
                return [];
            const outgoing = processTransfersBySourceLot.get(lotId) ?? [];
            const availableQuantity = Number(lot.availableQuantity ?? 0);
            const positions = [];
            if (availableQuantity > 0) {
                const operatorIdForSource = String(lot.assignedOperator ?? step.ownerOperator ?? '');
                positions.push({
                    id: lotId,
                    lotName: `${userNames.get(operatorIdForSource) ?? 'Belum dikirim'}-${availableQuantity}pcs`,
                    quantity: Number(lot.quantity ?? 0),
                    availableQuantity,
                    currentOperatorName: userNames.get(operatorIdForSource) ?? 'Belum ditugaskan',
                    currentProcess: step.processName ?? `Proses ${step.sequence ?? ''}`,
                    status: String(step.status ?? lot.status ?? 'active'),
                });
            }
            for (const transfer of outgoing) {
                const targetLotId = String(transfer.targetLot ?? '');
                const targetLot = processLots.find((item) => String(item._id) === targetLotId);
                const targetStep = steps.find((item) => String(item._id) === String(transfer.targetStepId) ||
                    (item.assignments ?? []).some((assignment) => String(assignment.sourceTransfer ?? '') === String(transfer._id) ||
                        String(assignment.lotId ?? '') === targetLotId)) ?? steps.find((item) => String(item._id) ===
                    consumedTargetLotPositions.get(targetLotId)?.stepId);
                const targetAssignment = (targetStep?.assignments ?? []).find((assignment) => String(assignment.lotId ?? '') === targetLotId);
                const recipientId = String(targetLot?.assignedOperator ?? transfer.assignedOperator ?? targetAssignment?.assignedOperator ?? consumedTargetLotPositions.get(targetLotId)?.operatorId ?? '');
                const recipientName = userNames.get(recipientId) ?? 'Belum ditugaskan';
                const quantity = Number(transfer.quantity ?? targetLot?.quantity ?? 0);
                const waiting = !targetStep;
                positions.push({
                    id: targetLotId || String(transfer._id),
                    lotName: `${userNames.get(String(transfer.transferredBy ?? '')) ?? 'Operator'}-${quantity}pcs`,
                    quantity,
                    availableQuantity: Number(targetLot?.availableQuantity ?? 0),
                    currentOperatorName: recipientName,
                    currentProcess: targetStep?.processName ?? (waiting ? 'Menunggu dipilih operator' : 'Proses berikutnya'),
                    status: waiting ? 'waiting_process_selection' : String(targetStep?.status ?? targetLot?.status ?? 'active'),
                });
            }
            return positions;
        });
        const history = [...incomingHistory, ...outgoingHistory].sort((a, b) => new Date(a.transferredAt ?? 0).getTime() - new Date(b.transferredAt ?? 0).getTime());
        const productionResults = resultHistory.map((result) => ({
            id: String(result._id),
            operatorName: userNames.get(String(result.operator ?? '')) ?? 'Operator',
            inspectedQuantity: Number(result.inspectedQuantity ?? 0),
            goodQuantity: Number(result.goodQuantity ?? 0),
            scrapQuantity: Number(result.scrapQuantity ?? 0),
            recordedAt: result.recordedAt,
        }));
        return res.json({ success: true, data: { orderNumber: order.orderNumber, stepName: step.processName, history, productionResults, processLots: processLotHistory, remainingInputLots: remainingInputLots.map((lot) => ({ id: String(lot._id), lotName: lot.lotCode, availableQuantity: Number(lot.availableQuantity ?? 0) })) } });
    }
    catch (error) {
        console.error('GET operator-work/transfer-history:', error);
        return res.status(500).json({ success: false, message: 'Gagal mengambil riwayat transfer.' });
    }
});
// GET /operators
router.get('/operators', async (_req, res) => {
    try {
        const operators = await User.find({ role: 'operator' })
            .select('_id username email role')
            .sort({ username: 1 })
            .lean();
        return res.json({ success: true, data: operators });
    }
    catch (error) {
        console.error('GET operator-work/operators:', error);
        return res.status(500).json({
            success: false,
            message: 'Gagal mengambil daftar Operator.',
        });
    }
});
export default router;
//# sourceMappingURL=operator-work.routes.js.map