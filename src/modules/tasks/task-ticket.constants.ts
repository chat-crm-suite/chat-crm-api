// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Jerremi Aron Chancan Labajos <chancanjeremiaron@gmail.com>

import type { Queue } from 'bullmq';

/** Queue that turns chat assignments into tickets, off the message pipeline. */
export const TASK_TICKET_QUEUE = 'task-ticket';
export const TASK_TICKET_SCAN_EVERY_MS = 5 * 60_000;

export type TaskTicketReason =
  | 'assigned'
  | 'transferred'
  | 'resolved'
  | 'released'
  | 'reopened';

export interface TaskTicketJob {
  reason: TaskTicketReason | 'scan';
  conversationId?: string;
  /** Note written when resolving the chat: becomes the ticket resolution. */
  note?: string | null;
  actorMemberId?: string | null;
}

/**
 * Adds a reconciliation job without blocking the caller. The job is
 * idempotent (it reads the state when it runs), so duplicate events are
 * harmless; the job id only collapses the exact same event.
 */
export function enqueueTicketSync(
  queue: Queue | undefined,
  data: TaskTicketJob,
): Promise<void> | undefined {
  if (!queue || !data.conversationId) return undefined;
  return queue
    .add('sync', data, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: 100,
      jobId: `ticket:${data.conversationId}:${data.reason}:${Date.now()}`,
    })
    .then(() => undefined);
}
