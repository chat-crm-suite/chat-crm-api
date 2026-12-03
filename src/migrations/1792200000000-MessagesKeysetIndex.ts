// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Jerremi Aron Chancan Labajos <chancanjeremiaron@gmail.com>

import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Index for the keyset paging of a thread.
 *
 * The history endpoint reads `WHERE conversation_id = ? AND (created_at, id)
 * < cursor ORDER BY created_at DESC, id DESC`. The old index ordered by
 * `(conversation_id, created_at)` but not by `id`, so a page boundary inside a
 * shared timestamp needed a filesort. The new index keeps that prefix, so it
 * replaces the old one instead of adding a third: same storage cost, no
 * filesort, and the `id` tie-breaker comes straight from the index.
 */
export class MessagesKeysetIndex1792200000000 implements MigrationInterface {
  name = 'MessagesKeysetIndex1792200000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX \`IDX_8584a1974e1ca95f4861d975ff\` ON \`messages\``,
    );
    await queryRunner.query(
      `CREATE INDEX \`IDX_messages_conversation_created_id\` ON \`messages\` (\`conversation_id\`, \`created_at\`, \`id\`)`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX \`IDX_messages_conversation_created_id\` ON \`messages\``,
    );
    await queryRunner.query(
      `CREATE INDEX \`IDX_8584a1974e1ca95f4861d975ff\` ON \`messages\` (\`conversation_id\`, \`created_at\`)`,
    );
  }
}
