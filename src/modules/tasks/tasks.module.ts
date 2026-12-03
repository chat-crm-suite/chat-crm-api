// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Jerremi Aron Chancan Labajos <chancanjeremiaron@gmail.com>

import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';
import { TypeOrmModule } from '@nestjs/typeorm';

import { ConversationsModule } from '../conversations/conversations.module';
import { Case } from '../cases/entities/case.entity';
import { ConversationAssignment } from '../conversations/entities/conversation-assignment.entity';
import { Conversation } from '../conversations/entities/conversation.entity';
import { Customer } from '../customers/entities/customer.entity';
import { NotificationsModule } from '../notifications/notifications.module';
import { Task } from './entities/task.entity';
import { TASK_DUE_QUEUE, TaskDueProcessor, TaskDueScanner } from './task-due.scanner';
import { TASK_TICKET_QUEUE } from './task-ticket.constants';
import {
  TaskTicketProcessor,
  TaskTicketScheduler,
} from './task-ticket.processor';
import { TaskTicketsService } from './task-tickets.service';
import { TasksController, WorkQueueController } from './tasks.controller';
import { TasksService } from './tasks.service';
import { WorkQueueCache } from './work-queue.cache';
import { WorkQueueInvalidationHandler } from './work-queue.events-handler';
import { WorkQueueService } from './work-queue.service';

/** Tasks + the derived work queue ("Mi trabajo") and the chat tickets. */
@Module({
  imports: [
    CqrsModule,
    TypeOrmModule.forFeature([Task, Conversation, ConversationAssignment, Customer, Case]),
    ConversationsModule,
    NotificationsModule,
    BullModule.registerQueue({ name: TASK_DUE_QUEUE }),
    BullModule.registerQueue({ name: TASK_TICKET_QUEUE }),
  ],
  controllers: [TasksController, WorkQueueController],
  providers: [
    TasksService,
    TaskTicketsService,
    TaskTicketProcessor,
    TaskTicketScheduler,
    WorkQueueService,
    WorkQueueCache,
    WorkQueueInvalidationHandler,
    TaskDueScanner,
    TaskDueProcessor,
  ],
  exports: [TasksService, WorkQueueCache],
})
export class TasksModule {}
