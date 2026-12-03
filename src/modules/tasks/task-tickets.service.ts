// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Jerremi Aron Chancan Labajos <chancanjeremiaron@gmail.com>

import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { DataSource, EntityManager, In } from 'typeorm';

import { memberDisplayName } from '../company-members/member-name';
import { Case } from '../cases/entities/case.entity';
import { ConversationAssignment } from '../conversations/entities/conversation-assignment.entity';
import { Conversation } from '../conversations/entities/conversation.entity';
import { Customer } from '../customers/entities/customer.entity';
import { Task } from './entities/task.entity';
import type { TaskTicketJob } from './task-ticket.constants';
import { TasksService } from './tasks.service';

const ACTIVE_STATUSES = ['open', 'in_progress'] as const;
const MAX_TITLE = 160;

type Announcement = {
  id: string;
  action: 'created' | 'updated' | 'completed';
  previousAssigneeId?: string;
};

/**
 * Keeps the automatic chat ticket in sync with the conversation. One ticket
 * per attention: assigned -> open, transferred -> closed as `transferred` and
 * a new one for the receiver, resolved -> `done`, released -> `cancelled`.
 *
 * The job is idempotent and reads the current conversation state, so a late
 * job never resurrects an old ticket. The periodic scan repairs any event the
 * queue missed (API restart, failed job).
 */
