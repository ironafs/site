// SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com>
// SPDX-License-Identifier: GPL-3.0-or-later

import { probePhoneGraphics } from './webgl';

self.postMessage(probePhoneGraphics());
