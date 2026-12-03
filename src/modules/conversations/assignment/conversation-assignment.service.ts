// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Jerremi Aron Chancan Labajos <chancanjeremiaron@gmail.com>

import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { Queue } from 'bullmq';
import { PinoLogger } from 'nestjs-pino';
import { DataSource, EntityManager, In, IsNull } from 'typeorm';

import type { AssignmentReason, ChannelType, MessageType } from '@contracts';
import { CompanySettings } from '../../company/entities/company-settings.entity';
import { CompanyMember } from '../../company-members/entities/company-member.entity';
import { PresenceInterval } from '../../presence/entities/presence-interval.entity';
import {
  TASK_TICKET_QUEUE,
  enqueueTicketSync,
  type TaskTicketReason,
} from '../../tasks/task-ticket.constants';
import { ConversationAssignment } from '../entities/conversation-assignment.entity';
import { Conversation } from '../entities/conversation.entity';
import { selectAssignmentCandidate } from './assignment.selection';
import {
  AssignmentCandidate,
  AssignmentOutcome,
  AssignmentSettings,
} from './assignment.types';

export interface AssignToAgentOptions {
  companyId?: string;
  /** User asking for it: reassigning an owned conversation needs admin/supervisor. */
  requesterId?: string;
  /** Recorded as `assigned_by_member_id` when no requester check applies. */
  assignedByMemberId?: string | null;
  /** Internal note kept on the new assignment row (transfers). */
  note?: string | null;
}

/**
 * Motor de asignación de conversaciones (v2).
 *
 * Invariantes:
 * - Una sola asignación activa por conversación (`unassigned_at IS NULL`),
 *   garantizada dentro de transacción con lock de la fila en MySQL.
 * - Cada asignación es una fila histórica nueva (ya no hay UNIQUE por par):
 *   reasignar cierra la activa e inserta una fila con su `reason`.
 * - La asignación manual/claim congela el dueño: la automática nunca reasigna.
 * - El tenant sale de `conversations.company_id` (NOT NULL): ya no existe el
 *   camino "company not resolved".
 */