@Injectable()
export class TaskTicketsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly tasks: TasksService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(TaskTicketsService.name);
  }

  /** One conversation: reconcile its active ticket with its current state. */
  async sync(job: TaskTicketJob): Promise<void> {
    if (!job.conversationId) return;

    const announcements: Announcement[] = [];
    let companyId: string | null = null;

    await this.dataSource.transaction(async (manager) => {
      const conversationQuery = manager
        .getRepository(Conversation)
        .createQueryBuilder('conversation')
        .where('conversation.id = :id', { id: job.conversationId });
      // SQLite (unit tests) has no row locks; MySQL serializes the event pair.
      if (!String(manager.connection.options.type).includes('sqlite')) {
        conversationQuery.setLock('pessimistic_write');
      }
      const conversation = await conversationQuery.getOne();
      if (!conversation) return;
      companyId = conversation.companyId;

      const ticket = await this.activeTicket(manager, conversation.id);

      if (conversation.status === 'closed' || conversation.status === 'archived') {
        if (ticket) await this.closeResolved(manager, ticket, job, announcements);
        return;
      }

      const assignment = await this.activeAssignment(manager, conversation.id);
      if (!assignment) {
        if (ticket) await this.closeReleased(manager, ticket, job, announcements);
        return;
      }

      if (ticket?.assigneeMemberId === assignment.memberId) return;

      if (ticket) {
        await this.closeTransferred(manager, ticket, assignment, job, announcements);
      }
      await this.createTicket(manager, conversation, assignment, job, announcements);
    });

    if (!companyId) return;
    for (const change of announcements) {
      try {
        await this.tasks.announceById(
          companyId,
          change.id,
          change.action,
          change.previousAssigneeId,
          job.actorMemberId ?? undefined,
        );
      } catch (error) {
        this.logger.warn(
          { taskId: change.id, error: String(error) },
          'ticket announcement failed',
        );
      }
    }
  }

  /**
   * Repairs tickets the queue never created/closed: active tickets whose chat
   * was resolved, released or transferred, and assigned chats without a
   * ticket. Runs every few minutes; capped so it never floods Redis.
   */
  async scan(): Promise<number> {
    const stale = await this.dataSource.query<{ conversationId: string }[]>(
      `SELECT DISTINCT t.conversation_id AS conversationId
         FROM tasks t
         JOIN conversations c ON c.id = t.conversation_id
         LEFT JOIN conversation_assignments ca
           ON ca.conversation_id = t.conversation_id AND ca.unassigned_at IS NULL
        WHERE t.origin = 'ticket'
          AND t.status IN ('open', 'in_progress')
          AND t.deleted_at IS NULL
          AND (c.status IN ('closed', 'archived')
               OR ca.id IS NULL
               OR ca.member_id <> t.assignee_member_id)
        LIMIT 100`,
    );
    const missing = await this.dataSource.query<{ conversationId: string }[]>(
      `SELECT DISTINCT ca.conversation_id AS conversationId
         FROM conversation_assignments ca
         JOIN conversations c ON c.id = ca.conversation_id
        WHERE ca.unassigned_at IS NULL
          AND c.status IN ('open', 'pending')
          AND NOT EXISTS (
            SELECT 1
              FROM tasks t
             WHERE t.conversation_id = ca.conversation_id
               AND t.origin = 'ticket'
               AND t.status IN ('open', 'in_progress')
               AND t.deleted_at IS NULL
          )
        LIMIT 100`,
    );

    const ids = [
      ...new Set([...stale, ...missing].map((row) => row.conversationId)),
    ].filter(Boolean);
    for (const conversationId of ids) {
      try {
        await this.sync({ reason: 'scan', conversationId });
      } catch (error) {
        this.logger.warn(
          { conversationId, error: String(error) },
          'ticket reconciliation failed',
        );
      }
    }
    return ids.length;
  }

  private activeTicket(manager: EntityManager, conversationId: string): Promise<Task | null> {
    return manager.getRepository(Task).findOne({
      where: {
        conversationId,
        origin: 'ticket',
        status: In([...ACTIVE_STATUSES]),
      },
      order: { createdAt: 'DESC' },
    });
  }

  private activeAssignment(
    manager: EntityManager,
    conversationId: string,
  ): Promise<ConversationAssignment | null> {
    return manager
      .getRepository(ConversationAssignment)
      .createQueryBuilder('assignment')
      .withDeleted()
      .leftJoinAndSelect('assignment.member', 'member')
      .leftJoinAndSelect('member.user', 'user')
      .where('assignment.conversation_id = :conversationId', { conversationId })
      .andWhere('assignment.unassigned_at IS NULL')
      .orderBy('assignment.assigned_at', 'DESC')
      .getOne();
  }

  private async closeResolved(
    manager: EntityManager,
    ticket: Task,
    job: TaskTicketJob,
    announcements: Announcement[],
  ): Promise<void> {
    ticket.status = 'done';
    ticket.completedAt = new Date();
    ticket.completedByMemberId = job.actorMemberId ?? ticket.assigneeMemberId;
    const note = job.note?.trim() || (await this.latestCloseNote(manager, ticket.conversationId));
    if (note) ticket.resolution = note;
    await manager.getRepository(Task).save(ticket);
    announcements.push({ id: ticket.id, action: 'completed' });
  }

  /** The chat may be closed by a job that ran before the note arrived. */
  private async latestCloseNote(
    manager: EntityManager,
    conversationId: string | null | undefined,
  ): Promise<string | null> {
    if (!conversationId) return null;
    const kase = await manager.getRepository(Case).findOne({
      where: { conversationId },
      order: { closedAt: 'DESC' },
      select: { id: true, closeNote: true },
    });
    return kase?.closeNote?.trim() || null;
  }

  private async closeReleased(
    manager: EntityManager,
    ticket: Task,
    job: TaskTicketJob,
    announcements: Announcement[],
  ): Promise<void> {
    ticket.status = 'cancelled';
    ticket.completedAt = new Date();
    ticket.completedByMemberId = job.actorMemberId ?? ticket.assigneeMemberId;
    ticket.resolution = 'Liberado sin resolver';
    await manager.getRepository(Task).save(ticket);
    announcements.push({ id: ticket.id, action: 'updated' });
  }

  private async closeTransferred(
    manager: EntityManager,
    ticket: Task,
    assignment: ConversationAssignment,
    job: TaskTicketJob,
    announcements: Announcement[],
  ): Promise<void> {
    const to = memberDisplayName(assignment.member?.user);
    const note = job.note?.trim();
    ticket.status = 'transferred';
    ticket.completedAt = new Date();
    ticket.completedByMemberId = job.actorMemberId ?? ticket.assigneeMemberId;
    ticket.resolution = note ? `Transferida a ${to} · ${note}` : `Transferida a ${to}`;
    await manager.getRepository(Task).save(ticket);
    announcements.push({
      id: ticket.id,
      action: 'updated',
      previousAssigneeId: ticket.assigneeMemberId,
    });
  }

  private async createTicket(
    manager: EntityManager,
    conversation: Conversation,
    assignment: ConversationAssignment,
    job: TaskTicketJob,
    announcements: Announcement[],
  ): Promise<void> {
    const customer = conversation.customerId
      ? await manager.getRepository(Customer).findOne({
          where: { id: conversation.customerId },
          withDeleted: true,
          select: { id: true, displayName: true, phoneNumber: true },
        })
      : null;
    const who = customer?.displayName ?? customer?.phoneNumber ?? 'cliente';

    const repo = manager.getRepository(Task);
    const saved = await repo.save(
      repo.create({
        companyId: conversation.companyId,
        title: `Atención a ${who}`.slice(0, MAX_TITLE),
        description: null,
        status: 'open',
        origin: 'ticket',
        priority: 'medium',
        dueAt: null,
        assigneeMemberId: assignment.memberId,
        completedByMemberId: null,
        createdByMemberId: job.actorMemberId ?? null,
        conversationId: conversation.id,
        customerId: conversation.customerId ?? null,
      }),
    );
    announcements.push({ id: saved.id, action: 'created' });
  }
}
