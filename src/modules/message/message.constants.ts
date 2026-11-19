// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Jerremi Aron Chancan Labajos <chancanjeremiaron@gmail.com>

/**
 * Messages per thread page. Fixed on the server on purpose: the client asks
 * for "the previous page", never for a size, so the history endpoint has a
 * single knob to tune and no way to be asked for the whole conversation.
 */
export const MESSAGE_PAGE_SIZE = 20;
