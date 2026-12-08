'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { useRouter } from 'next/navigation';
import { useAuthStore } from '@/store/authStore';
import {
  createNextAssignment,
  getAvailableWork,
  getMyWork,
  getIncomingTransfers,
  selectTransferProcesses,
  getOperators,
  recordProductionResult,
  completeProductionStep,
  startOperatorWork,
  getOperatorTransferHistory,
  type OperatorUser,
  type OperatorWorkItem,
  type IncomingTransfer,
  type ProductionLot,
  type OperatorTransferHistory,
} from '@/lib/api/operatorWork';

type ResultForm = {
  inputLotId: string;
  processedQuantity: string;
  goodQuantity: string;
  scrapQuantity: string;
  notes: string;
};
type WorkFilter = 'all' | 'new' | 'working' | 'completed';
type TransferForm = {
  sourceLotId: string;
  quantity: string;
  notes: string;
};
type DisplayWorkItem = OperatorWorkItem & {
  incomingTransfer?: IncomingTransfer;
};

function isOwnedWorkByUser(work: DisplayWorkItem, operatorId?: string) {
  if (!operatorId) return false;
  const operatorAssignments = (work.step.assignments ?? []).filter(
    (assignment) =>
      String(assignment.assignedOperator ?? '') === operatorId &&
      Boolean(assignment.lotId),
  );
  if (work.incomingTransfer) {
    const targetLotId = String(
      (work.incomingTransfer.transfer as typeof work.incomingTransfer.transfer & {
        targetLot?: string;
      }).targetLot ?? '',
    );
    return operatorAssignments.some(
      (assignment) =>
        String(assignment.lotId ?? '') === targetLotId &&
        Boolean(assignment.claimedAt || assignment.sourceTransfer),
    );
  }
  // Assignment per lot menjadi sumber status kartu; ownerOperator hanya
  // mewakili proses secara global dan tidak boleh mengklaim lot operator lain.
  if (operatorAssignments.length > 0) {
    const cardLotIds = new Set(
      (work.inputLots ?? []).map((lot) => String(lot._id)),
    );
    const cardAssignments = operatorAssignments.filter(
      (assignment) => cardLotIds.has(String(assignment.lotId ?? '')),
    );
    if (cardAssignments.length > 0) {
      return cardAssignments.some(
        (assignment) => Boolean(assignment.claimedAt || assignment.sourceTransfer),
      );
    }
  }
  return (
    String(work.step.ownerOperator ?? '') === operatorId ||
    operatorAssignments.some((assignment) => Boolean(assignment.claimedAt))
  );
}

function isCompletedWorkForUser(work: OperatorWorkItem, operatorId?: string) {
  if (!operatorId) return false;
  const lotAssignments = (work.step.assignments ?? []).filter(
    (assignment) =>
      String(assignment.assignedOperator ?? '') === operatorId &&
      Boolean(assignment.lotId),
  );
  if (lotAssignments.length > 0) {
    return lotAssignments.every((assignment) => Boolean(assignment.completedAt));
  }
  return (
    String(work.step.ownerOperator ?? '') === operatorId &&
    work.step.status === 'completed' &&
    !(work.inputLots ?? []).some((lot) => lot.availableQuantity > 0)
  );
}

function hasUnclaimedAssignmentForUser(
  work: DisplayWorkItem,
  operatorId?: string,
) {
  if (!operatorId) return false;
  return (work.step.assignments ?? []).some(
    (assignment) =>
      String(assignment.assignedOperator ?? '') === operatorId &&
      Boolean(assignment.lotId) &&
      !assignment.claimedAt &&
      !assignment.completedAt,
  );
}

function canShowAsNewWork(work: DisplayWorkItem, operatorId?: string) {
  const hasUnclaimedAssignment = hasUnclaimedAssignmentForUser(work, operatorId);
  return (
    !isOwnedWorkByUser(work, operatorId) &&
    (work.showInNew === true ||
      (work.step.ownerOperator == null && work.showInNew !== false) ||
      Boolean(work.incomingTransfer)) &&
    work.step.status !== 'cancelled' &&
    (Boolean(work.incomingTransfer) ||
      work.step.status !== 'completed' ||
      hasUnclaimedAssignment)
  );
}

function getUnfinishedSelectedProcessesForLot(
  work: OperatorWorkItem,
  operatorId?: string,
) {
  if (!operatorId) return [];
  const lotIds = new Set([
    ...(work.inputLots ?? []).map((lot) => lot._id),
    ...(work.step.assignments ?? [])
      .filter((assignment) =>
        String(assignment.assignedOperator ?? '') === operatorId,
      )
      .map((assignment) => String(assignment.lotId ?? ''))
      .filter(Boolean),
  ]);
  if (lotIds.size === 0) return [];

  const currentStepHasRecordedAllInput =
    !(work.inputLots ?? []).some(
      (lot) => Number(lot.availableQuantity ?? 0) > 0,
    ) && Number(work.step.quantityProcessed ?? 0) > 0;

  return (work.order.steps ?? []).filter((step) =>
    (step.assignments ?? []).some(
      (assignment) =>
        String(assignment.assignedOperator ?? '') === operatorId &&
        lotIds.has(String(assignment.lotId ?? '')) &&
        !assignment.completedAt &&
        !(step._id === work.step._id && currentStepHasRecordedAllInput),
    ),
  );
}

const emptyResult: ResultForm = {
  inputLotId: '',
  processedQuantity: '0',
  goodQuantity: '0',
  scrapQuantity: '0',
  notes: '',
};
const emptyTransfer: TransferForm = {
  sourceLotId: '',
  quantity: '',
  notes: '',
};
const fieldClass =
  'mt-1.5 min-h-11 w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-blue-500 focus:ring-4 focus:ring-blue-500/10 disabled:cursor-not-allowed disabled:bg-slate-100';
const labelClass = 'block min-w-0 text-sm font-semibold text-slate-700';
const primaryButtonClass =
  'inline-flex min-h-11 items-center justify-center rounded-xl bg-red-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-red-700 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-red-500/20 disabled:cursor-not-allowed disabled:opacity-50';
const secondaryButtonClass =
  'inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-blue-500/10 disabled:cursor-not-allowed disabled:opacity-50';

