// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Jerremi Aron Chancan Labajos <chancanjeremiaron@gmail.com>

import { selectAssignmentCandidate } from './assignment.selection';
import type { AssignmentCandidate } from './assignment.types';

const candidate = (
  memberId: string,
  load: number,
  presence: AssignmentCandidate['presence'] = 'available',
  lastAssignedAt: Date | null = null,
): AssignmentCandidate => ({ memberId, load, presence, lastAssignedAt });

describe('selectAssignmentCandidate', () => {
  it('prefers an online agent over an offline one with less load', () => {
    const pick = selectAssignmentCandidate(
      [candidate('offline', 0, 'offline'), candidate('online', 4, 'away')],
      10,
    );
    expect(pick?.memberId).toBe('online');
  });

  it('falls back to anyone eligible when nobody is online', () => {
    const pick = selectAssignmentCandidate(
      [candidate('a', 3, 'offline'), candidate('b', 1, 'offline')],
      10,
    );
    expect(pick?.memberId).toBe('b');
  });

  it('keeps sticky inside the online group', () => {
    const pick = selectAssignmentCandidate(
      [
        candidate('sticky', 5, 'available'),
        candidate('other', 1, 'available'),
      ],
      10,
      'sticky',
    );
    expect(pick?.memberId).toBe('sticky');
  });

  it('drops candidates at the cap and returns null when all are full', () => {
    expect(selectAssignmentCandidate([candidate('full', 2)], 2)).toBeNull();
  });
});
