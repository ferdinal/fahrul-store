import { apiFetch } from '@/lib/api';

export type OperatorUser = {
  _id: string;
  username: string;
  email?: string;
  role?: 'operator';
};

export type ProductionLot = {
  _id: string;
  lotCode: string;
  quantity: number;
  availableQuantity: number;
  sourceStepId?: string | null;
  assignedOperator?: string | null;
  status?: string;
};

export type OperatorStep = {
  _id: string;
  process?: string;
  processName?: string;
  processCode?: string;
  sequence?: number;
  dependsOn?: string[];
  status: string;
  ownerOperator?: string | null;
  claimedAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  quantityProcessed?: number;
  quantityGood?: number;
  quantityScrap?: number;
  assignments?: Array<{
    assignedOperator?: string;
    lotId?: string | null;
    completedAt?: string | null;
    claimedAt?: string | null;
    quantity?: number;
    sourceTransfer?: string;
    assignedAt?: string;
    notes?: string;
  }>;
};

export type OperatorOrder = {
  _id: string;
  orderNumber: string;
  quantity: number;
  status: string;
  product?: { _id?: string; name?: string } | string | null;
  batch?: { _id?: string; batchNumber?: string } | string | null;
  steps?: OperatorStep[];
};

export type OperatorWorkItem = {
  order: OperatorOrder;
  step: OperatorStep;
  inputLots: ProductionLot[];
  remainingOperatorLots?: Array<{
    lotCode?: string;
    quantity: number;
    operatorName: string;
  }>;
  assignedQuantity?: number;
  outputLots?: ProductionLot[];
  outputLotsTransferred?: boolean;
  availableQuantity: number;
  outputAvailableQuantity?: number;
  canStart?: boolean;
  blockedReason?: string;
  canClaim?: boolean;
  showInNew?: boolean;
};

export type IncomingTransfer = {
  transfer: {
    _id: string;
    quantity: number;
    availableQuantity?: number;
    sourceStepId: string;
    assignedOperator?: string;
    transferredAt?: string;
    notes?: string;
    senderName?: string;
    lotName?: string;
  };
  order: OperatorOrder;
  sourceStep: OperatorStep | null;
  eligibleSteps: OperatorStep[];
  claimedSteps?: Array<{
    step: OperatorStep;
    claimedBy: string;
  }>;
};

export type OperatorTransferHistory = {
  orderNumber: string;
  stepName?: string;
  history: Array<{
    id: string;
    direction: 'incoming' | 'outgoing';
    lotName: string;
    quantity: number;
    transferredAt?: string;
    senderName: string;
    recipientName: string;
    sourceProcess: string;
    targetProcess: string | null;
    currentOperatorName: string;
    lastStatus: string;
  }>;
  processLots: Array<{
    id: string;
    lotName: string;
    quantity: number;
    availableQuantity: number;
    currentOperatorName: string;
    currentProcess: string;
    status: string;
  }>;
  remainingInputLots: Array<{
    id: string;
    lotName: string;
    availableQuantity: number;
  }>;
  productionResults: Array<{
    id: string;
    operatorName: string;
    inspectedQuantity: number;
    goodQuantity: number;
    scrapQuantity: number;
    recordedAt?: string;
  }>;
};

type ApiResponse<T> = { success: boolean; message?: string; data: T };

export type RecordProductionInput = {
  idempotencyKey: string;
  notes?: string;
  completeStep: boolean;
  allocations: Array<{
    inputLot: string;
    quantityProcessed: number;
    goodQuantity: number;
    scrapQuantity: number;
  }>;
};

export type CreateAssignmentInput = {
  targetOperatorIds: string[];
  sourceLotId: string;
  quantity: number;
  idempotencyKey: string;
  notes?: string;
};

export async function getAvailableWork(): Promise<OperatorWorkItem[]> {
  const response = await apiFetch<ApiResponse<OperatorWorkItem[]>>(
    '/api/operator-work/available',
  );
  return response.data;
}

export async function getMyWork(): Promise<OperatorWorkItem[]> {
  const response = await apiFetch<ApiResponse<OperatorWorkItem[]>>(
    '/api/operator-work/mine',
  );
  return response.data;
}

export async function getOperators(): Promise<OperatorUser[]> {
  const response = await apiFetch<ApiResponse<OperatorUser[]>>(
    '/api/operator-work/operators',
  );
  return response.data;
}

export async function getIncomingTransfers(): Promise<IncomingTransfer[]> {
  const response = await apiFetch<ApiResponse<IncomingTransfer[]>>(
    '/api/operator-work/incoming-transfers',
  );
  return response.data;
}

export async function getOperatorTransferHistory(
  orderId: string,
  stepId: string,
): Promise<OperatorTransferHistory> {
  const response = await apiFetch<ApiResponse<OperatorTransferHistory>>(
    `/api/operator-work/orders/${orderId}/steps/${stepId}/transfer-history`,
  );
  return response.data;
}

export async function startOperatorWork(
  orderId: string,
  stepId: string,
  lotId?: string,
): Promise<void> {
  await apiFetch<ApiResponse<unknown>>(
    `/api/operator-work/orders/${orderId}/steps/${stepId}/start`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(lotId ? { lotId } : {}) }),
    },
  );
}

export async function recordProductionResult(
  orderId: string,
  stepId: string,
  input: RecordProductionInput,
): Promise<
  ApiResponse<{
    productionOrder?: { status?: string; finalGoodQuantity?: number };
  }>
> {
  return apiFetch<
    ApiResponse<{
      productionOrder?: { status?: string; finalGoodQuantity?: number };
    }>
  >(
    `/api/production-orders/${orderId}/steps/${stepId}/results`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export async function createNextAssignment(
  orderId: string,
  sourceStepId: string,
  input: CreateAssignmentInput,
): Promise<void> {
  await apiFetch<ApiResponse<unknown>>(
    `/api/operator-work/orders/${orderId}/steps/${sourceStepId}/assignments`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export async function selectTransferProcesses(
  transferId: string,
  stepIds: string[],
): Promise<void> {
  await apiFetch<ApiResponse<unknown>>(
    `/api/operator-work/transfers/${transferId}/select-processes`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stepIds }),
    },
  );
}

export async function completeProductionOrder(
  orderId: string,
  stepId: string,
): Promise<void> {
  await apiFetch<ApiResponse<unknown>>(
    `/api/production-orders/${orderId}/steps/${stepId}/complete-production`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    },
  );
}

export async function completeProductionStep(
  orderId: string,
  stepId: string,
  lotId?: string,
): Promise<
  ApiResponse<{ orderStatus?: string; finalGoodQuantity?: number }>
> {
  return apiFetch<
    ApiResponse<{ orderStatus?: string; finalGoodQuantity?: number }>
  >(
    `/api/production-orders/${orderId}/steps/${stepId}/complete-step`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(lotId ? { lotId } : {}),
    },
  );
}
