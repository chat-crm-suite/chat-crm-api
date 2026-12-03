// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Jerremi Aron Chancan Labajos <chancanjeremiaron@gmail.com>

import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { CqrsModule } from '@nestjs/cqrs';

import { TASK_TICKET_QUEUE } from '../../tasks/task-ticket.constants';
import { TasksModule } from '../../tasks/tasks.module';
import { TemplatesModule } from '../../templates/templates.module';
import { ConversationsModule } from '../conversations.module';
import { ConversationStartController } from './conversation-start.controller';
import { ConversationStartService } from './conversation-start.service';

/** `POST /conversations/start`: conversations + tasks + templates in one flow. */
@Module({
  imports: [
    CqrsModule,
    ConversationsModule,
    TasksModule,
    TemplatesModule,
    BullModule.registerQueue({ name: TASK_TICKET_QUEUE }),
  ],
  controllers: [ConversationStartController],
  providers: [ConversationStartService],
})
export class ConversationStartModule {}