@Injectable()
export class ConversationAssignmentService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly logger: PinoLogger,
    @Optional()
    @InjectQueue(TASK_TICKET_QUEUE)
    private readonly ticketQueue?: Queue,
  ) {
    this.logger.setContext(ConversationAssignmentService.name);
  }

  /** Asignación automática al entrar un mensaje de una conversación sin dueño. */
  async ensureAssigned(
    conversationId: string,
    companyId?: string,
  ): Promise<AssignmentOutcome> {
    const outcome = await this.dataSource.transaction(async (manager) => {
      const conversation = await this.lockConversation(manager, conversationId);
      if (!conversation) {
        this.logger.warn({ conversationId }, 'Auto-assign skipped: conversation not found');
        return AssignmentOutcome.SKIPPED;
      }

      const company = companyId ?? conversation.companyId;
      const settings = await this.getSettings(manager, company);
      if (!settings) {
        this.logger.warn(
          { conversationId, company },
          'Auto-assign skipped: company settings not found',
        );
        return AssignmentOutcome.SKIPPED;
      }
      if (!settings.autoAssignEnabled) {
        return AssignmentOutcome.DISABLED;
      }

      const active = await this.findActiveAssignment(manager, conversationId);
      if (active) {
        return AssignmentOutcome.ALREADY_ASSIGNED;
      }

      const candidates = await this.loadCandidates(manager, company);
      const stickyMemberId = settings.sticky
        ? await this.findPreviousMemberId(manager, conversationId)
        : null;
      const pick = selectAssignmentCandidate(
        candidates,
        settings.maxOpen,
        stickyMemberId,
      );
      if (!pick) {
        this.logger.debug(
          { conversationId, company },
          'Auto-assign: no eligible member, conversation stays unassigned',
        );
        return AssignmentOutcome.NO_CANDIDATES;
      }

      await this.assign(manager, conversationId, pick.memberId, 'auto');
      this.logger.debug(
        { conversationId, memberId: pick.memberId },
        'Conversation auto-assigned by least load',
      );
      return AssignmentOutcome.ASSIGNED;
    });
    if (outcome === AssignmentOutcome.ASSIGNED) {
      this.enqueueTicket(conversationId, 'assigned');
    }
    return outcome;
  }

  /** Reclamo del agente autenticado (resuelve member por userId + company). */
  async claimForUser(
    conversationId: string,
    userId: string,
    companyId?: string,
  ): Promise<AssignmentOutcome> {
    let claimedBy: string | null = null;
    const outcome = await this.dataSource.transaction(async (manager) => {
      const conversation = await this.lockConversation(manager, conversationId);
      if (!conversation) return AssignmentOutcome.SKIPPED;

      const company = companyId ?? conversation.companyId;
      const member = await this.findActiveMemberByUser(manager, company, userId);
      if (!member) {
        this.logger.warn(
          { conversationId, userId, company },
          'Claim skipped: user is not an active member of the company',
        );
        return AssignmentOutcome.SKIPPED;
      }

      claimedBy = member.id;
      return this.claimWithinTransaction(manager, conversationId, member.id);
    });
    if (outcome === AssignmentOutcome.ASSIGNED) {
      this.enqueueTicket(conversationId, 'assigned', claimedBy);
    }
    return outcome;
  }

  /** Reclamo desde el pipeline de mensajes (ya tenemos el member id). */
  async claimForMember(
    conversationId: string,
    memberId: string,
    companyId?: string,
  ): Promise<AssignmentOutcome> {
    const outcome = await this.dataSource.transaction(async (manager) => {
      const conversation = await this.lockConversation(manager, conversationId);
      if (!conversation) return AssignmentOutcome.SKIPPED;

      const company = companyId ?? conversation.companyId;
      const member = await this.findActiveMemberById(manager, company, memberId);
      if (!member) return AssignmentOutcome.SKIPPED;

      return this.claimWithinTransaction(manager, conversationId, member.id);
    });
    if (outcome === AssignmentOutcome.ASSIGNED) {
      this.enqueueTicket(conversationId, 'assigned', memberId);
    }
    return outcome;
  }

  /**
   * Asignación manual de supervisor: desasigna al dueño anterior y asigna al
   * indicado. Si la conversación está libre, cualquier member activo puede
   * asignarla; si ya tiene dueño distinto, solo admin/supervisor.
   */
  async assignToAgent(
    conversationId: string,
    memberId: string,
    options?: AssignToAgentOptions,
  ): Promise<AssignmentOutcome> {
    const { companyId, requesterId, note } = options ?? {};

    const outcome = await this.dataSource.transaction(async (manager) => {
      const conversation = await this.lockConversation(manager, conversationId);
      if (!conversation) {
        throw new NotFoundException('Conversation not found');
      }

      const company = companyId ?? conversation.companyId;
      if (!company) {
        throw new BadRequestException('Company context required');
      }

      const target = await this.findActiveMemberById(manager, company, memberId);
      if (!target) {
        throw new NotFoundException(
          'Member is not an active member of the company',
        );
      }

      const active = await this.findActiveAssignment(manager, conversationId);
      let assignedByMemberId: string | null = options?.assignedByMemberId ?? null;
      // Moving an owned conversation to someone else is a transfer: analytics
      // reads "from" as the previous assignment row.
      const isTransfer = !!active && active.memberId !== memberId;

      if (active && active.memberId !== memberId) {
        if (requesterId) {
          const requester = await this.findActiveMemberByUser(
            manager,
            company,
            requesterId,
          );
          const isSupervisor =
            requester?.role === 'admin' || requester?.role === 'supervisor';
          if (!isSupervisor) {
            throw new ForbiddenException(
              'Only supervisors can reassign a conversation with an owner',
            );
          }
          assignedByMemberId = requester?.id ?? null;
        }

        await this.closeActiveAssignment(manager, conversationId);
      }

      await this.assign(
        manager,
        conversationId,
        memberId,
        isTransfer ? 'transfer' : 'manual',
        assignedByMemberId,
        note,
      );
      return AssignmentOutcome.ASSIGNED;
    });

    if (outcome === AssignmentOutcome.ASSIGNED) {
      this.enqueueTicket(
        conversationId,
        'transferred',
        options?.assignedByMemberId ?? null,
        note ?? null,
      );
    }
    return outcome;
  }

  /** Off the message pipeline: the ticket job reads the state when it runs. */
  private enqueueTicket(
    conversationId: string,
    reason: TaskTicketReason,
    actorMemberId?: string | null,
    note?: string | null,
  ): void {
    const job = enqueueTicketSync(this.ticketQueue, {
      reason,
      conversationId,
      actorMemberId: actorMemberId ?? null,
      note: note ?? null,
    });
    void job?.catch((error) =>
      this.logger.warn(
        { conversationId, error: String(error) },
        'ticket sync enqueue failed',
      ),
    );
  }

  /**
   * One conversation back to the queue (explicit release or resolve): closes
   * the active assignment, clears the denormalized owner and leaves a
   * zero-length `release` row carrying the note, like `releaseAllForMember`.
   * Returns the released member id, or null when nobody owned it.
   */
  async releaseConversation(
    manager: EntityManager,
    conversationId: string,
    options: { byMemberId?: string | null; note?: string | null } = {},
  ): Promise<string | null> {
    const active = await this.findActiveAssignment(manager, conversationId);
    if (!active) {
      await manager
        .getRepository(Conversation)
        .update({ id: conversationId }, { assignedMemberId: null });
      return null;
    }

    const now = new Date();
    const history = manager.getRepository(ConversationAssignment);
    await history.update({ id: active.id }, { unassignedAt: now });
    await manager
      .getRepository(Conversation)
      .update({ id: conversationId }, { assignedMemberId: null });
    await history.save(
      history.create({
        conversationId,
        memberId: active.memberId,
        reason: 'release',
        assignedAt: now,
        unassignedAt: now,
        assignedByMemberId: options.byMemberId ?? null,
        note: options.note ?? null,
      }),
    );

    return active.memberId;
  }

  /**
   * Inside a caller's transaction: makes `memberId` the owner unless it
   * already is (reason `manual`, or `transfer` when someone else owned it).
   * Returns false when nothing changed.
   */
  async assignWithin(
    manager: EntityManager,
    conversationId: string,
    memberId: string,
    assignedByMemberId: string | null,
  ): Promise<boolean> {
    const active = await this.findActiveAssignment(manager, conversationId);
    if (active?.memberId === memberId) return false;

    await this.assign(
      manager,
      conversationId,
      memberId,
      active ? 'transfer' : 'manual',
      assignedByMemberId,
    );
    return true;
  }

  /** Full assignment history of a conversation, newest first, with member names. */
  history(conversationId: string) {
    return this.dataSource
      .getRepository(ConversationAssignment)
      .createQueryBuilder('ca')
      // Members who left the company keep their name in the history.
      .withDeleted()
      .leftJoinAndSelect('ca.member', 'member')
      .leftJoinAndSelect('member.user', 'user')
      .where('ca.conversation_id = :conversationId', { conversationId })
      .orderBy('ca.assigned_at', 'DESC')
      .addOrderBy('ca.id', 'DESC')
      .getMany();
  }

  /**
   * A member left the company: every conversation still open that they own
   * goes back to the queue. Closes the active assignment rows, clears
   * `conversations.assigned_member_id` and leaves a zero-length history row
   * with reason `release` (the reason of an assignment says how it began, so
   * the original row keeps its own: analytics reads `transfer` from it).
   *
   * Pass the caller's `EntityManager` to join its transaction, or a company
   * id to run in a transaction of its own. Returns the number released; the
   * caller re-runs auto-assign / notifies after its commit
   * (`releaseConversations` gives the ids for that).
   */
  async releaseAllForMember(
    managerOrCompanyId: EntityManager | string,
    memberId: string,
  ): Promise<number> {
    return (await this.releaseConversations(managerOrCompanyId, memberId)).length;
  }

  /** Same as `releaseAllForMember`, returning the ids of the released conversations. */
  async releaseConversations(
    managerOrCompanyId: EntityManager | string,
    memberId: string,
  ): Promise<string[]> {
    if (typeof managerOrCompanyId === 'string') {
      const companyId = managerOrCompanyId;
      return this.dataSource.transaction((manager) =>
        this.releaseWithin(manager, memberId, companyId),
      );
    }

    return this.releaseWithin(managerOrCompanyId, memberId);
  }

  private async releaseWithin(
    manager: EntityManager,
    memberId: string,
    companyId?: string,
  ): Promise<string[]> {
    const query = manager
      .getRepository(ConversationAssignment)
      .createQueryBuilder('ca')
      .innerJoin('ca.conversation', 'conversation')
      .select('ca.id', 'assignmentId')
      .addSelect('ca.conversation_id', 'conversationId')
      .where('ca.member_id = :memberId', { memberId })
      .andWhere('ca.unassigned_at IS NULL')
      .andWhere('conversation.status NOT IN (:...inactive)', {
        inactive: ['closed', 'archived'],
      });
    if (companyId) {
      query.andWhere('conversation.company_id = :companyId', { companyId });
    }

    const rows = await query.getRawMany<{
      assignmentId: string;
      conversationId: string;
    }>();
    const conversationIds = new Set(rows.map((row) => row.conversationId));

    // The denormalized owner can outlive its assignment row: release those too.
    const denormalized = manager
      .getRepository(Conversation)
      .createQueryBuilder('conversation')
      .select('conversation.id', 'id')
      .where('conversation.assigned_member_id = :memberId', { memberId })
      .andWhere('conversation.status NOT IN (:...inactive)', {
        inactive: ['closed', 'archived'],
      });
    if (companyId) {
      denormalized.andWhere('conversation.company_id = :companyId', { companyId });
    }
    for (const { id } of await denormalized.getRawMany<{ id: string }>()) {
      conversationIds.add(id);
    }
    if (!conversationIds.size) return [];

    const now = new Date();
    const history = manager.getRepository(ConversationAssignment);
    if (rows.length) {
      await history.update(
        { id: In(rows.map((row) => row.assignmentId)) },
        { unassignedAt: now },
      );
    }
    await manager
      .getRepository(Conversation)
      .update({ id: In([...conversationIds]) }, { assignedMemberId: null });
    await history.save(
      [...conversationIds].map((conversationId) =>
        history.create({
          conversationId,
          memberId,
          reason: 'release',
          assignedAt: now,
          unassignedAt: now,
          assignedByMemberId: null,
        }),
      ),
    );

    return [...conversationIds];
  }

  /** Asignación activa de la conversación con su member (y usuario), o null. */
  getActiveAssignment(conversationId: string) {
    return this.dataSource.getRepository(ConversationAssignment).findOne({
      where: { conversationId, unassignedAt: IsNull() },
      relations: { member: { user: true } },
    });
  }

  /**
   * Cola de sin asignar de la empresa: conversaciones abiertas/pendientes sin
   * asignación activa, ordenadas por antigüedad (la que más espera primero).
   */
  async listUnassigned(companyId: string, limit = 50) {
    const conversations = await this.dataSource
      .getRepository(Conversation)
      .createQueryBuilder('conversation')
      .innerJoinAndSelect('conversation.channel', 'channel')
      // Joins below keep soft-deleted rows: a deleted customer must not make
      // its conversation vanish (the query still filters `conversation.deleted_at`).
      .withDeleted()
      .innerJoinAndSelect('conversation.customer', 'customer')
      .leftJoinAndSelect('conversation.lastMessage', 'lastMessage')
      .where('conversation.company_id = :companyId', { companyId })
      .andWhere('conversation.status IN (:...statuses)', {
        statuses: ['open', 'pending'],
      })
      .andWhere('conversation.deleted_at IS NULL')
      .andWhere(
        (qb) =>
          `NOT EXISTS ${qb
            .subQuery()
            .select('1')
            .from(ConversationAssignment, 'ca')
            .where('ca.conversation_id = conversation.id')
            .andWhere('ca.unassigned_at IS NULL')
            .getQuery()}`,
      )
      .orderBy('conversation.lastMessageAt', 'ASC')
      .take(limit)
      .getMany();

    return conversations.map((conversation) => ({
      id: conversation.id,
      preview: {
        content: conversation.lastMessage?.body ?? null,
        datetime: conversation.lastMessageAt ?? null,
        type: conversation.lastMessage?.type ?? null,
      },
      customer: {
        id: conversation.customer?.id,
        displayName: conversation.customer?.displayName,
        phone: conversation.customer?.phoneNumber,
      },
      channelType: conversation.channel.type,
      status: conversation.status,
      createdAt: conversation.createdAt,
      waitingSince: conversation.lastMessageAt ?? conversation.createdAt,
    }));
  }

  /**
   * Vista "sin respuesta": conversaciones abiertas/pendientes cuyo último
   * mensaje es del cliente y lleva más de `minutes` esperando. Solo lectura.
   */
  async listNeedsResponse(companyId: string, minutes = 15, limit = 50) {
    const cutoff = new Date(Date.now() - minutes * 60_000);

    const rows = await this.dataSource
      .getRepository(Conversation)
      .createQueryBuilder('conversation')
      .innerJoin('conversation.channel', 'channel')
      // Joins below keep soft-deleted rows (a deleted customer keeps its
      // conversation visible); `conversation.deleted_at` is filtered explicitly.
      .withDeleted()
      .innerJoin('conversation.customer', 'customer')
      .innerJoin('conversation.lastMessage', 'lastMessage')
      .leftJoin(
        ConversationAssignment,
        'ca',
        'ca.conversation_id = conversation.id AND ca.unassigned_at IS NULL',
      )
      .leftJoin('ca.member', 'member')
      .leftJoin('member.user', 'memberUser')
      .select('conversation.id', 'conversationId')
      .addSelect('conversation.status', 'conversationStatus')
      .addSelect('conversation.lastMessageAt', 'lastMessageAt')
      .addSelect('channel.type', 'channelType')
      .addSelect('lastMessage.body', 'lastMessageBody')
      .addSelect('lastMessage.type', 'lastMessageType')
      .addSelect('customer.id', 'customerId')
      .addSelect('customer.displayName', 'customerDisplayName')
      .addSelect('customer.phoneNumber', 'customerPhone')
      .addSelect('member.id', 'memberId')
      .addSelect('memberUser.username', 'memberUsername')
      .where('conversation.company_id = :companyId', { companyId })
      .andWhere('conversation.status IN (:...statuses)', {
        statuses: ['open', 'pending'],
      })
      .andWhere('conversation.deleted_at IS NULL')
      .andWhere('lastMessage.direction = :direction', { direction: 'inbound' })
      .andWhere('conversation.last_message_at < :cutoff', { cutoff })
      .orderBy('conversation.lastMessageAt', 'ASC')
      .limit(limit)
      .getRawMany<{
        conversationId: string;
        conversationStatus: string;
        lastMessageAt: Date | string | null;
        channelType: ChannelType;
        lastMessageBody: string | null;
        lastMessageType: string | null;
        customerId: string;
        customerDisplayName: string | null;
        customerPhone: string | null;
        memberId: string | null;
        memberUsername: string | null;
      }>();

    return rows.map((row) => ({
      id: row.conversationId,
      preview: {
        content: row.lastMessageBody ?? null,
        datetime: row.lastMessageAt ?? null,
        type: (row.lastMessageType as MessageType | null) ?? null,
      },
      customer: {
        id: row.customerId,
        displayName: row.customerDisplayName,
        phone: row.customerPhone,
      },
      channelType: row.channelType,
      status: row.conversationStatus,
      waitingSince: row.lastMessageAt,
      member: row.memberId
        ? { id: row.memberId, username: row.memberUsername }
        : null,
    }));
  }

  private async claimWithinTransaction(
    manager: EntityManager,
    conversationId: string,
    memberId: string,
  ): Promise<AssignmentOutcome> {
    const active = await this.findActiveAssignment(manager, conversationId);
    if (active) {
      return active.memberId === memberId
        ? AssignmentOutcome.ALREADY_ASSIGNED
        : AssignmentOutcome.CONFLICT;
    }

    await this.assign(manager, conversationId, memberId, 'claim');
    return AssignmentOutcome.ASSIGNED;
  }

  private supportsRowLock() {
    return this.dataSource.options.type === 'mysql';
  }

  /**
   * Bloquea la fila de la conversación para serializar assign/claim
   * concurrentes. En SQLite (tests) no existe FOR UPDATE: la transacción sigue
   * siendo válida.
   */
  private async lockConversation(
    manager: EntityManager,
    conversationId: string,
  ): Promise<Conversation | null> {
    const rowQuery = manager
      .getRepository(Conversation)
      .createQueryBuilder('conversation')
      .select('conversation.id', 'id')
      .where('conversation.id = :conversationId', { conversationId });
    if (this.supportsRowLock()) {
      rowQuery.setLock('pessimistic_write');
    }

    const row = await rowQuery.getRawOne<{ id: string }>();
    if (!row) return null;

    return manager.getRepository(Conversation).findOne({
      where: { id: conversationId },
    });
  }

  private async getSettings(
    manager: EntityManager,
    companyId: string,
  ): Promise<AssignmentSettings | null> {
    const settings = await manager
      .getRepository(CompanySettings)
      .findOne({ where: { companyId } });
    if (!settings) return null;

    return {
      autoAssignEnabled: settings.autoAssignEnabled,
      maxOpen: settings.autoAssignMaxOpen,
      sticky: settings.autoAssignSticky,
    };
  }

  private findActiveAssignment(manager: EntityManager, conversationId: string) {
    return manager.getRepository(ConversationAssignment).findOne({
      where: { conversationId, unassignedAt: IsNull() },
    });
  }

  private findActiveMemberByUser(
    manager: EntityManager,
    companyId: string,
    userId: string,
  ) {
    return manager.getRepository(CompanyMember).findOne({
      where: { companyId, userId, status: 'active' },
    });
  }

  private findActiveMemberById(
    manager: EntityManager,
    companyId: string,
    memberId: string,
  ) {
    return manager.getRepository(CompanyMember).findOne({
      where: { id: memberId, companyId, status: 'active' },
    });
  }

  /**
   * Candidatos de la empresa: members activos con usuario vigente. No se filtra
   * por rol a propósito: cualquier member activo puede recibir asignaciones.
   */
  private async loadCandidates(
    manager: EntityManager,
    companyId: string,
  ): Promise<AssignmentCandidate[]> {
    const rows = await manager
      .getRepository(CompanyMember)
      .createQueryBuilder('member')
      .innerJoin('member.user', 'user')
      .leftJoin(
        ConversationAssignment,
        'ca',
        'ca.member_id = member.id AND ca.unassigned_at IS NULL',
      )
      .leftJoin(
        'ca.conversation',
        'conversation',
        'conversation.status NOT IN (:...inactiveStatuses) AND conversation.deleted_at IS NULL',
        { inactiveStatuses: ['closed', 'archived'] },
      )
      .leftJoin(
        PresenceInterval,
        'presence',
        'presence.member_id = member.id AND presence.ended_at IS NULL',
      )
      .select('member.id', 'memberId')
      .addSelect('COUNT(DISTINCT conversation.id)', 'load')
      .addSelect('MAX(ca.assigned_at)', 'lastAssignedAt')
      .addSelect('MAX(presence.state)', 'presenceState')
      .where('member.company_id = :companyId', { companyId })
      .andWhere('member.status = :memberStatus', { memberStatus: 'active' })
      .andWhere('user.deleted_at IS NULL')
      .groupBy('member.id')
      .getRawMany<{
        memberId: string;
        load: string | number;
        lastAssignedAt: Date | string | null;
        presenceState: string | null;
      }>();

    return rows.map((row) => ({
      memberId: row.memberId,
      load: Number(row.load),
      lastAssignedAt: row.lastAssignedAt ? new Date(row.lastAssignedAt) : null,
      presence:
        row.presenceState === 'available' || row.presenceState === 'away'
          ? row.presenceState
          : 'offline',
    }));
  }

  /** Último member que tuvo la conversación, para la preferencia sticky. */
  private async findPreviousMemberId(
    manager: EntityManager,
    conversationId: string,
  ): Promise<string | null> {
    const row = await manager
      .getRepository(ConversationAssignment)
      .createQueryBuilder('ca')
      .select('ca.member_id', 'memberId')
      .where('ca.conversation_id = :conversationId', { conversationId })
      .orderBy('ca.assigned_at', 'DESC')
      .limit(1)
      .getRawOne<{ memberId: string | null }>();

    return row?.memberId ?? null;
  }

  private closeActiveAssignment(
    manager: EntityManager,
    conversationId: string,
  ) {
    return manager.getRepository(ConversationAssignment).update(
      { conversationId, unassignedAt: IsNull() },
      { unassignedAt: new Date() },
    );
  }

  /**
   * Cierra la asignación activa (si la hay), inserta la fila histórica nueva y
   * denormaliza el dueño actual en `conversations.assigned_member_id`.
   */
  private async assign(
    manager: EntityManager,
    conversationId: string,
    memberId: string,
    reason: AssignmentReason,
    assignedByMemberId?: string | null,
    note?: string | null,
  ): Promise<void> {
    await this.closeActiveAssignment(manager, conversationId);

    await manager.getRepository(ConversationAssignment).save(
      manager.getRepository(ConversationAssignment).create({
        conversationId,
        memberId,
        reason,
        assignedAt: new Date(),
        assignedByMemberId: assignedByMemberId ?? null,
        note: note ?? null,
      }),
    );

    await manager
      .getRepository(Conversation)
      .update({ id: conversationId }, { assignedMemberId: memberId });
  }
}
