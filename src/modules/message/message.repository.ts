// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Jerremi Aron Chancan Labajos <chancanjeremiaron@gmail.com>

import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Not, Repository } from 'typeorm';

import type {
  AttachmentStatus,
  AttachmentType,
  MessageDirection,
  MessageSenderType,
  MessageStatus,
  MessageType,
} from '../../contracts/index';
import { Conversation } from '../conversations/entities/conversation.entity';
import { MessageAttachment } from './entities/message-attachment.entity';
import { MessageStatusEvent } from './entities/message-status-event.entity';
import { Message, type TemplateSnapshot } from './entities/message.entity';

export interface SaveMessageAttachment {
  /** Preset id, when a caller must reference the row before it exists. */
  id?: string;
  type: AttachmentType;
  mimeType?: string;
  fileName?: string;
  storageUrl?: string;
  externalMediaId?: string;
  status?: AttachmentStatus;
  sizeBytes?: number | null;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
}

export interface SaveMessageData {
  companyId: string;
  conversationId: string;
  type: MessageType;
  direction: MessageDirection;
  senderType: MessageSenderType;
  senderMemberId?: string | null;
  senderCustomerId?: string | null;
  body?: string | null;
  externalId?: string | null;
  clientMessageId?: string | null;
  templateId?: string | null;
  templateSnapshot?: TemplateSnapshot | null;
  status: MessageStatus;
  attachments?: SaveMessageAttachment[];
}

/** T25: attachment plus the message that owns it (company + conversation). */
export interface MessageAttachmentContext {
  attachment: MessageAttachment;
  message: Message;
}