function formatNumber(value: number) {
  return new Intl.NumberFormat('id-ID').format(value || 0);
}
function getErrorMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : 'Terjadi kesalahan. Silakan coba lagi.';
}
function processName(step: OperatorWorkItem['step']) {
  return (
    step.processName ||
    step.processCode ||
    step.process ||
    `Proses ${step.sequence ?? ''}`
  );
}
function canFinalizeAfterCompletingStep(
  work: OperatorWorkItem,
  operatorId?: string,
) {
  const steps = work.order.steps ?? [];
  const allStepsDoneAfterThisStep = steps.every(
    (step) => {
      if (step._id !== work.step._id)
        return ['completed', 'cancelled'].includes(step.status);
      const lotAssignments = (step.assignments ?? []).filter(
        (assignment) => Boolean(assignment.lotId),
      );
      const completingLotIds = new Set(
        (work.inputLots ?? []).map((lot) => String(lot._id)),
      );
      return lotAssignments.length === 0 || lotAssignments.every(
        (assignment) =>
          Boolean(assignment.completedAt) ||
          (String(assignment.assignedOperator ?? '') ===
            String(operatorId ?? '') &&
            completingLotIds.has(String(assignment.lotId ?? ''))),
      );
    },
  );
  return allStepsDoneAfterThisStep;
}
function productionTargetIsShortAfterCompletingStep(
  work: OperatorWorkItem,
  additionalGoodQuantity = 0,
  operatorId?: string,
) {
  const steps = work.order.steps ?? [];
  if (!canFinalizeAfterCompletingStep(work, operatorId))
    return false;
  const terminalSteps = steps.filter(
    (step) =>
      !steps.some((candidate) =>
        (candidate.dependsOn ?? []).includes(step._id),
      ),
  );
  const projectedGoodQuantity = terminalSteps.reduce(
    (total, step) =>
      total +
      Number(step.quantityGood ?? 0) +
      (step._id === work.step._id ? additionalGoodQuantity : 0),
    0,
  );
  return projectedGoodQuantity < Number(work.order.quantity ?? 0);
}
function productName(work: OperatorWorkItem) {
  return typeof work.order.product === 'object'
    ? work.order.product?.name || 'Produk'
    : work.order.product || 'Produk';
}
function statusLabel(status: string) {
  const labels: Record<string, string> = {
    planned: 'Direncanakan',
    in_progress: 'Sedang berjalan',
    partially_completed: 'Selesai sebagian',
    completed: 'Selesai',
    cancelled: 'Dibatalkan',
  };
  return labels[status] || status;
}
function statusClass(status: string) {
  if (status === 'completed')
    return 'border-emerald-200 bg-emerald-50 text-emerald-700';
  if (status === 'in_progress')
    return 'border-amber-200 bg-amber-50 text-amber-700';
  if (status === 'cancelled') return 'border-red-200 bg-red-50 text-red-700';
  if (status === 'partially_completed')
    return 'border-orange-200 bg-orange-50 text-orange-700';
  return 'border-blue-200 bg-blue-50 text-blue-700';
}
function lotLabel(lot: ProductionLot, index: number) {
  return `Slot-${index + 1} (${formatNumber(lot.availableQuantity)}pcs)`;
}
function Notice({
  type,
  children,
  onClose,
}: {
  type: 'error' | 'success';
  children: ReactNode;
  onClose: () => void;
}) {
  return (
    <div
      role={type === 'error' ? 'alert' : 'status'}
      className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm leading-6 ${type === 'error' ? 'border-red-200 bg-red-50 text-red-800' : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`}
    >
      <div className="min-w-0 break-words">{children}</div>
      <button
        type="button"
        onClick={onClose}
        aria-label="Tutup pesan"
        className="shrink-0 rounded-lg px-2 text-lg leading-5 opacity-70 hover:bg-black/5"
      >
        ×
      </button>
    </div>
  );
}
function QuantityControl({
  label,
  value,
  min = 0,
  max,
  onChange,
  className = '',
}: {
  label: string;
  value: string;
  min?: number;
  max?: number;
  onChange: (value: string) => void;
  className?: string;
}) {
  const current = value === '' ? 0 : Number(value);
  const decrement = () => onChange(String(Math.max(min, current - 1)));
  const increment = () =>
    onChange(
      String(max === undefined ? current + 1 : Math.min(max, current + 1)),
    );

  return (
    <div className={`min-w-0 rounded-2xl p-3 ${className}`}>
      <label className="mb-1.5 block text-xs font-semibold text-slate-600">
        {label}
      </label>
      <div className="flex h-11 w-full min-w-0 items-stretch overflow-hidden rounded-xl border border-slate-200 bg-white">
        <input
          required
          type="number"
          min={min}
          max={max}
          step={1}
          inputMode="numeric"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="h-full min-w-0 w-full flex-1 bg-transparent px-1 text-center text-sm font-bold tabular-nums text-slate-900 outline-none sm:text-base"
        />
        <div className="flex w-8 shrink-0 flex-col border-l border-slate-200 sm:w-9">
          <button
            type="button"
            aria-label={`Tambah ${label}`}
            disabled={max !== undefined && current >= max}
            onClick={increment}
            className="flex h-1/2 flex-1 items-center justify-center text-xs font-bold leading-none text-slate-700 hover:bg-slate-50 disabled:opacity-40"
          >
            +
          </button>
          <div className="h-px w-full bg-slate-200" />
          <button
            type="button"
            aria-label={`Kurangi ${label}`}
            disabled={current <= min}
            onClick={decrement}
            className="flex h-1/2 flex-1 items-center justify-center text-xs font-bold leading-none text-slate-700 hover:bg-slate-50 disabled:opacity-40"
          >
            −
          </button>
        </div>
      </div>
    </div>
  );
}

export default function OperatorPage() {
  const router = useRouter();
  const user = useAuthStore((state) => state.user);
  const [available, setAvailable] = useState<OperatorWorkItem[]>([]);
  const [mine, setMine] = useState<OperatorWorkItem[]>([]);
  const [operators, setOperators] = useState<OperatorUser[]>([]);
  const [incomingTransfers, setIncomingTransfers] = useState<
    IncomingTransfer[]
  >([]);
  const [selectedTransferProcessIds, setSelectedTransferProcessIds] = useState<
    string[]
  >([]);
  const [claimModalTransferId, setClaimModalTransferId] = useState<
    string | null
  >(null);
  // Checklist untuk memilih beberapa proses tersedia sebelum mulai bekerja.
  const [selectedAvailableKeys, setSelectedAvailableKeys] = useState<string[]>(
    [],
  );
  const [claimModalOrderId, setClaimModalOrderId] = useState<string | null>(
    null,
  );
  const [claimModalLotId, setClaimModalLotId] = useState<string | null>(null);
  const [workFilter, setWorkFilter] = useState<WorkFilter>('all');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyKey, setBusyKey] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selectedOperatorIds, setSelectedOperatorIds] = useState<string[]>([]);
  const [selectedWork, setSelectedWork] = useState<OperatorWorkItem | null>(
    null,
  );
  const [resultForm, setResultForm] = useState<ResultForm>(emptyResult);
  const [transferForm, setTransferForm] = useState<TransferForm>(emptyTransfer);
  const [formMode, setFormMode] = useState<'result' | 'transfer' | null>(null);
  const [transferHistory, setTransferHistory] =
    useState<OperatorTransferHistory | null>(null);
  const [transferHistoryLoading, setTransferHistoryLoading] = useState(false);
  const [transferHistoryError, setTransferHistoryError] = useState('');

  async function openTransferHistory(orderId: string, stepId: string) {
    setTransferHistory({ orderNumber: '', stepName: '', history: [], processLots: [], remainingInputLots: [], productionResults: [] });
    setTransferHistoryLoading(true);
    setTransferHistoryError('');
    try {
      setTransferHistory(await getOperatorTransferHistory(orderId, stepId));
    } catch (err) {
      setTransferHistoryError(getErrorMessage(err));
    } finally {
      setTransferHistoryLoading(false);
    }
  }

  const loadWork = useCallback(async (silent = false) => {
    if (silent) setRefreshing(true);
    else setLoading(true);
    try {
      const [availableData, mineData, incomingData] = await Promise.all([
        getAvailableWork(),
        getMyWork(),
        getIncomingTransfers(),
      ]);
      setAvailable(availableData);
      setMine(mineData);
      setIncomingTransfers(incomingData);
      const availableKeys = new Set(
        availableData
          .filter(
            (work) =>
              work.step.ownerOperator == null &&
              !['completed', 'cancelled'].includes(work.step.status),
          )
          .map((work) => `${work.order._id}:${work.step._id}`),
      );
      setSelectedAvailableKeys((current) =>
        current.filter((key) => availableKeys.has(key)),
      );
      setError('');
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const [availableData, mineData, operatorData, incomingData] =
          await Promise.all([
            getAvailableWork(),
            getMyWork(),
            getOperators(),
            getIncomingTransfers(),
          ]);
        if (cancelled) return;
        setAvailable(availableData);
        setMine(mineData);
        setOperators(operatorData);
        setIncomingTransfers(incomingData);
        const selectableKeys = new Set(
          availableData
            .filter(
              (work) =>
                work.step.ownerOperator == null &&
                !['completed', 'cancelled'].includes(work.step.status),
            )
            .map((work) => `${work.order._id}:${work.step._id}`),
        );
        setSelectedAvailableKeys((current) =>
          current.filter((key) => selectableKeys.has(key)),
        );
        setError('');
      } catch (err) {
        if (!cancelled) setError(getErrorMessage(err));
      } finally {
        if (!cancelled) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    };
    void refresh();
    const interval = window.setInterval(() => {
      if (!cancelled) {
        setRefreshing(true);
        void refresh();
      }
    }, 60000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, []);

  const currentList = useMemo<DisplayWorkItem[]>(() => {
    const byStep = new Map<string, DisplayWorkItem>();
    for (const work of available) {
      // Endpoint available juga dapat mengembalikan proses yang sudah menjadi
      // milik operator. Versi itu menggabungkan semua lot; untuk tugas milik
      // operator, gunakan item dari mine yang sudah dipisah per lot.
      const mineWork = mine.find(
        (mineWork) =>
          mineWork.order._id === work.order._id &&
          mineWork.step._id === work.step._id,
      );
      // /mine biasanya memuat seluruh assignment per lot. Jika satu lot belum
      // ikut terambil di sana, pertahankan lot yang masih aktif dari /available
      // alih-alih membuang seluruh hasil proses karena ada satu kartu di /mine.
      if (mineWork) {
        const mineLotIds = new Set(
          (mineWork.inputLots ?? []).map((lot) => String(lot._id)),
        );
        const operatorAssignments = (work.step.assignments ?? []).filter(
          (assignment) =>
            String(assignment.assignedOperator ?? '') ===
              String(user?.id ?? '') &&
            Boolean(assignment.lotId),
        );
        for (const lotId of new Set(
          operatorAssignments.map((assignment) => String(assignment.lotId)),
        )) {
          if (mineLotIds.has(lotId)) continue;
          const lot = (work.inputLots ?? []).find(
            (inputLot) => String(inputLot._id) === lotId,
          );
          if (!lot) continue;
          const lotAssignments = operatorAssignments.filter(
            (assignment) => String(assignment.lotId) === lotId,
          );
          byStep.set(`${work.order._id}:${work.step._id}:${lotId}`, {
            ...work,
            step: { ...work.step, assignments: lotAssignments },
            inputLots: [lot],
            assignedQuantity:
              lotAssignments.reduce(
                (sum, assignment) =>
                  sum + Math.max(0, Number(assignment.quantity ?? 0)),
                0,
              ) || Number(lot.quantity ?? 0),
            availableQuantity: Number(lot.availableQuantity ?? 0),
            showInNew: !lotAssignments.some((assignment) =>
              Boolean(assignment.claimedAt || assignment.sourceTransfer),
            ),
          });
        }
        continue;
      }

      // Jika /mine belum mengembalikan tugas ini, /available tetap harus
      // menampilkan assignment operator per lot, bukan kartu proses gabungan.
      const operatorAssignments = (work.step.assignments ?? []).filter(
        (assignment) =>
          String(assignment.assignedOperator ?? '') ===
            String(user?.id ?? '') &&
          Boolean(assignment.lotId),
      );
      if (operatorAssignments.length > 0) {
        const assignedLotIds = new Set(
          operatorAssignments.map((assignment) => String(assignment.lotId)),
        );
        for (const lotId of assignedLotIds) {
          const lot = (work.inputLots ?? []).find(
            (inputLot) => String(inputLot._id) === lotId,
          );
          if (!lot) continue;
          const lotAssignments = operatorAssignments.filter(
            (assignment) => String(assignment.lotId) === lotId,
          );
          byStep.set(`${work.order._id}:${work.step._id}:${lotId}`, {
            ...work,
            step: { ...work.step, assignments: lotAssignments },
            inputLots: [lot],
            assignedQuantity:
              lotAssignments.reduce(
                (sum, assignment) =>
                  sum + Math.max(0, Number(assignment.quantity ?? 0)),
                0,
              ) || Number(lot.quantity ?? 0),
            availableQuantity: Number(lot.availableQuantity ?? 0),
            showInNew: !lotAssignments.some((assignment) =>
              Boolean(assignment.claimedAt || assignment.sourceTransfer),
            ),
          });
        }
        continue;
      }

      // Jika ada transfer lot yang menunggu proses dipilih, tampilkan kartu
      // transfernya. Kartu available biasa akan memakai startOperatorWork dan
      // dapat mengambil proses tanpa mengikat lot transfer ke proses tujuan.
      const hasPendingTransfer = incomingTransfers.some(
        (transfer) =>
          transfer.order._id === work.order._id &&
          transfer.eligibleSteps.some((step) => step._id === work.step._id),
      );
      if (hasPendingTransfer && !isOwnedWorkByUser(work, user?.id)) continue;
      byStep.set(`${work.order._id}:${work.step._id}`, work);
    }
    for (const work of mine) {
      const operatorLotAssignments = (work.step.assignments ?? []).filter(
        (assignment) =>
          String(assignment.assignedOperator ?? '') ===
            String(user?.id ?? '') &&
          Boolean(assignment.lotId),
      );
      const assignedLotIds = [
        ...new Set(
          operatorLotAssignments.map((assignment) =>
            String(assignment.lotId),
          ),
        ),
      ];

      // A process may have multiple independent lots assigned to one operator.
      // Keep a separate card and quantity for each lot.
      if (assignedLotIds.length > 0) {
        for (const lotId of assignedLotIds) {
          const lot = (work.inputLots ?? []).find(
            (inputLot) => String(inputLot._id) === lotId,
          );
          if (!lot) continue;
          const lotAssignments = operatorLotAssignments.filter(
            (assignment) => String(assignment.lotId) === lotId,
          );
          const lotWork: DisplayWorkItem = {
            ...work,
            step: {
              ...work.step,
              assignments: lotAssignments,
            },
            inputLots: [lot],
            assignedQuantity:
              lotAssignments.reduce(
                (sum, assignment) =>
                  sum + Math.max(0, Number(assignment.quantity ?? 0)),
                0,
              ) || Number(lot.quantity ?? 0),
            availableQuantity: Number(lot.availableQuantity ?? 0),
            showInNew: !lotAssignments.some((assignment) =>
              Boolean(assignment.claimedAt || assignment.sourceTransfer),
            ),
          };
          byStep.set(`${work.order._id}:${work.step._id}:${lotId}`, lotWork);
        }
        continue;
      }

      byStep.set(`${work.order._id}:${work.step._id}`, work);
    }

    // Satu transfer masuk ditampilkan sebagai satu card tugas standar.
    // Daftar proses lengkapnya tetap dipilih melalui modal Kerjakan.
    for (const transfer of incomingTransfers) {
      const targetLotId = String(
        (transfer.transfer as typeof transfer.transfer & { targetLot?: string })
          .targetLot ?? '',
      );
      if (!targetLotId) continue;

      // Setelah operator memilih proses untuk lot transfer ini, kartu transfer
      // umum tidak boleh ikut tampil. Proses yang dipilih sudah dirender satu
      // per step dari `mine`; kartu umum akan menggandakan proses pertama.
      const transferAlreadyAssigned = mine.some(
        (work) =>
          work.order._id === transfer.order._id &&
          (work.step.assignments ?? []).some(
            (assignment) =>
              String(assignment.assignedOperator ?? '') ===
                String(user?.id ?? '') &&
              String(assignment.lotId ?? '') === targetLotId,
          ),
      );
      if (transferAlreadyAssigned) continue;

      const firstStep = [...transfer.eligibleSteps].sort(
        (a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0),
      )[0];
      if (!firstStep) continue;
      const work: DisplayWorkItem = {
        order: transfer.order,
        step: firstStep,
        inputLots: [
          {
            _id: targetLotId,
            lotCode: `TRANSFER-${transfer.transfer._id}`,
            quantity: transfer.transfer.quantity,
            availableQuantity:
              transfer.transfer.availableQuantity ?? transfer.transfer.quantity,
            sourceStepId: transfer.transfer.sourceStepId,
            status: 'active',
          },
        ],
        assignedQuantity: transfer.transfer.quantity,
        availableQuantity: transfer.transfer.quantity,
        canStart: true,
        incomingTransfer: transfer,
      };
      byStep.set(`transfer:${transfer.transfer._id}`, work);
    }

    return Array.from(byStep.values()).sort((a, b) => {
      const orderCompare = String(a.order.orderNumber).localeCompare(
        String(b.order.orderNumber),
      );
      return (
        orderCompare ||
        Number(a.step.sequence ?? 0) - Number(b.step.sequence ?? 0) ||
        String(a.inputLots?.[0]?.lotCode ?? '').localeCompare(
          String(b.inputLots?.[0]?.lotCode ?? ''),
        )
      );
    });
  }, [available, mine, incomingTransfers, user?.id]);
  const workCounts = useMemo(() => {
    const completed = currentList.filter(
      (work) =>
        isCompletedWorkForUser(work, user?.id),
    ).length;
    const newTaskKeys = new Set<string>();
    for (const work of currentList) {
      if (!canShowAsNewWork(work, user?.id))
        continue;

      if (work.incomingTransfer) {
        // Setiap transfer membawa lot sendiri, walaupun berasal dari PO sama.
        newTaskKeys.add(`transfer:${work.incomingTransfer.transfer._id}`);
        continue;
      }

      const productId =
        typeof work.order.product === 'string'
          ? work.order.product
          : (work.order.product?._id ?? productName(work));
      const lotAssignment = (work.step.assignments ?? []).find(
        (assignment) =>
          String(assignment.assignedOperator ?? '') ===
            String(user?.id ?? '') &&
          Boolean(assignment.lotId),
      );
      newTaskKeys.add(
        lotAssignment
          ? `lot:${work.order._id}:${work.step._id}:${lotAssignment.lotId}`
          : `order:${work.order._id}:${productId}`,
      );
    }
    const newlyAvailable = newTaskKeys.size;
    const working = currentList.filter(
      (work) =>
        isOwnedWorkByUser(work, user?.id) &&
        !isCompletedWorkForUser(work, user?.id) &&
        work.step.status !== 'cancelled',
    ).length;
    return {
      all: newlyAvailable + working + completed,
      new: newlyAvailable,
      working,
      completed,
    };
  }, [currentList, user?.id]);
  const filteredList = useMemo(() => {
    const matchesFilter = (work: DisplayWorkItem) => {
      const hasRemainingInput = (work.inputLots ?? []).some(
        (lot) => lot.availableQuantity > 0,
      );
      const isCompleted = isCompletedWorkForUser(work, user?.id);
      const ownedByCurrentOperator = isOwnedWorkByUser(work, user?.id);
      const isNew = canShowAsNewWork(work, user?.id);
      if (workFilter === 'new') return isNew;
      if (workFilter === 'working')
        return (
          ownedByCurrentOperator &&
          !isCompleted &&
          work.step.status !== 'cancelled'
        );
      // Assignment yang selesai tetap harus tampil di tab Selesai meskipun
      // data lama tidak memiliki claimedAt/sourceTransfer.
      if (workFilter === 'completed') return isCompleted;
      return (
        work.step.status !== 'cancelled' &&
        (isNew || ownedByCurrentOperator || isCompleted)
      );
    };

    const matching = currentList.filter(matchesFilter).sort(
      (a, b) => Number(Boolean(b.incomingTransfer)) - Number(Boolean(a.incomingTransfer)),
    );
    // Ringkas semua proses yang belum diklaim menjadi satu kartu per PO
    // dan produk. Proses yang sudah diklaim tetap tampil satu kartu per step.
    const seenUnclaimedOrders = new Set<string>();
    const deduplicated = matching.filter((work) => {
      // Transfer adalah tugas per lot. Dua lot dari PO yang sama tetap harus
      // menjadi dua kartu agar operator bisa memilih proses masing-masing.
      if (work.incomingTransfer) return true;

      const isUnclaimed = canShowAsNewWork(work, user?.id);
      if (!isUnclaimed) return true;
      if ((work.step.assignments ?? []).some(
        (assignment) =>
          String(assignment.assignedOperator ?? '') ===
            String(user?.id ?? '') &&
          Boolean(assignment.lotId),
      )) return true;

      const productId =
        typeof work.order.product === 'string'
          ? work.order.product
          : (work.order.product?._id ?? productName(work));
      const key = `${work.order._id}:${productId}`;
      if (seenUnclaimedOrders.has(key)) return false;
      seenUnclaimedOrders.add(key);
      return true;
    });
    if (workFilter !== 'all') return deduplicated;

    return deduplicated.sort((a, b) => {
      const aIsNew = canShowAsNewWork(a, user?.id);
      const bIsNew = canShowAsNewWork(b, user?.id);
      return Number(bIsNew) - Number(aIsNew);
    });
  }, [currentList, user?.id, workFilter]);
  const selectedAvailableWorks = available.filter(
    (work) =>
      work.order._id === claimModalOrderId &&
      work.canClaim !== false &&
      selectedAvailableKeys.includes(`${work.order._id}:${work.step._id}`),
  );
  const selectedClaimTransfer = incomingTransfers.find(
    (item) => item.transfer._id === claimModalTransferId,
  );
  const transferEligibleStepIds = new Set(
    selectedClaimTransfer?.eligibleSteps.map((step) => step._id) ?? [],
  );
  const transferClaimedSteps = (selectedClaimTransfer?.claimedSteps ?? []).filter(
    ({ step }) => !transferEligibleStepIds.has(step._id),
  );
  const transferClaimedStepIds = new Set(
    transferClaimedSteps.map(({ step }) => step._id),
  );
  const otherAvailableClaimWorks = claimModalTransferId
    ? []
    : available
        .filter(
          (work) =>
            work.order._id === claimModalOrderId &&
            !transferEligibleStepIds.has(work.step._id) &&
            !transferClaimedStepIds.has(work.step._id),
        )
        .sort(
          (a, b) => Number(a.step.sequence ?? 0) - Number(b.step.sequence ?? 0),
        );
  const selectedInputLots = (selectedWork?.inputLots ?? []).filter(
    (lot) => lot.availableQuantity > 0,
  );
  const selectedInputLot =
    selectedInputLots.find((lot) => lot._id === resultForm.inputLotId) ??
    selectedInputLots[0];
  const totalAvailableInputQuantity = selectedInputLots.reduce(
    (total, lot) => total + Math.max(0, Number(lot.availableQuantity) || 0),
    0,
  );
  const enteredProcessedQuantity = Number(resultForm.processedQuantity);
  // Selesai proses hanya boleh dipilih ketika pencatatan ini menghabiskan
  // seluruh input aktif untuk step tersebut. Hasil parsial tetap memakai Simpan hasil.
  const canCompleteStepWithCurrentEntry = Boolean(
    selectedInputLot &&
    Number.isSafeInteger(enteredProcessedQuantity) &&
    enteredProcessedQuantity > 0 &&
    enteredProcessedQuantity === Number(selectedInputLot.availableQuantity) &&
    enteredProcessedQuantity === totalAvailableInputQuantity,
  );
  // Transfer hanya boleh mengambil lot hasil baik dari proses ini, bukan lot input.
  const selectedOutputLots = (selectedWork?.outputLots ?? []).filter(
    (lot, index, all) =>
      lot.availableQuantity > 0 &&
      all.findIndex((item) => item._id === lot._id) === index,
  );
  const selectedOutputLot =
    selectedOutputLots.find((lot) => lot._id === transferForm.sourceLotId) ??
    selectedOutputLots[0];

  async function handleStartSelected() {
    const selectedWorks = selectedAvailableWorks;
    if (
      selectedWorks.length === 0 &&
      selectedTransferProcessIds.length === 0
    ) {
      setError('Centang minimal satu proses yang ingin kamu ambil.');
      return;
    }

    setBusyKey('claim-selected-processes');
    setError('');
    setNotice('');
    const started: string[] = [];
    try {
      const linkedStepIds = new Set<string>();
      const orderTransfers = claimModalTransferId
        ? incomingTransfers.filter(
            (item) => item.transfer._id === claimModalTransferId,
          )
        : incomingTransfers.filter(
            (item) => item.order._id === claimModalOrderId,
          );

      // Kaitkan transfer yang cocok dengan proses terpilih, lalu proses lain
      // tetap diklaim dari checklist yang sama.
      for (const transfer of orderTransfers) {
        const matchingStepIds = claimModalTransferId
          ? selectedTransferProcessIds.filter((stepId) =>
              transfer.eligibleSteps.some((step) => step._id === stepId),
            )
          : selectedWorks
              .filter((work) =>
                transfer.eligibleSteps.some(
                  (step) => step._id === work.step._id,
                ),
              )
              .map((work) => work.step._id);
        if (matchingStepIds.length === 0) continue;
        await selectTransferProcesses(
          transfer.transfer._id,
          matchingStepIds,
        );
        matchingStepIds.forEach((stepId) => linkedStepIds.add(stepId));
        started.push(
          ...matchingStepIds.map((stepId) => {
            const step = transfer.eligibleSteps.find(
              (item) => item._id === stepId,
            );
            return `${transfer.order.orderNumber} · ${step ? processName(step) : 'Proses'}`;
          }),
        );
      }

      // Proses lain dalam PO tetap bisa diklaim dari checklist yang sama.
      for (const work of selectedWorks.filter(
        (item) => !linkedStepIds.has(item.step._id),
      )) {
        const assignedLotId = (work.step.assignments ?? []).find(
          (assignment) =>
            String(assignment.assignedOperator ?? '') ===
              String(user?.id ?? '') &&
            (!claimModalLotId ||
              String(assignment.lotId ?? '') === claimModalLotId),
        )?.lotId;
        await startOperatorWork(
          work.order._id,
          work.step._id,
          claimModalLotId ?? (assignedLotId ? String(assignedLotId) : undefined),
        );
        started.push(`${work.order.orderNumber} · ${processName(work.step)}`);
      }
      setWorkFilter('working');
      setSelectedAvailableKeys([]);
      setSelectedTransferProcessIds([]);
      setClaimModalOrderId(null);
      setClaimModalTransferId(null);
      setClaimModalLotId(null);
      setNotice(
        `Berhasil mengambil ${started.length} proses: ${started.join('; ')}.${claimModalTransferId && linkedStepIds.size > 0 ? ' Lot transfer sudah ditautkan ke proses yang dipilih.' : ''}`,
      );
      await loadWork(true);
    } catch (err) {
      const message = getErrorMessage(err);
      if (started.length > 0) setWorkFilter('working');
      setSelectedAvailableKeys([]);
      setSelectedTransferProcessIds([]);
      await loadWork(true);
      setError(
        started.length > 0
          ? `Sebagian proses berhasil diklaim (${started.length}): ${started.join('; ')}. Proses berikutnya gagal: ${message}. Data sudah dimuat ulang.`
          : message,
      );
    } finally {
      setBusyKey('');
    }
  }

  function openResult(work: OperatorWorkItem) {
    const lots = work.inputLots ?? [];
    setSelectedWork(work);
    setFormMode('result');
    setResultForm({
      ...emptyResult,
      inputLotId: lots[0]?._id ?? '',
      processedQuantity: '0',
      goodQuantity: '0',
      scrapQuantity: '0',
    });
    setTransferForm(emptyTransfer);
    setError('');
    setNotice('');
  }

  function openTransfer(work: OperatorWorkItem) {
    const lots = (work.outputLots ?? []).filter(
      (lot, index, all) =>
        lot.availableQuantity > 0 &&
        all.findIndex((item) => item._id === lot._id) === index,
    );
    setSelectedWork(work);
    setFormMode('transfer');
    setTransferForm({
      ...emptyTransfer,
      sourceLotId: lots[0]?._id ?? '',
      quantity: lots[0] ? String(lots[0].availableQuantity) : '',
    });
    setSelectedOperatorIds([]);
    setResultForm(emptyResult);
    setError('');
    setNotice('');
  }

  async function handleRecordResult(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedWork) return;
    const submitter = (event.nativeEvent as SubmitEvent)
      .submitter as HTMLButtonElement | null;
    const completeStep = submitter?.value === 'complete-step';
    const processedQuantity = Number(resultForm.processedQuantity);
    const goodQuantity = Number(resultForm.goodQuantity);
    const scrapQuantity = Number(resultForm.scrapQuantity);
    const inputLot =
      selectedInputLots.find((lot) => lot._id === resultForm.inputLotId) ??
      selectedInputLots[0];
    if (!inputLot)
      return setError(
        'Tidak ada lot input aktif yang tersedia. Jika proses telanjur berstatus selesai, stok input yang tersisa akan membuka pencatatan lanjutan.',
      );
    if (!Number.isSafeInteger(processedQuantity) || processedQuantity < 1)
      return setError('Jumlah diproses harus bilangan bulat minimal 1.');
    if (
      !Number.isSafeInteger(goodQuantity) ||
      goodQuantity < 0 ||
      !Number.isSafeInteger(scrapQuantity) ||
      scrapQuantity < 0
    )
      return setError(
        'Jumlah baik dan rusak harus berupa bilangan bulat nol atau lebih.',
      );
    if (goodQuantity + scrapQuantity !== processedQuantity)
      return setError(
        'Jumlah produk baik + rusak harus sama dengan jumlah diproses.',
      );
    if (processedQuantity > inputLot.availableQuantity)
      return setError(
        `Jumlah diproses melebihi stok lot terpilih (${formatNumber(inputLot.availableQuantity)} unit).`,
      );
    if (completeStep && !canCompleteStepWithCurrentEntry)
      return setError(
        `Proses belum bisa diselesaikan. Total input aktif yang tersisa ${formatNumber(totalAvailableInputQuantity)} unit. Jika baru mengerjakan sebagian, klik Simpan hasil terlebih dahulu. Catat sisa input pada pencatatan berikutnya, lalu pilih Selesai proses ketika semua input sudah diproses.`,
      );

    const key = `${selectedWork.order._id}:${selectedWork.step._id}:result`;
    setBusyKey(key);
    setError('');
    setNotice('');
    try {
      const resultResponse = await recordProductionResult(
        selectedWork.order._id,
        selectedWork.step._id,
        {
          idempotencyKey: crypto.randomUUID(),
          notes: resultForm.notes,
          completeStep,
          allocations: [
            {
              inputLot: inputLot._id,
              quantityProcessed: processedQuantity,
              goodQuantity,
              scrapQuantity,
            },
          ],
        },
      );
      // Endpoint pencatatan melakukan finalisasi PO secara atomik bila seluruh
      // proses dan lot sudah selesai. Jangan memanggil finalisasi terpisah dari
      // snapshot UI: transfer lot lain yang belum dipilih prosesnya bisa masih
      // terbuka dan akan menghasilkan 409 meskipun pencatatan lot ini berhasil.
      const productionCompleted =
        resultResponse.data?.productionOrder?.status === 'completed';
      const targetStillShort =
        completeStep &&
        productionTargetIsShortAfterCompletingStep(
          selectedWork,
          goodQuantity,
          user?.id,
        );
      setNotice(
        `Hasil tersimpan: ${formatNumber(processedQuantity)} diproses, ${formatNumber(goodQuantity)} baik, ${formatNumber(scrapQuantity)} rusak${productionCompleted ? `. Semua proses selesai; ${formatNumber(selectedWork.order.steps?.reduce((total, step) => total + Number(step.quantityGood ?? 0), 0) ?? goodQuantity)} unit barang baik aktual masuk ke Finished Goods${targetStillShort ? ` (target PO ${formatNumber(selectedWork.order.quantity)} unit belum tercapai)` : ''}.` : targetStillShort ? `. Semua proses telah ditutup; finalisasi Finished Goods sedang diproses.` : completeStep ? '. Proses ditandai selesai.' : '. Proses masih dapat menerima pencatatan hasil berikutnya.'}`,
      );
      setSelectedWork(null);
      setFormMode(null);
      setResultForm(emptyResult);
      await loadWork(true);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusyKey('');
    }
  }

  async function handleCompleteStepWithoutResult(work: OperatorWorkItem) {
    const hasLotAssignment = (work.step.assignments ?? []).some(
      (assignment) =>
        String(assignment.assignedOperator ?? '') === String(user?.id ?? '') &&
        Boolean(assignment.lotId),
    );
    if (work.step.status === 'completed' && !hasLotAssignment) return;
    const hasRemainingInput = (work.inputLots ?? []).some(
      (lot) => Number(lot.availableQuantity) > 0,
    );
    if (hasRemainingInput) {
      setError(
        'Masih ada input yang tersedia. Catat sisa input sebelum menyelesaikan proses.',
      );
      return;
    }
    if (Number(work.step.quantityProcessed ?? 0) <= 0) {
      setError(
        'Proses belum memiliki hasil produksi. Catat hasil terlebih dahulu.',
      );
      return;
    }
    const confirmed = window.confirm(
      `Tandai proses ${processName(work.step)} pada ${work.order.orderNumber} selesai tanpa mencatat hasil baru?`,
    );
    if (!confirmed) return;
    const key = `complete-step:${work.order._id}:${work.step._id}`;
    setBusyKey(key);
    setError('');
    setNotice('');
    try {
      const cardInputLotId = work.inputLots?.[0]?._id;
      const hasCurrentOperatorLotAssignment = (
        work.step.assignments ?? []
      ).some(
        (assignment) =>
          String(assignment.assignedOperator ?? '') ===
            String(user?.id ?? '') &&
          String(assignment.lotId ?? '') === String(cardInputLotId ?? ''),
      );
      const lotId = hasCurrentOperatorLotAssignment
        ? cardInputLotId
        : undefined;
      const completionResponse = await completeProductionStep(
        work.order._id,
        work.step._id,
        lotId,
      );
      // Backend mencoba finalisasi setelah menutup assignment lot ini, dan
      // menahan PO tetap berjalan jika masih ada lot transfer lain yang aktif.
      const productionCompleted =
        completionResponse.data?.orderStatus === 'completed';
      const targetStillShort = productionTargetIsShortAfterCompletingStep(
        work,
        0,
        user?.id,
      );
      setNotice(
        productionCompleted
          ? `Proses ${processName(work.step)} selesai. Semua proses pada lot sudah tercatat dan barang baik aktual masuk ke Finished Goods${targetStillShort ? `; target PO ${formatNumber(work.order.quantity)} unit belum tercapai` : ''}.`
          : completionResponse.message ??
              `Proses ${processName(work.step)} selesai, tetapi FG belum dibuat.`,
      );
      setSelectedWork(null);
      setFormMode(null);
      await loadWork(true);
    } catch (err) {
      setError(getErrorMessage(err));
      await loadWork(true);
    } finally {
      setBusyKey('');
    }
  }

  async function handleTransfer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedWork) return;
    const sourceLot =
      selectedOutputLots.find((lot) => lot._id === transferForm.sourceLotId) ??
      selectedOutputLots[0];
    const quantity = Number(transferForm.quantity);
    if (!sourceLot)
      return setError(
        'Tidak ada lot hasil aktif yang dapat diserahkan. Catat hasil produksi terlebih dahulu.',
      );
    const recipientIds = [...new Set(selectedOperatorIds)];
    if (recipientIds.length === 0)
      return setError('Pilih minimal satu Operator penerima.');
    if (!Number.isSafeInteger(quantity) || quantity < 1)
      return setError('Jumlah transfer harus bilangan bulat minimal 1.');
    if (quantity < recipientIds.length)
      return setError(
        `Jumlah transfer minimal ${recipientIds.length} unit karena setiap operator harus menerima minimal 1 unit.`,
      );
    if (quantity > sourceLot.availableQuantity)
      return setError(
        `Jumlah transfer melebihi stok lot (${formatNumber(sourceLot.availableQuantity)} unit).`,
      );
    const key = `${selectedWork.order._id}:${selectedWork.step._id}:transfer`;
    setBusyKey(key);
    setError('');
    setNotice('');
    try {
      await createNextAssignment(
        selectedWork.order._id,
        selectedWork.step._id,
        {
          targetOperatorIds: recipientIds,
          sourceLotId: sourceLot._id,
          quantity,
          idempotencyKey: crypto.randomUUID(),
          notes: transferForm.notes,
        },
      );
      setNotice(
        `Berhasil mengirim ${formatNumber(quantity)} unit ke ${recipientIds.length} operator. Setiap operator menerima bagian kuantitasnya dan memilih proses tujuan sendiri.`,
      );
      setSelectedWork(null);
      setFormMode(null);
      setTransferForm(emptyTransfer);
      setSelectedOperatorIds([]);
      await loadWork(true);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusyKey('');
    }
  }

  if (user && user.role !== 'operator') {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-slate-50 px-4 py-8 text-slate-800">
        <section className="w-full max-w-md rounded-2xl border border-red-200 bg-white p-6 shadow-sm">
          <div className="flex size-12 items-center justify-center rounded-xl bg-red-50 text-xl font-bold text-red-600">
            !
          </div>
          <h1 className="mt-4 text-xl font-bold">Akses ditolak</h1>
          <p className="mt-2 text-sm leading-6 text-slate-500">
            Halaman ini hanya tersedia untuk akun Operator.
          </p>
          <button
            type="button"
            onClick={() => router.push('/dashboard')}
            className={`${primaryButtonClass} mt-5 w-full`}
          >
            Kembali ke Dashboard
          </button>
        </section>
      </main>
    );
  }

  return (
    <main className="min-h-dvh overflow-x-hidden bg-white text-slate-900">
      <div className="mx-auto w-full max-w-5xl space-y-6 px-2 py-4 sm:px-3 sm:py-6">
        <section className="relative overflow-hidden rounded-2xl bg-white px-1 py-2">
          <div className="pointer-events-none absolute -right-8 -top-10 h-28 w-64 rotate-[32deg] bg-gradient-to-r from-red-600 to-blue-800 opacity-95" />
          <div className="relative flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex size-12 items-center justify-center rounded-full bg-[#102b59] text-lg font-black text-white shadow-sm">
                FS
              </div>
              <p className="text-xl font-extrabold tracking-tight text-[#102b59]">
                Fahrul Store
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadWork(true)}
              disabled={refreshing}
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50"
            >
              {refreshing ? 'Memuat...' : 'Refresh'}
            </button>
          </div>
          <div className="relative mt-9">
            <h1 className="text-3xl font-extrabold leading-tight tracking-tight text-[#101d3b] sm:text-4xl">
              Halo, {user?.username || 'Operator'}
            </h1>
            <p className="mt-1 text-2xl font-bold text-[#101d3b] sm:text-3xl">
              Selamat <span className="text-red-600">bekerja!</span>
            </p>
            <div className="mt-2 h-1 w-28 rounded-full bg-red-600" />
          </div>
        </section>

        {error && (
          <Notice type="error" onClose={() => setError('')}>
            {error}
          </Notice>
        )}
        {notice && (
          <Notice type="success" onClose={() => setNotice('')}>
            {notice}
          </Notice>
        )}

        <nav
          aria-label="Filter pekerjaan"
          className="flex w-full items-center gap-6 overflow-x-auto border-b border-slate-200 px-1"
        >
          {(
            [
              ['all', 'Semua', workCounts.all],
              ['new', 'Baru', workCounts.new],
              ['working', 'Dikerjakan', workCounts.working],
              ['completed', 'Selesai', workCounts.completed],
            ] as const
          ).map(([value, label, count]) => (
            <button
              key={value}
              type="button"
              onClick={() => setWorkFilter(value)}
              className={`relative shrink-0 py-3 text-sm font-semibold transition ${
                workFilter === value
                  ? 'text-blue-700'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              {label} ({count})
              {workFilter === value && (
                <span className="absolute inset-x-0 -bottom-px h-[3px] rounded-full bg-blue-700" />
              )}
            </button>
          ))}
        </nav>

        <section className="overflow-hidden bg-transparent">
          <div className="mb-3">
            <h2 className="text-lg font-extrabold text-[#101d3b]">
              Daftar pekerjaan
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              Tugas baru dan proses yang sudah dikerjakan dalam satu daftar.
            </p>
          </div>

          {loading ? (
            <div className="p-10 text-center text-sm text-slate-500">
              Memuat pekerjaan Operator...
            </div>
          ) : filteredList.length === 0 ? (
            <div className="p-8 text-center sm:p-12">
              <div className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-blue-50 text-xl text-blue-700">
                ✓
              </div>
              <h3 className="mt-4 font-bold text-slate-900">
                {workFilter === 'all'
                  ? 'Belum ada pekerjaan'
                  : workFilter === 'new'
                    ? 'Tidak ada tugas baru'
                    : workFilter === 'working'
                      ? 'Tidak ada pekerjaan yang sedang dikerjakan'
                      : 'Belum ada pekerjaan selesai'}
              </h3>
              <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-slate-500">
                Pekerjaan akan muncul saat Production Order ditugaskan kepadamu.
              </p>
              <button
                type="button"
                onClick={() => void loadWork(true)}
                className={`${secondaryButtonClass} mt-5`}
              >
                Periksa lagi
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-2 p-2 lg:grid-cols-2">
              {filteredList.map((work) => {
                const availableProcessCount = available.filter(
                  (item) =>
                    item.order._id === work.order._id &&
                    item.step.ownerOperator == null &&
                    !['completed', 'cancelled'].includes(item.step.status),
                ).length;
                const cardLotId =
                  work.inputLots?.length === 1
                    ? String(work.inputLots[0]._id)
                    : '';
                const cardKey = work.incomingTransfer
                  ? `transfer:${work.incomingTransfer.transfer._id}`
                  : `${work.order._id}:${work.step._id}${cardLotId ? `:lot:${cardLotId}` : ''}`;
                const hasRemainingInput = (work.inputLots ?? []).some(
                  (lot) => lot.availableQuantity > 0,
                );
                const ownedByCurrentOperator = isOwnedWorkByUser(
                  work,
                  user?.id,
                );
                const hasLotAssignmentForCurrentOperator = (
                  work.step.assignments ?? []
                ).some(
                  (assignment) =>
                    String(assignment.assignedOperator ?? '') ===
                      String(user?.id ?? '') &&
                    Boolean(assignment.lotId),
                );
                const workCompletedForCurrentOperator =
                  isCompletedWorkForUser(work, user?.id);
                const remainingByOperator = new Map<string, number>();
                for (const lot of work.remainingOperatorLots ?? []) {
                  remainingByOperator.set(
                    lot.operatorName,
                    (remainingByOperator.get(lot.operatorName) ?? 0) +
                      Math.max(0, Number(lot.quantity ?? 0)),
                  );
                }
                // Koreksi tampilan data lama: completed + stok input tersisa
                // berarti proses masih perlu dilanjutkan, bukan benar-benar selesai.
                const displayStatus = workCompletedForCurrentOperator
                  ? 'completed'
                  : work.step.status === 'completed' && hasRemainingInput
                    ? 'partially_completed'
                    : work.step.status;
                const canRecordResult =
                  work.step.status !== 'cancelled' &&
                  hasRemainingInput &&
                  (work.step.status !== 'completed' || hasRemainingInput);
                const allInputLotsRecorded =
                  !hasRemainingInput &&
                  Number(work.step.quantityProcessed ?? 0) > 0;
                const allOutputLotsSent = work.outputLotsTransferred === true;
                const unfinishedSelectedProcesses =
                  getUnfinishedSelectedProcessesForLot(work, user?.id);
                const currentAssignedLotIds = new Set(
                  (work.step.assignments ?? [])
                    .filter(
                      (assignment) =>
                        String(assignment.assignedOperator ?? '') ===
                        String(user?.id ?? '') &&
                        Boolean(assignment.lotId),
                    )
                    .map((assignment) => String(assignment.lotId)),
                );
                const hasSelectedLaterProcess = (work.order.steps ?? []).some(
                  (step) =>
                    Number(step.sequence ?? 0) >
                      Number(work.step.sequence ?? 0) &&
                    (step.assignments ?? []).some(
                      (assignment) =>
                        String(assignment.assignedOperator ?? '') ===
                          String(user?.id ?? '') &&
                        currentAssignedLotIds.has(
                          String(assignment.lotId ?? ''),
                        ),
                    ),
                );
                const hasTransferableOutput = (work.outputLots ?? []).some(
                  (lot) => lot.availableQuantity > 0,
                );
                const hasOtherUnfinishedProcess = (work.order.steps ?? []).some(
                  (step) =>
                    step._id !== work.step._id &&
                    !['completed', 'cancelled'].includes(String(step.status)),
                );
                return (
                  <article
                    key={cardKey}
                    role={ownedByCurrentOperator || workCompletedForCurrentOperator ? 'button' : undefined}
                    tabIndex={ownedByCurrentOperator || workCompletedForCurrentOperator ? 0 : undefined}
                    onClick={(event) => {
                      if (
                        (!ownedByCurrentOperator && !workCompletedForCurrentOperator) ||
                        (event.target as HTMLElement).closest('button')
                      )
                        return;
                      void openTransferHistory(work.order._id, work.step._id);
                    }}
                    onKeyDown={(event) => {
                      if (
                        (ownedByCurrentOperator || workCompletedForCurrentOperator) &&
                        (event.key === 'Enter' || event.key === ' ')
                      ) {
                        event.preventDefault();
                        void openTransferHistory(work.order._id, work.step._id);
                      }
                    }}
                    aria-label={
                      ownedByCurrentOperator || workCompletedForCurrentOperator
                        ? `Lihat riwayat transfer ${work.order.orderNumber}`
                        : undefined
                    }
                    className={`min-w-0 rounded-2xl border border-slate-200 border-l-4 ${displayStatus === 'completed' ? 'border-l-green-600' : displayStatus === 'in_progress' || displayStatus === 'partially_completed' ? 'border-l-blue-600' : 'border-l-red-600'} bg-white p-2 shadow-sm transition ${ownedByCurrentOperator || workCompletedForCurrentOperator ? 'cursor-pointer hover:shadow-md focus:outline-none focus:ring-2 focus:ring-blue-500' : ''}`}
                  >
                    <div className="flex min-w-0 items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h3 className="break-words text-lg font-extrabold leading-snug text-slate-900">
                          {productName(work)}
                        </h3>
                        <div className="mt-2 inline-flex max-w-full items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1">
                          <span className="shrink-0 text-[10px] font-bold uppercase tracking-wide text-slate-400">
                            No. PO
                          </span>
                          <span className="break-all text-xs font-bold text-slate-600">
                            {work.order.orderNumber}
                          </span>
                        </div>
                      </div>
                      <span
                        className={`shrink-0 rounded-lg border-0 px-3 py-1.5 text-xs font-bold ${displayStatus === 'completed' ? 'bg-green-500 text-white' : displayStatus === 'in_progress' || displayStatus === 'partially_completed' ? 'bg-blue-600 text-white' : 'bg-yellow-400 text-slate-900'}`}
                      >
                        {workCompletedForCurrentOperator
                          ? work.step.status === 'completed'
                            ? `${processName(work.step)} selesai`
                            : `${processName(work.step)} tugas selesai`
                          : ownedByCurrentOperator &&
                              ['in_progress', 'partially_completed'].includes(
                                displayStatus,
                              )
                            ? `${processName(work.step)} sedang berjalan`
                            : work.step.ownerOperator == null || work.showInNew === true || work.incomingTransfer
                              ? 'Tugas'
                              : displayStatus === 'partially_completed'
                                ? `${processName(work.step)} selesai sebagian`
                                : statusLabel(displayStatus)}
                      </span>
                    </div>
                    <div className="mt-2 rounded-xl bg-slate-100/80 px-3 py-2">
                      {/* <p className="text-xs font-bold uppercase tracking-wide text-blue-700">
                        Proses produksi
                        {work.step.ownerOperator == null && !work.incomingTransfer
                          ? ` · ${availableProcessCount} proses tersedia`
                          : ` · Urutan ${work.step.sequence ?? '-'}`}
                      </p> */}
                      {/* <p className="mt-1 font-bold text-slate-900">
                        {processName(work.step)}
                      </p> */}
                      <div className="mt-2 grid grid-cols-2 gap-2 pt-2 text-xs">
                        <div>
                          <p className="text-slate-500">Jumlah Dikirim</p>
                          <p className="mt-1 font-bold text-slate-900">
                            {(work.assignedQuantity ?? work.availableQuantity) > 0
                              ? `${formatNumber(work.assignedQuantity ?? work.availableQuantity)} unit`
                              : 'Menunggu lot'}
                          </p>
                        </div>
                        <div>
                          <p className="text-slate-500">Lot input tersedia</p>
                          <p className="mt-1 font-bold text-emerald-700">
                            {work.availableQuantity > 0
                              ? `${formatNumber(work.availableQuantity)} unit`
                              : 'Belum tersedia'}
                          </p>
                        </div>
                      </div>
                    </div>
                    {workCompletedForCurrentOperator &&
                      remainingByOperator.size > 0 && (
                        <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800">
                          Sisa lot proses ini sedang di:
                          {' '}
                          {[...remainingByOperator.entries()]
                            .map(
                              ([operatorName, quantity]) =>
                                `${operatorName} (${formatNumber(quantity)} unit)`,
                            )
                            .join(', ')}
                        </p>
                      )}
                    {work.incomingTransfer && (
                      <p className="mt-2 rounded-lg bg-blue-50 px-3 py-2 text-xs text-blue-800">
                        Lot {work.incomingTransfer.transfer.lotName || `${work.incomingTransfer.transfer.senderName || 'Operator'}-${formatNumber(work.incomingTransfer.transfer.quantity)}pcs`}
                        {' · '}dikirim oleh {work.incomingTransfer.transfer.senderName || 'Operator'} dari{' '}
                        {work.incomingTransfer.sourceStep?.processName ||
                          work.incomingTransfer.sourceStep?.processCode ||
                          work.incomingTransfer.sourceStep?.process ||
                          'proses sebelumnya'}{' '}
                        ·{' '}
                        {formatNumber(work.incomingTransfer.transfer.quantity)}{' '}
                        unit · {work.incomingTransfer.eligibleSteps.length}{' '}
                        proses tersedia untuk dipilih
                      </p>
                    )}
                    {/* <div className="mt-2 grid grid-cols-3 gap-1.5">
                      <div className="rounded-xl bg-slate-50 p-2">
                        <p className="text-xs text-slate-500">Diproses</p>
                        <p className="mt-1 font-bold text-slate-900">
                          {formatNumber(work.step.quantityProcessed ?? 0)}
                        </p>
                      </div>
                      <div className="rounded-xl bg-emerald-50 p-2">
                        <p className="text-xs text-emerald-700">Baik</p>
                        <p className="mt-1 font-bold text-emerald-800">
                          {formatNumber(work.step.quantityGood ?? 0)}
                        </p>
                      </div>
                      <div className="rounded-xl bg-red-50 p-2">
                        <p className="text-xs text-red-700">Rusak</p>
                        <p className="mt-1 font-bold text-red-800">
                          {formatNumber(work.step.quantityScrap ?? 0)}
                        </p>
                      </div>
                    </div> */}
                    {/* {(work.inputLots?.length ?? 0) > 0 && (
                      <p className="mt-3 text-xs leading-5 text-slate-500">
                        Lot input:{' '}
                        {work.inputLots
                          .filter((lot) => lot.availableQuantity > 0)
                          .map(
                            (lot, index) =>
                              lotLabel(lot, index),
                          )
                          .join(', ') || 'Tidak ada stok tersisa'}
                      </p>
                    )} */}
                    <div className="mt-3 flex flex-wrap gap-2">
                      {(canShowAsNewWork(work, user?.id) ||
                        Boolean(work.incomingTransfer)) && (
                          <button
                            type="button"
                            disabled={Boolean(busyKey)}
                            onClick={() => {
                              setClaimModalOrderId(work.order._id);
                              setClaimModalLotId(
                                work.inputLots?.length === 1 &&
                                  (work.step.assignments ?? []).some(
                                    (assignment) =>
                                      String(assignment.assignedOperator ?? '') ===
                                        String(user?.id ?? '') &&
                                      String(assignment.lotId ?? '') ===
                                        String(work.inputLots?.[0]?._id ?? ''),
                                  )
                                  ? String(work.inputLots[0]._id)
                                  : null,
                              );
                              setClaimModalTransferId(
                                work.incomingTransfer?.transfer._id ?? null,
                              );
                              setSelectedAvailableKeys([]);
                              setSelectedTransferProcessIds([]);
                              setError('');
                              setNotice('');
                            }}
                            className={primaryButtonClass}
                          >
                            Kerjakan
                          </button>
                        )}
                      {ownedByCurrentOperator &&
                        (canRecordResult || allInputLotsRecorded) && (
                          <button
                            type="button"
                            disabled={Boolean(busyKey) || allInputLotsRecorded}
                            onClick={() => openResult(work)}
                            className={`${primaryButtonClass} min-h-9 px-3 py-2 bg-blue-600 hover:bg-blue-700 focus-visible:ring-blue-500/20`}
                          >
                            {allInputLotsRecorded
                              ? 'Semua tercatat'
                              : 'Catat hasil'}
                          </button>
                        )}
                      {ownedByCurrentOperator &&
                        work.step.status !== 'cancelled' &&
                        hasOtherUnfinishedProcess &&
                        !hasSelectedLaterProcess &&
                        unfinishedSelectedProcesses.length === 0 &&
                        (hasTransferableOutput || allOutputLotsSent) && (
                          <button
                            type="button"
                            disabled={
                              Boolean(busyKey) ||
                              allOutputLotsSent
                            }
                            onClick={() => {
                              if (
                                selectedWork?.order._id === work.order._id &&
                                selectedWork?.step._id === work.step._id &&
                                formMode === 'transfer'
                              ) {
                                setSelectedWork(null);
                                setFormMode(null);
                              } else {
                                openTransfer(work);
                              }
                            }}
                            className={secondaryButtonClass}
                          >
                            {allOutputLotsSent
                                ? 'Terkirim'
                                : selectedWork?.order._id ===
                                        work.order._id &&
                                      selectedWork?.step._id ===
                                        work.step._id &&
                                      formMode === 'transfer'
                                  ? 'Tutup Kirim Ke'
                                  : 'Kirim Ke'}
                          </button>
                        )}
                      {ownedByCurrentOperator &&
                        hasTransferableOutput &&
                        unfinishedSelectedProcesses.length > 0 && (
                          <p className="basis-full rounded-lg bg-amber-50 px-3 py-2 text-sm font-medium text-amber-800">
                            Selesaikan proses{' '}
                            {unfinishedSelectedProcesses
                              .map((step) => processName(step))
                              .join(', ')}{' '}
                            untuk mengirim ke proses selanjutnya.
                          </p>
                        )}
                      {ownedByCurrentOperator &&
                        !workCompletedForCurrentOperator &&
                        !hasRemainingInput &&
                        (hasLotAssignmentForCurrentOperator ||
                          (['in_progress', 'partially_completed'].includes(
                            work.step.status,
                          ) &&
                            Number(work.step.quantityProcessed ?? 0) > 0)) && (
                          <button
                            type="button"
                            disabled={Boolean(busyKey)}
                            onClick={() =>
                              void handleCompleteStepWithoutResult(work)
                            }
                            className={`${primaryButtonClass} bg-emerald-600 hover:bg-emerald-700 focus-visible:ring-emerald-500/20`}
                            title="Menyelesaikan tugas proses untuk lot yang ditugaskan kepada Anda"
                          >
                            {busyKey ===
                            `complete-step:${work.order._id}:${work.step._id}`
                              ? 'Menyelesaikan proses...'
                              : 'Selesaikan proses'}
                          </button>
                        )}
                      {ownedByCurrentOperator &&
                        workCompletedForCurrentOperator &&
                        !hasRemainingInput && (
                          <span className="inline-flex min-h-11 items-center rounded-xl bg-emerald-50 px-4 text-sm font-semibold text-emerald-700">
                            {processName(work.step)} selesai
                          </span>
                        )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {transferHistory && (
          <div
            className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/60 p-4"
            onClick={(event) => {
              if (event.target === event.currentTarget) setTransferHistory(null);
            }}
          >
            <section
              role="dialog"
              aria-modal="true"
              aria-labelledby="transfer-history-title"
              className="max-h-[85dvh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-4 shadow-2xl"
            >
              <div className="mb-4 flex items-start justify-between gap-3">
                <div>
                  <h2
                    id="transfer-history-title"
                    className="text-lg font-extrabold text-slate-900"
                  >
                    Riwayat proses & lot
                  </h2>
                  <p className="mt-1 text-sm text-slate-500">
                    {transferHistory.orderNumber
                      ? `${transferHistory.orderNumber} · ${transferHistory.stepName || 'Proses'}`
                      : 'Memuat riwayat...'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setTransferHistory(null)}
                  className="rounded-lg px-3 py-1 text-xl text-slate-500 hover:bg-slate-100"
                  aria-label="Tutup riwayat"
                >
                  ×
                </button>
              </div>

              {transferHistoryLoading ? (
                <p className="py-8 text-center text-sm text-slate-500">
                  Memuat riwayat transfer...
                </p>
              ) : transferHistoryError ? (
                <p className="rounded-xl bg-red-50 p-3 text-sm text-red-700">
                  {transferHistoryError}
                </p>
              ) : transferHistory.history.length === 0 ? (
                <p className="rounded-xl bg-slate-50 p-4 text-sm text-slate-600">
                  Belum ada catatan transfer lot untuk proses ini.
                </p>
              ) : (
                <div className="space-y-2">
                  <p className="px-1 text-xs text-slate-500">
                    Riwayat transfer lot masuk dan keluar pada proses ini.
                  </p>
                  {transferHistory.history.map((item, index) => (
                    <article
                      key={item.id}
                      className="rounded-xl border border-slate-200 bg-slate-50 p-3"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <p className="text-sm font-bold text-slate-900">
                          {item.lotName}
                        </p>
                        <span className="shrink-0 rounded-full bg-blue-50 px-2.5 py-1 text-xs font-bold text-blue-700">
                          #{index + 1}
                        </span>
                      </div>
                      <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
                        <div>
                          <dt className="text-slate-500">
                            {item.direction === 'outgoing' ? 'Dikirim oleh' : 'Diterima dari'}
                          </dt>
                          <dd className="font-semibold text-slate-800">
                            {item.senderName}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500">
                            {item.direction === 'outgoing' ? 'Dikirim ke' : 'Penerima'}
                          </dt>
                          <dd className="font-semibold text-slate-800">
                            {item.recipientName}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500">Jumlah</dt>
                          <dd className="font-semibold text-slate-800">
                            {formatNumber(item.quantity)} unit
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500">Operator terakhir</dt>
                          <dd className="font-semibold text-slate-800">
                            {item.currentOperatorName}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500">Status</dt>
                          <dd className="font-semibold text-slate-800">
                            {item.lastStatus === 'waiting_process_selection'
                              ? 'Menunggu pilih proses'
                              : statusLabel(item.lastStatus)}
                          </dd>
                        </div>
                        <div className="col-span-2">
                          <dt className="text-slate-500">Proses tujuan</dt>
                          <dd className="font-semibold text-slate-800">
                            {item.targetProcess}
                          </dd>
                        </div>
                      </dl>
                    </article>
                  ))}
                </div>
              )}
              {!transferHistoryLoading && !transferHistoryError && (
                <div className="mt-5">
                  <h3 className="mb-2 text-sm font-bold text-slate-900">Hasil produksi yang dicatat</h3>
                  {transferHistory.productionResults.length === 0 ? (
                    <p className="rounded-xl bg-slate-50 p-3 text-sm text-slate-600">Belum ada hasil produksi yang tercatat untuk operator ini.</p>
                  ) : (
                    <div className="space-y-2">
                      {transferHistory.productionResults.map((result) => (
                        <article key={result.id} className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                          <p className="text-sm font-semibold text-slate-700">Dicatat oleh {result.operatorName}{result.recordedAt ? ` · ${new Date(result.recordedAt).toLocaleString('id-ID')}` : ''}</p>
                          <div className="mt-2 grid grid-cols-3 gap-2 text-sm">
                            <p className="text-slate-600">Diproses <strong className="text-slate-900">{formatNumber(result.inspectedQuantity)}</strong></p>
                            <p className="text-emerald-700">Baik <strong>{formatNumber(result.goodQuantity)}</strong></p>
                            <p className="text-red-700">Rusak <strong>{formatNumber(result.scrapQuantity)}</strong></p>
                          </div>
                        </article>
                      ))}
                    </div>
                  )}
                  <p className="mt-2 text-xs text-slate-500">Tab Selesai menunjukkan penugasan lot operator ini sudah selesai diproses. Status ini tidak selalu berarti lot sudah ditransfer atau seluruh PO selesai.</p>
                </div>
              )}
              {!transferHistoryLoading && !transferHistoryError && transferHistory.processLots.length > 0 && (
                <div className="mt-5">
                  <h3 className="mb-2 text-sm font-bold text-slate-900">Posisi lot dari proses ini</h3>
                  <div className="space-y-2">
                    {transferHistory.processLots.map((lot) => (
                      <article key={lot.id} className="rounded-xl border border-slate-200 p-3">
                        <div className="flex items-start justify-between gap-3">
                          <p className="text-sm font-bold text-slate-900">{lot.lotName}</p>
                          <span className="shrink-0 rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-700">{lot.quantity} pcs</span>
                        </div>
                        <p className="mt-2 text-sm text-slate-600">Lokasi: <strong className="text-slate-800">{lot.currentProcess}</strong></p>
                        <p className="text-sm text-slate-600">Operator: <strong className="text-slate-800">{lot.currentOperatorName}</strong></p>
                        <p className="text-sm text-slate-600">Status: <strong className="text-slate-800">{lot.status === 'waiting_process_selection' ? 'Menunggu pilih proses' : statusLabel(lot.status)}</strong></p>
                        <p className="text-sm text-slate-600">Jumlah tersedia di lot: <strong className="text-slate-800">{lot.availableQuantity} pcs</strong></p>
                      </article>
                    ))}
                  </div>
                </div>
              )}
              {!transferHistoryLoading && !transferHistoryError && transferHistory.remainingInputLots.length > 0 && (
                <div className="mt-5">
                  <h3 className="mb-2 text-sm font-bold text-amber-900">Sisa input yang belum dicatat</h3>
                  <div className="space-y-2">
                    {transferHistory.remainingInputLots.map((lot) => (
                      <article key={lot.id} className="flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 p-3">
                        <p className="break-all text-sm font-semibold text-slate-800">{lot.lotName}</p>
                        <span className="shrink-0 text-sm font-bold text-amber-800">{formatNumber(lot.availableQuantity)} unit tersisa</span>
                      </article>
                    ))}
                  </div>
                  <p className="mt-2 text-xs text-amber-800">Catat hasil untuk sisa input ini sebelum menyelesaikan proses.</p>
                </div>
              )}
            </section>
          </div>
        )}

        {claimModalOrderId && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
            onClick={(event) => {
              if (event.target === event.currentTarget && !busyKey) {
                setClaimModalOrderId(null);
                setClaimModalTransferId(null);
                setClaimModalLotId(null);
                setSelectedTransferProcessIds([]);
                setSelectedAvailableKeys([]);
              }
            }}
          >
            <div className="max-h-[82dvh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-4 shadow-2xl">
              <div className="mb-3 flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-lg font-extrabold text-slate-900">
                    Pilih proses
                  </h3>
                  <p className="mt-1 text-xs text-slate-500">
                    {claimModalTransferId
                      ? incomingTransfers.find(
                          (item) => item.transfer._id === claimModalTransferId,
                        )?.order.orderNumber
                      : available.find(
                          (work) => work.order._id === claimModalOrderId,
                        )?.order.orderNumber}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={Boolean(busyKey)}
                  onClick={() => {
                    setClaimModalOrderId(null);
                    setClaimModalTransferId(null);
                    setClaimModalLotId(null);
                    setSelectedTransferProcessIds([]);
                    setSelectedAvailableKeys([]);
                  }}
                  className="rounded-lg px-3 py-1 text-xl text-slate-500 hover:bg-slate-100"
                  aria-label="Tutup modal"
                >
                  ×
                </button>
              </div>
              {error && (
                <p
                  role="alert"
                  className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
                >
                  {error}
                </p>
              )}
              <div className="space-y-1">
                {claimModalTransferId
                  ? <>
                    <p className="px-2 pt-1 text-xs font-semibold text-blue-700">
                      Proses yang bisa memakai lot transfer ({formatNumber(selectedClaimTransfer?.transfer.availableQuantity ?? selectedClaimTransfer?.transfer.quantity ?? 0)} unit tersedia)
                    </p>
                    {(selectedClaimTransfer?.eligibleSteps ?? [])
                      .slice()
                      .sort(
                        (a, b) =>
                          Number(a.sequence ?? 0) - Number(b.sequence ?? 0),
                      )
                      .map((step) => {
                        const checked = selectedTransferProcessIds.includes(
                          step._id,
                        );
                        return (
                          <label
                            key={step._id}
                            className="flex cursor-pointer items-start gap-2 rounded-lg px-2 py-2 hover:bg-blue-50"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={Boolean(busyKey)}
                              onChange={(event) =>
                                setSelectedTransferProcessIds((current) =>
                                  event.target.checked
                                    ? [...current, step._id]
                                    : current.filter((id) => id !== step._id),
                                )
                              }
                              className="mt-1 size-4 shrink-0 accent-blue-700"
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block text-sm font-semibold text-slate-900">
                                #{step.sequence ?? '-'} ·{' '}
                                {step.processName ||
                                  step.processCode ||
                                  step.process ||
                                  'Proses'}
                              </span>
                              <span className="block text-xs text-slate-500">
                                Transfer tersedia:{' '}
                                {formatNumber(selectedClaimTransfer?.transfer.availableQuantity ?? selectedClaimTransfer?.transfer.quantity ?? 0)}{' '}
                                unit
                              </span>
                            </span>
                          </label>
                        );
                      })}
                    {transferClaimedSteps.length > 0 && (
                      <>
                        <p className="px-2 pt-2 text-xs font-semibold text-slate-600">
                          Proses yang sudah diklaim
                        </p>
                        {transferClaimedSteps
                          .slice()
                          .sort(
                            (a, b) =>
                              Number(a.step.sequence ?? 0) -
                              Number(b.step.sequence ?? 0),
                          )
                          .map(({ step, claimedBy }) => (
                            <div
                              key={step._id}
                              className="flex cursor-not-allowed items-start gap-2 rounded-lg bg-slate-100 px-2 py-2 text-slate-400"
                            >
                              <input
                                type="checkbox"
                                disabled
                                className="mt-1 size-4 shrink-0 accent-slate-400"
                              />
                              <span className="min-w-0 flex-1">
                                <span className="block text-sm font-semibold text-slate-500">
                                  #{step.sequence ?? '-'} · {processName(step)}
                                </span>
                                <span className="block text-xs text-slate-500">
                                  Sudah diklaim oleh {claimedBy}
                                </span>
                              </span>
                            </div>
                          ))}
                      </>
                    )}
                    {otherAvailableClaimWorks.length > 0 && (
                      <>
                    <p className="px-2 pt-2 text-xs font-semibold text-slate-600">
                      Proses lain dalam PO ini
                    </p>
                    {otherAvailableClaimWorks.map((work) => {
                      const key = `${work.order._id}:${work.step._id}`;
                      const selectable = work.canClaim !== false;
                      const checked = selectedAvailableKeys.includes(key);
                      return (
                        <label
                          key={key}
                          className={`flex items-start gap-2 rounded-lg px-2 py-2 ${
                            selectable
                              ? 'cursor-pointer hover:bg-blue-50'
                              : 'cursor-not-allowed bg-slate-50 opacity-60'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!selectable || Boolean(busyKey)}
                            onChange={(event) =>
                              setSelectedAvailableKeys((current) =>
                                event.target.checked
                                  ? [...current, key]
                                  : current.filter((item) => item !== key),
                              )
                            }
                            className="mt-1 size-4 shrink-0 accent-blue-700"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-semibold text-slate-900">
                              #{work.step.sequence ?? '-'} · {processName(work.step)}
                            </span>
                            <span className="block text-xs text-slate-500">
                              {selectable
                                ? work.canStart === false
                                  ? `Bisa diklaim · ${work.blockedReason || 'menunggu proses sebelumnya'}`
                                  : work.availableQuantity > 0
                                  ? `Input tersedia: ${formatNumber(work.availableQuantity)} unit`
                                  : 'Menunggu lot input tersedia'
                                : work.blockedReason || statusLabel(work.step.status)}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                      </>
                    )}
                  </>
                  : available
                      .filter((work) => work.order._id === claimModalOrderId)
                      .sort(
                        (a, b) =>
                          Number(a.step.sequence ?? 0) -
                          Number(b.step.sequence ?? 0),
                      )
                      .map((work) => {
                        const key = `${work.order._id}:${work.step._id}`;
                        const selectable = work.canClaim !== false;
                        const checked = selectedAvailableKeys.includes(key);
                        return (
                          <label
                            key={key}
                            className={`flex items-start gap-2 rounded-lg px-2 py-2 ${
                              selectable
                                ? 'cursor-pointer hover:bg-blue-50'
                                : 'cursor-not-allowed bg-slate-50 opacity-60'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!selectable || Boolean(busyKey)}
                              onChange={(event) =>
                                setSelectedAvailableKeys((current) =>
                                  event.target.checked
                                    ? [...current, key]
                                    : current.filter((item) => item !== key),
                                )
                              }
                              className="mt-1 size-4 shrink-0 accent-blue-700"
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block text-sm font-semibold text-slate-900">
                                #{work.step.sequence ?? '-'} ·{' '}
                                {processName(work.step)}
                              </span>
                              <span className="block text-xs text-slate-500">
                                {selectable
                                  ? work.canStart === false
                                    ? `Bisa diklaim · ${work.blockedReason || 'menunggu proses sebelumnya'}`
                                    : work.availableQuantity > 0
                                    ? `Input tersedia: ${formatNumber(work.availableQuantity)} unit`
                                    : 'Menunggu lot input tersedia'
                                  : work.step.ownerOperator
                                    ? 'Proses sudah diambil; transfer lot tersedia untuk kamu.'
                                    : statusLabel(work.step.status)}
                              </span>
                            </span>
                          </label>
                        );
                      })}
              </div>
              <div className="mt-4 flex gap-2">
                <button
                  type="button"
                  disabled={Boolean(busyKey)}
                  onClick={() => {
                    setClaimModalOrderId(null);
                    setClaimModalTransferId(null);
                    setClaimModalLotId(null);
                    setSelectedTransferProcessIds([]);
                    setSelectedAvailableKeys([]);
                  }}
                  className={`${secondaryButtonClass} flex-1`}
                >
                  Batal
                </button>
                <button
                  type="button"
                  disabled={
                    Boolean(busyKey) ||
                    (claimModalTransferId
                      ? selectedTransferProcessIds.length + selectedAvailableWorks.length === 0
                      : selectedAvailableWorks.length === 0)
                  }
                  onClick={() => void handleStartSelected()}
                  className={`${primaryButtonClass} flex-1`}
                >
                  {busyKey === 'claim-selected-processes'
                    ? 'Memulai...'
                    : `Kerjakan (${claimModalTransferId ? selectedTransferProcessIds.length + selectedAvailableWorks.length : selectedAvailableWorks.length})`}
                </button>
              </div>
            </div>
          </div>
        )}

        {selectedWork && formMode === 'result' && (
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/60 p-4"
            onClick={(event) => {
              if (event.target === event.currentTarget && !busyKey) {
                setSelectedWork(null);
                setFormMode(null);
              }
            }}
          >
            <form
              id={`result-form-${selectedWork.order._id}-${selectedWork.step._id}`}
              onSubmit={handleRecordResult}
              className="max-h-[88dvh] w-full max-w-md space-y-3 overflow-y-auto rounded-2xl bg-white p-4 shadow-2xl"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="text-lg font-extrabold text-slate-900">
                    Catat hasil
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {selectedWork.order.orderNumber} ·{' '}
                    {processName(selectedWork.step)}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={Boolean(busyKey)}
                  onClick={() => {
                    setSelectedWork(null);
                    setFormMode(null);
                  }}
                  aria-label="Tutup modal"
                  className="rounded-lg px-3 py-1 text-xl text-slate-500 hover:bg-slate-100 disabled:opacity-50"
                >
                  ×
                </button>
              </div>

              <label className={labelClass}>
                Lot input
                <select
                  required
                  value={resultForm.inputLotId || selectedInputLot?._id || ''}
                  onChange={(event) =>
                    setResultForm((current) => ({
                      ...current,
                      inputLotId: event.target.value,
                    }))
                  }
                  className={fieldClass}
                >
                  {selectedInputLots.map((lot, index) => (
                    <option key={lot._id} value={lot._id}>
                      {lotLabel(lot, index)}
                    </option>
                  ))}
                </select>
              </label>

              <div className="grid grid-cols-3 gap-2">
                <QuantityControl
                  label="Diproses"
                  min={1}
                  max={selectedInputLot?.availableQuantity ?? 0}
                  value={resultForm.processedQuantity}
                  onChange={(value) =>
                    setResultForm((current) => ({
                      ...current,
                      processedQuantity: value,
                    }))
                  }
                  className="bg-slate-50"
                />
                <QuantityControl
                  label="Baik"
                  value={resultForm.goodQuantity}
                  max={Number(resultForm.processedQuantity) || undefined}
                  onChange={(value) =>
                    setResultForm((current) => ({
                      ...current,
                      goodQuantity: value,
                    }))
                  }
                  className="bg-emerald-50"
                />
                <QuantityControl
                  label="Rusak"
                  value={resultForm.scrapQuantity}
                  max={Number(resultForm.processedQuantity) || undefined}
                  onChange={(value) =>
                    setResultForm((current) => ({
                      ...current,
                      scrapQuantity: value,
                    }))
                  }
                  className="bg-red-50"
                />
              </div>

              <p className="text-xs text-slate-500">
                Total produk baik + rusak harus sama dengan jumlah diproses.
              </p>

              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  name="action"
                  value="save-result"
                  disabled={Boolean(busyKey) || !selectedInputLot}
                  className={`${primaryButtonClass} flex-1 bg-blue-700 hover:bg-blue-800 focus-visible:ring-blue-500/20`}
                >
                  {busyKey ? 'Menyimpan...' : 'Simpan hasil'}
                </button>
              </div>
            </form>
          </div>
        )}

        {selectedWork && formMode === 'transfer' && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
            onClick={(event) => {
              if (event.target === event.currentTarget && !busyKey) {
                setSelectedWork(null);
                setFormMode(null);
              }
            }}
          >
            <form
              onSubmit={handleTransfer}
              className="max-h-[82dvh] w-full max-w-md space-y-2.5 overflow-y-auto rounded-t-2xl bg-white p-4 shadow-2xl sm:rounded-2xl"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-lg font-extrabold text-slate-900">
                    Kirim ke
                  </p>
                  <p className="text-xs text-slate-500">
                    {selectedWork.order.orderNumber} ·{' '}
                    {processName(selectedWork.step)}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={Boolean(busyKey)}
                  onClick={() => {
                    setSelectedWork(null);
                    setFormMode(null);
                  }}
                  aria-label="Tutup modal"
                  className="rounded-lg px-3 py-1 text-xl text-slate-500 hover:bg-slate-100 disabled:opacity-50"
                >
                  ×
                </button>
              </div>

              <div className="grid grid-cols-[minmax(0,2fr)_minmax(96px,1fr)] gap-2">
                <label className={labelClass}>
                  Lot sumber
                  <select
                    required
                    value={
                      transferForm.sourceLotId || selectedOutputLot?._id || ''
                    }
                    onChange={(event) => {
                      const lot = selectedOutputLots.find(
                        (item) => item._id === event.target.value,
                      );
                      setTransferForm((current) => ({
                        ...current,
                        sourceLotId: event.target.value,
                        quantity: lot ? String(lot.availableQuantity) : '',
                      }));
                    }}
                    className={`${fieldClass} min-h-9 py-1.5`}
                  >
                    {selectedOutputLots.map((lot, index) => (
                      <option key={lot._id} value={lot._id}>
                        {lotLabel(lot, index)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={labelClass}>
                  Jumlah dikirim
                  <p className="mt-1.5 flex min-h-9 items-center rounded-lg bg-slate-100 px-3 py-1.5 text-sm font-semibold text-slate-800">
                    {formatNumber(selectedOutputLot?.availableQuantity ?? 0)}{' '}
                    pcs
                  </p>
                  <span className="mt-0.5 block text-[11px] font-normal text-slate-500">
                    Seluruh stok lot akan dikirim.
                  </span>
                </label>
              </div>

              <div className="space-y-1">
                <p className={labelClass}>Operator penerima</p>
                <div className="grid max-h-24 grid-cols-2 gap-x-3 gap-y-1 overflow-y-auto">
                  {operators
                    .filter((operator) => operator._id !== user?.id)
                    .map((operator) => {
                      const checked = selectedOperatorIds.includes(
                        operator._id,
                      );
                      return (
                        <label
                          key={operator._id}
                          className="flex min-w-0 cursor-pointer items-center gap-1.5 py-0.5"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={Boolean(busyKey)}
                            onChange={(event) =>
                              setSelectedOperatorIds((current) =>
                                event.target.checked
                                  ? [...current, operator._id]
                                  : current.filter((id) => id !== operator._id),
                              )
                            }
                            className="size-3.5 shrink-0 accent-blue-600"
                          />
                          <span className="min-w-0 break-words text-sm font-medium text-slate-800">
                            {operator.username}
                          </span>
                        </label>
                      );
                    })}
                </div>
                <p className="text-xs font-medium text-blue-700">
                  {selectedOperatorIds.length} operator dipilih
                </p>
              </div>

              <label className={labelClass}>
                Catatan{' '}
                <span className="font-normal text-slate-400">(opsional)</span>
                <textarea
                  rows={1}
                  maxLength={2000}
                  value={transferForm.notes}
                  onChange={(event) =>
                    setTransferForm((current) => ({
                      ...current,
                      notes: event.target.value,
                    }))
                  }
                  placeholder="Catatan pengiriman..."
                  className={`${fieldClass} min-h-9 py-1.5 resize-y`}
                />
              </label>

              <div className="flex gap-2 pt-0.5">
                <button
                  type="button"
                  disabled={Boolean(busyKey)}
                  onClick={() => {
                    setSelectedWork(null);
                    setFormMode(null);
                  }}
                  className={`${secondaryButtonClass} flex-1`}
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={
                    Boolean(busyKey) ||
                    !selectedOutputLot ||
                    selectedOperatorIds.length === 0 ||
                    Number(transferForm.quantity) < selectedOperatorIds.length
                  }
                  className={`${primaryButtonClass} flex-1`}
                >
                  {busyKey ? 'Mengirim...' : 'Kirim'}
                </button>
              </div>
            </form>
          </div>
        )}
      </div>
    </main>
  );
}
