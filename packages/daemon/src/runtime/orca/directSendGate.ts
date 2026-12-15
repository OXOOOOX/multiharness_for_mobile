import type { OrcaDirectSendGate } from '@multiharness/protocol';

export interface OrcaDirectSendProbe {
  agentId: string;
  orcaVersion?: string;
  stdinOnlyProven: boolean;
  toolApprovalBlockProven: boolean;
  receiptCorrelationProven: boolean;
  argvUsed?: boolean;
  nonBlockingHooks?: boolean;
  acceptedOnlyReceipt?: boolean;
  forceEnableFlag?: boolean;
}

export type OrcaDispatchOutcome =
  | 'accepted'
  | 'done'
  | 'late'
  | 'shared'
  | 'refused'
  | 'unproven'
  | 'fenced';

export type OrcaProductDispatchState =
  | 'awaiting_completion'
  | 'completed_verified'
  | 'needs_reconcile'
  | 'denied'
  | 'failed';

/**
 * Evaluates whether direct message dispatch to an Orca agent meets every safety gate:
 * stdin-only prompt delivery, blocking high-risk tool approvals, and correlated receipts.
 * Disabled by default unless admitted AND explicitly enabled via forceEnableFlag.
 */
export function evaluateOrcaDirectSend(probe: OrcaDirectSendProbe): OrcaDirectSendGate {
  const reasons: string[] = [];

  if (!probe.stdinOnlyProven) {
    reasons.push('未证明提示词仅通过标准输入（stdin）或基于 stdio 的 ACP 通道传递。');
  }
  if (probe.argvUsed) {
    reasons.push('检测到经命令行参数传递提示词，禁止启用 Orca 直接发送。');
  }
  if (!probe.toolApprovalBlockProven) {
    reasons.push('未证明高风险工具调用被拒绝时能真实阻断执行。');
  }
  if (probe.nonBlockingHooks) {
    reasons.push('检测到工具审批钩子为非阻塞模式，无法拦截未授权操作。');
  }
  if (!probe.receiptCorrelationProven) {
    reasons.push('未证明执行回执与请求 ID、目标主机及最终结果可唯一关联。');
  }
  if (probe.acceptedOnlyReceipt) {
    reasons.push('回执仅停留在 accepted 阶段，不能替代最终执行结果验证。');
  }

  const admitted =
    probe.stdinOnlyProven &&
    probe.toolApprovalBlockProven &&
    probe.receiptCorrelationProven &&
    !probe.argvUsed &&
    !probe.nonBlockingHooks &&
    !probe.acceptedOnlyReceipt;

  const enabled = admitted && probe.forceEnableFlag === true;
  if (admitted && !enabled) {
    reasons.push('已满足准入条件，但直接发送开关默认关闭，需显式开启后方可使用。');
  }

  return {
    agentId: probe.agentId,
    ...(probe.orcaVersion ? { orcaVersion: probe.orcaVersion } : {}),
    stdinOnlyProven: probe.stdinOnlyProven,
    toolApprovalBlockProven: probe.toolApprovalBlockProven,
    receiptCorrelationProven: probe.receiptCorrelationProven,
    admitted,
    enabled,
    reasons,
  };
}

/**
 * Maps Orca dispatch outcomes to exact product states.
 * Never treats 'accepted' or process exit code 0 as completed.
 */
export function classifyOrcaDispatchOutcome(outcome: OrcaDispatchOutcome): OrcaProductDispatchState {
  switch (outcome) {
    case 'accepted':
      return 'awaiting_completion';
    case 'done':
      return 'completed_verified';
    case 'late':
    case 'shared':
    case 'unproven':
    case 'fenced':
      return 'needs_reconcile';
    case 'refused':
      return 'denied';
    default:
      return 'failed';
  }
}