@Injectable()
export class MessageRepository {
  constructor(
    @InjectRepository(Message)
    private readonly messages: Repository<Message>,
    @InjectRepository(MessageAttachment)
    private readonly attachments: Repository<MessageAttachment>,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Inserts the message + its attachments and refreshes
   * `conversations.last_message_id` / `last_message_at` in one transaction.
   */
  async create(data: SaveMessageData): Promise<Message> {
    return this.dataSource.transaction(async (manager) => {
      const message = manager.create(Message, {
        companyId: data.companyId,
        conversationId: data.conversationId,
        direction: data.direction,
        senderType: data.senderType,
        senderMemberId: data.senderMemberId ?? null,
        senderCustomerId: data.senderCustomerId ?? null,
        body: data.body ?? null,
        externalId: data.externalId ?? null,
        clientMessageId: data.clientMessageId ?? null,
        templateId: data.templateId ?? null,
        templateSnapshot: data.templateSnapshot ?? null,
        type: data.type,
        status: data.status,
      });

      await manager.save(message);

      if (data.attachments?.length) {
        await manager.save(
          data.attachments.map((attachment) =>
            manager.create(MessageAttachment, {
              ...(attachment.id ? { id: attachment.id } : {}),
              messageId: message.id,
              type: attachment.type,
              // Column is NOT NULL; callers may omit the mime type.
              mimeType: attachment.mimeType ?? 'application/octet-stream',
              fileName: attachment.fileName,
              storageUrl: attachment.storageUrl,
              externalMediaId: attachment.externalMediaId,
              status: attachment.status ?? 'ready',
              sizeBytes: attachment.sizeBytes ?? null,
              width: attachment.width ?? null,
              height: attachment.height ?? null,
              durationMs: attachment.durationMs ?? null,
            }),
          ),
        );
      }

      // `createdAt` is a DB default, not hydrated after insert.
      const at = message.createdAt ?? new Date();
      await manager.update(
        Conversation,
        { id: data.conversationId },
        {
          lastMessageId: message.id,
          lastMessageAt: at,
          ...(data.direction === 'inbound'
            ? { lastInboundAt: at }
            : { lastOutboundAt: at }),
        },
      );

      return message;
    });
  }

  findById(messageId: string): Promise<Message | null> {
    return this.messages.findOne({ where: { id: messageId } });
  }

  /** T5 idempotency: the outbound row already saved for this client send. */
  findByClientMessageId(
    conversationId: string,
    clientMessageId: string,
  ): Promise<Message | null> {
    return this.messages.findOne({
      where: { conversationId, clientMessageId },
    });
  }

  /**
   * T5: a Graph send answer moves the pending row to `sent` and stores the
   * wamid. Only a `pending` row can transition, so a retried answer can never
   * resurrect a row that already moved (failed stays failed).
   */
  async markSent(
    messageId: string,
    wamid: string,
    at: Date,
  ): Promise<Message | null> {
    return this.dataSource.transaction(async (manager) => {
      const result = await manager.update(
        Message,
        { id: messageId, status: 'pending' },
        {
          status: 'sent',
          externalId: wamid,
          statusUpdatedAt: at,
          sentAt: at,
        },
      );

      if (!result.affected) return null;

      await manager.save(
        manager.create(MessageStatusEvent, {
          messageId,
          status: 'sent',
          occurredAt: at,
        }),
      );

      return manager.findOneByOrFail(Message, { id: messageId });
    });
  }

  /** T5: a failed send stays in the thread with its error, never silent. */
  async markSendFailed(
    messageId: string,
    error: { code?: string | null; message?: string | null },
    at: Date,
  ): Promise<Message | null> {
    return this.dataSource.transaction(async (manager) => {
      const result = await manager.update(
        Message,
        { id: messageId, status: 'pending' },
        {
          status: 'failed',
          statusUpdatedAt: at,
          errorCode: error.code?.slice(0, 50) ?? null,
          errorMessage: error.message?.slice(0, 500) ?? null,
        },
      );

      if (!result.affected) return null;

      await manager.save(
        manager.create(MessageStatusEvent, {
          messageId,
          status: 'failed',
          occurredAt: at,
          errorCode: error.code?.slice(0, 50) ?? null,
        }),
      );

      return manager.findOneByOrFail(Message, { id: messageId });
    });
  }

  /**
   * #8: a user-initiated retry flips a failed outbound row back to `pending`
   * so the send pipeline calls Graph again. Only a `failed` row can transition
   * (compare-and-set), so two concurrent retries cannot both win: the loser
   * gets `null` and never sends. The provider error is cleared and the retry
   * is appended to the history.
   */
  async resetFailedForRetry(
    messageId: string,
    at: Date,
  ): Promise<Message | null> {
    return this.dataSource.transaction(async (manager) => {
      const result = await manager.update(
        Message,
        { id: messageId, status: 'failed' },
        {
          status: 'pending',
          statusUpdatedAt: at,
          errorCode: null,
          errorMessage: null,
        },
      );

      if (!result.affected) return null;

      await manager.save(
        manager.create(MessageStatusEvent, {
          messageId,
          status: 'pending',
          occurredAt: at,
        }),
      );

      return manager.findOneByOrFail(Message, { id: messageId });
    });
  }

  /** The message a Meta status refers to: `external_id` is the Graph `wamid`. */
  findByExternalId(externalId: string): Promise<Message | null> {
    return this.messages.findOne({
      where: { externalId },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Applies one Meta delivery state to the message row and appends the
   * transition to the append-only history, in a single transaction. The
   * caller owns the transition policy (`MessageService`) and passes the
   * statuses the update may start from; the UPDATE is guarded by them
   * (compare-and-set), so a concurrent out-of-order status can never regress
   * the row and a lost race appends no history row.
   */
  async applyStatus(
    messageId: string,
    update: {
      status: MessageStatus;
      occurredAt: Date;
      errorCode?: string | null;
      errorMessage?: string | null;
    },
    allowedFrom: MessageStatus[],
  ): Promise<Message | null> {
    if (!allowedFrom.length) return null;

    return this.dataSource.transaction(async (manager) => {
      const result = await manager.update(
        Message,
        { id: messageId, status: In(allowedFrom) },
        {
          status: update.status,
          statusUpdatedAt: update.occurredAt,
          // Column limits guard against oversized Meta errors.
          errorCode: update.errorCode?.slice(0, 50) ?? null,
          errorMessage: update.errorMessage?.slice(0, 500) ?? null,
        },
      );

      if (!result.affected) return null;

      await manager.save(
        manager.create(MessageStatusEvent, {
          messageId,
          status: update.status,
          occurredAt: update.occurredAt,
          errorCode: update.errorCode?.slice(0, 50) ?? null,
        }),
      );

      return manager.findOneByOrFail(Message, { id: messageId });
    });
  }

  /**
   * One page of a conversation thread, newest first.
   *
   * Keyset on `(created_at, id)`: the cursor is the oldest message the client
   * already has, so paging never pays for `OFFSET` and never skips or repeats
   * a row. The cursor's `created_at` is read as a string because a JS `Date`
   * bound would truncate `datetime(6)` to milliseconds, and a page boundary
   * that lands inside one millisecond would drop the rest of that burst.
   */
  async findConversationMessagesPage(
    conversationId: string,
    beforeId: string | undefined,
    limit: number,
  ): Promise<Message[]> {
    const qb = this.messages
      .createQueryBuilder('m')
      .where('m.conversation_id = :conversationId', { conversationId })
      .orderBy('m.created_at', 'DESC')
      .addOrderBy('m.id', 'DESC')
      .take(limit);

    if (beforeId) {
      const cursor = await this.messages
        .createQueryBuilder('c')
        .select('CAST(c.created_at AS CHAR)', 'at')
        .where('c.id = :beforeId', { beforeId })
        .andWhere('c.conversation_id = :conversationId', { conversationId })
        .getRawOne<{ at: string }>();

      // Unknown cursor (stale id, other conversation): fall back to page one
      // instead of answering an empty thread the client cannot recover from.
      if (cursor) {
        qb.andWhere(
          '(m.created_at < :at OR (m.created_at = :at AND m.id < :beforeId))',
          { at: cursor.at, beforeId },
        );
      }
    }

    return qb.getMany();
  }

  findAttachmentsByMessageIds(
    messageIds: string[],
  ): Promise<MessageAttachment[]> {
    if (!messageIds.length) return Promise.resolve([]);

    return this.attachments.find({
      where: { messageId: In(messageIds) },
      order: { createdAt: 'ASC' },
    });
  }

  /** Remembers the provider's id for an uploaded outbound file (retries reuse it). */
  async setAttachmentExternalMediaId(
    attachmentId: string,
    externalMediaId: string,
  ): Promise<void> {
    await this.attachments.update({ id: attachmentId }, { externalMediaId });
  }

  /** T3 enrichment input: attachments still waiting for their file. */
  findPendingMediaAttachments(messageId: string): Promise<MessageAttachment[]> {
    return this.attachments.find({
      where: {
        messageId,
        status: 'pending',
        externalMediaId: Not(IsNull()),
      },
      order: { createdAt: 'ASC' },
    });
  }

  /**
   * T25: resolve one attachment with the message that owns it, so the
   * attachments endpoint can scope access to the message's conversation and
   * company without trusting client input.
   */
  async findAttachmentContext(
    attachmentId: string,
  ): Promise<MessageAttachmentContext | null> {
    const attachment = await this.attachments.findOne({
      where: { id: attachmentId },
    });
    if (!attachment) return null;

    const message = await this.messages.findOne({
      where: { id: attachment.messageId },
      select: { id: true, conversationId: true, companyId: true },
    });
    if (!message) return null;

    return { attachment, message };
  }

  /**
   * T3 enrichment result. Only a `pending` attachment can transition, so a
   * duplicate enrichment pass can never resurrect a failed one.
   */
  async markAttachmentReady(
    attachmentId: string,
    data: { storageUrl: string; mimeType?: string; sizeBytes?: number | null },
  ): Promise<MessageAttachment | null> {
    const result = await this.attachments.update(
      { id: attachmentId, status: 'pending' },
      {
        status: 'ready',
        storageUrl: data.storageUrl,
        ...(data.mimeType !== undefined ? { mimeType: data.mimeType } : {}),
        sizeBytes: data.sizeBytes ?? null,
      },
    );

    // A concurrent pass already settled it: no second transition, no patch.
    if (!result.affected) return null;

    return this.attachments.findOne({ where: { id: attachmentId } });
  }

  /** Media failure is terminal for the attachment; the message row stays. */
  async markAttachmentFailed(
    attachmentId: string,
  ): Promise<MessageAttachment | null> {
    const result = await this.attachments.update(
      { id: attachmentId, status: 'pending' },
      { status: 'failed' },
    );

    if (!result.affected) return null;

    return this.attachments.findOne({ where: { id: attachmentId } });
  }
}
