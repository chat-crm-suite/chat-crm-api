// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Jerremi Aron Chancan Labajos <chancanjeremiaron@gmail.com>

import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { PinoLogger } from 'nestjs-pino';

import {
  TASK_TICKET_QUEUE,
  TASK_TICKET_SCAN_EVERY_MS,
  type TaskTicketJob,
} from './task-ticket.constants';
import { TaskTicketsService } from './task-tickets.service';

@Processor(TASK_TICKET_QUEUE)
export class TaskTicketProcessor extends WorkerHost {
  constructor(private readonly tickets: TaskTicketsService) {
    super();
  }

  async process(job: Job<TaskTicketJob>): Promise<number | void> {
    if (job.data.reason === 'scan') return this.tickets.scan();
    await this.tickets.sync(job.data);
  }
}

/** Periodic repair: tickets missed while the queue was down or a job failed. */
@Injectable()
export class TaskTicketScheduler implements OnApplicationBootstrap {
  constructor(
    @InjectQueue(TASK_TICKET_QUEUE) private readonly queue: Queue,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(TaskTicketScheduler.name);
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        'task-ticket-scan',
        { every: TASK_TICKET_SCAN_EVERY_MS },
        {
          name: 'scan',
          data: { reason: 'scan' } satisfies TaskTicketJob,
          opts: { removeOnComplete: true, removeOnFail: 100 },
        },
      );
    } catch (error) {
      this.logger.warn({ error: String(error) }, 'Task ticket scheduler unavailable');
    }
  }
}
