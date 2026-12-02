/**
 * Send hours: automated texts and emails go out only between 9 AM and 8 PM
 * in the recipient's own time (Geoff, 2026-12-02). That sits inside Florida's
 * telephone solicitation hours (8 AM to 8 PM, FS 501.059) and the federal
 * ones (8 AM to 9 PM) with an hour of margin in the morning.
 *
 * Nobody's time zone is stored, so it is worked out from what is on file:
 * the state (and for Florida the ZIP) of their address, and the area code of
 * the number we text. The time must be allowed in EVERY zone those point to,
 * so a second signal can only narrow the hours, never widen them. With
 * nothing to go on, every mainland zone counts.
 */

export const ET = 'America/New_York';
export const CT = 'America/Chicago';
export const MT = 'America/Denver';
export const AZ = 'America/Phoenix';
export const PT = 'America/Los_Angeles';
export const AKT = 'America/Anchorage';
export const HT = 'Pacific/Honolulu';
export const AST = 'America/Puerto_Rico';

/** Used when nothing on file says where the person is. */
export const MAINLAND_ZONES = [ET, CT, MT, PT];

/** Minutes after local midnight. End is exclusive: nothing at 8:00 PM. */
export interface SendWindow {
  start: number;
  end: number;
}

export const SEND_HOURS: SendWindow = { start: 9 * 60, end: 20 * 60 };

/** States wholly in one zone map to it; states split across two get both. */
const STATE_ZONES: Record<string, string[]> = {
  AL: [CT], AK: [AKT], AZ: [AZ], AR: [CT], CA: [PT], CO: [MT], CT: [ET], DE: [ET], DC: [ET],
  FL: [ET, CT], GA: [ET], HI: [HT], ID: [MT, PT], IL: [CT], IN: [ET, CT], IA: [CT], KS: [CT, MT],
  KY: [ET, CT], LA: [CT], ME: [ET], MD: [ET], MA: [ET], MI: [ET, CT], MN: [CT], MS: [CT], MO: [CT],
  MT: [MT], NE: [CT, MT], NV: [PT], NH: [ET], NJ: [ET], NM: [MT], NY: [ET], NC: [ET], ND: [CT, MT],
  OH: [ET], OK: [CT], OR: [PT, MT], PA: [ET], RI: [ET], SC: [ET], SD: [CT, MT], TN: [ET, CT],
  TX: [CT, MT], UT: [MT], VT: [ET], VA: [ET], WA: [PT], WV: [ET], WI: [CT], WY: [MT], PR: [AST],
};

// Florida is the home market, so it gets a finer answer than "both zones":
// the western panhandle (ZIPs 324xx and 325xx: Panama City, Pensacola) is
// Central, the rest Eastern.
const FL_CENTRAL_ZIP3 = new Set(['324', '325']);

/** Area codes by state. Overlays stay in their parent's state. */
const NPA_BY_STATE: Record<string, number[]> = {
  AL: [205, 251, 256, 334, 659, 938],
  AK: [907],
  AZ: [480, 520, 602, 623, 928],
  AR: [479, 501, 870],
  CA: [209, 213, 279, 310, 323, 341, 350, 408, 415, 424, 442, 510, 530, 559, 562, 619, 626, 628, 650, 657, 661, 669, 707, 714, 747, 760, 805, 818, 820, 831, 840, 858, 909, 916, 925, 949, 951],
  CO: [303, 719, 720, 970, 983],
  CT: [203, 475, 860, 959],
  DE: [302],
  DC: [202, 771],
  FL: [239, 305, 321, 324, 352, 386, 407, 448, 561, 645, 656, 689, 727, 754, 772, 786, 813, 850, 863, 904, 941, 954],
  GA: [229, 404, 470, 478, 678, 706, 762, 770, 912],
  HI: [808],
  ID: [208, 986],
  IL: [217, 224, 309, 312, 331, 447, 464, 618, 630, 708, 730, 773, 779, 815, 847, 872],
  IN: [219, 260, 317, 463, 574, 765, 812, 930],
  IA: [319, 515, 563, 641, 712],
  KS: [316, 620, 785, 913],
  KY: [270, 364, 502, 606, 859],
  LA: [225, 318, 337, 504, 985],
  ME: [207],
  MD: [227, 240, 301, 410, 443, 667],
  MA: [339, 351, 413, 508, 617, 774, 781, 857, 978],
  MI: [231, 248, 269, 313, 517, 586, 616, 679, 734, 810, 906, 947, 989],
  MN: [218, 320, 507, 612, 651, 763, 952],
  MS: [228, 601, 662, 769],
  MO: [314, 417, 557, 573, 636, 660, 816, 975],
  MT: [406],
  NE: [308, 402, 531],
  NV: [702, 725, 775],
  NH: [603],
  NJ: [201, 551, 609, 640, 732, 848, 856, 862, 908, 973],
  NM: [505, 575],
  NY: [212, 315, 332, 347, 516, 518, 585, 607, 624, 631, 646, 680, 716, 718, 838, 845, 914, 917, 929, 934],
  NC: [252, 336, 472, 704, 743, 828, 910, 919, 980, 984],
  ND: [701],
  OH: [216, 220, 234, 283, 326, 330, 380, 419, 436, 440, 513, 567, 614, 740, 937],
  OK: [405, 539, 572, 580, 918],
  OR: [458, 503, 541, 971],
  PA: [215, 223, 267, 272, 412, 445, 484, 570, 582, 610, 717, 724, 814, 835, 878],
  RI: [401],
  SC: [803, 839, 843, 854, 864],
  SD: [605],
  TN: [423, 615, 629, 731, 865, 901, 931],
  TX: [210, 214, 254, 281, 325, 346, 361, 409, 430, 432, 469, 512, 682, 713, 726, 737, 806, 817, 830, 832, 903, 915, 936, 940, 945, 956, 972, 979],
  UT: [385, 435, 801],
  VT: [802],
  VA: [276, 434, 540, 571, 686, 703, 757, 804, 826, 948],
  WA: [206, 253, 360, 425, 509, 564],
  WV: [304, 681],
  WI: [262, 274, 353, 414, 534, 608, 715, 920],
  WY: [307],
  PR: [787, 939],
};

// In a state split across zones, most area codes sit in one of them. Those
// listed here are narrowed; any other code in a split state keeps both.
const NPA_ZONES: Record<number, string[]> = {
  // Florida: only the panhandle's 850 reaches Central.
  239: [ET], 305: [ET], 321: [ET], 324: [ET], 352: [ET], 386: [ET], 407: [ET], 448: [ET, CT],
  561: [ET], 645: [ET], 656: [ET], 689: [ET], 727: [ET], 754: [ET], 772: [ET], 786: [ET],
  813: [ET], 850: [ET, CT], 863: [ET], 904: [ET], 941: [ET], 954: [ET],
  // Tennessee: east is Eastern, middle and west Central.
  423: [ET], 865: [ET], 615: [CT], 629: [CT], 731: [CT], 901: [CT],
  // Kentucky: west is Central.
  502: [ET], 606: [ET], 859: [ET], 270: [CT], 364: [CT],
  // Indiana: the northwest corner (219) is Central.
  219: [CT], 260: [ET], 317: [ET], 463: [ET], 574: [ET], 765: [ET], 930: [ET],
  // Michigan: only the Upper Peninsula's 906 reaches Central.
  231: [ET], 248: [ET], 269: [ET], 313: [ET], 517: [ET], 586: [ET], 616: [ET], 679: [ET],
  734: [ET], 810: [ET], 947: [ET], 989: [ET],
  // Texas: El Paso (915) is Mountain.
  915: [MT],
  // Nebraska and Kansas: the eastern codes are Central only.
  402: [CT], 531: [CT], 316: [CT], 913: [CT],
  // Oregon: Portland and the valley are Pacific only.
  503: [PT], 971: [PT],
};

const ZONES_BY_NPA = new Map<number, string[]>();
for (const [state, codes] of Object.entries(NPA_BY_STATE)) {
  for (const code of codes) ZONES_BY_NPA.set(code, NPA_ZONES[code] || STATE_ZONES[state]);
}

/** The zones an area code points to, or [] when the code is unknown. */
export function zonesForNumber(phone: string | null | undefined): string[] {
  const digits = String(phone || '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (ten.length !== 10) return [];
  return ZONES_BY_NPA.get(Number(ten.slice(0, 3))) || [];
}

/** The zones an address points to, or [] when the state is unknown. */
export function zonesForAddress(state: string | null | undefined, zip?: string | null): string[] {
  const st = String(state || '').trim().toUpperCase();
  if (st === 'FL') {
    const zip3 = String(zip || '').trim().slice(0, 3);
    if (/^\d{3}$/.test(zip3)) return FL_CENTRAL_ZIP3.has(zip3) ? [CT] : [ET];
  }
  return STATE_ZONES[st] || [];
}

/**
 * Every zone the person may be in. An address and a number that disagree
 * both count. Nothing known means every mainland zone.
 */
export function recipientZones(signals: { state?: string | null; zip?: string | null; phone?: string | null }): string[] {
  const zones = new Set([...zonesForAddress(signals.state, signals.zip), ...zonesForNumber(signals.phone)]);
  return zones.size ? Array.from(zones) : [...MAINLAND_ZONES];
}

/**
 * The house hours narrowed by a step's own window ("09:00" to "18:00").
 * A step can only narrow them. A step window that does not overlap the
 * house hours at all is ignored rather than allowed to send at night.
 */
export function effectiveWindow(stepStart?: string | null, stepEnd?: string | null, base: SendWindow = SEND_HOURS): SendWindow {
  const parse = (v?: string | null): number | null => {
    const m = String(v || '').match(/^(\d{1,2}):(\d{2})/);
    if (!m) return null;
    const mins = Number(m[1]) * 60 + Number(m[2]);
    return mins >= 0 && mins <= 24 * 60 ? mins : null;
  };
  const s = parse(stepStart);
  const e = parse(stepEnd);
  if (s === null || e === null || e <= s) return base;
  const start = Math.max(base.start, s);
  const end = Math.min(base.end, e);
  return end > start ? { start, end } : base;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
    formatters.set(zone, f);
  }
  return f;
}

/** Minutes after local midnight in `zone` at `at`. */
export function localMinutes(at: Date, zone: string): number {
  let h = 0;
  let m = 0;
  for (const p of formatter(zone).formatToParts(at)) {
    if (p.type === 'hour') h = Number(p.value) % 24;
    if (p.type === 'minute') m = Number(p.value);
  }
  return h * 60 + m;
}

function inWindow(minutes: number, window: SendWindow): boolean {
  return minutes >= window.start && minutes < window.end;
}

export function isAllowed(at: Date, zones: string[], window: SendWindow = SEND_HOURS): boolean {
  return zones.every((z) => inWindow(localMinutes(at, z), window));
}

/**
 * The earliest moment at or after `at` that is inside the window in every
 * zone. A narrow step window may not fit zones far apart (a 9 to noon step
 * for somebody with a Hawaii number and a Florida address); then the house
 * hours are used instead. If even those cannot hold everywhere, the
 * easternmost zone is dropped first, so the answer is never before 9 AM
 * where the person most likely is furthest west.
 */
export function nextAllowed(at: Date, zones: string[], window: SendWindow = SEND_HOURS): Date {
  const all = zones.length ? zones : [...MAINLAND_ZONES];
  const found = searchAllowed(at, all, window) || searchAllowed(at, all, SEND_HOURS);
  if (found) return found;
  // Eastern first: the largest offset from UTC.
  const utc = at.getUTCHours() * 60 + at.getUTCMinutes();
  const offset = (z: string) => ((localMinutes(at, z) - utc + 2160) % 1440) - 720;
  let list = [...all].sort((a, b) => offset(b) - offset(a));
  while (list.length > 1) {
    list = list.slice(1);
    const next = searchAllowed(at, list, SEND_HOURS);
    if (next) return next;
  }
  return searchAllowed(at, list, SEND_HOURS) || at;
}

function searchAllowed(at: Date, zones: string[], window: SendWindow): Date | null {
  let t = new Date(Math.ceil(at.getTime() / 60_000) * 60_000);
  const limit = at.getTime() + 3 * 24 * 60 * 60_000;
  for (let i = 0; i < 50 && t.getTime() <= limit; i++) {
    let jump = 0;
    for (const z of zones) {
      const m = localMinutes(t, z);
      if (m < window.start) jump = Math.max(jump, window.start - m);
      else if (m >= window.end) jump = Math.max(jump, 24 * 60 - m + window.start);
    }
    if (jump === 0) {
      // A jump measured on the wall clock overshoots by the hour the clocks
      // skip on a spring-forward night. Step back while still allowed.
      let back = new Date(t.getTime() - 60 * 60_000);
      while (back.getTime() >= at.getTime() && zones.every((z) => inWindow(localMinutes(back, z), window))) {
        t = back;
        back = new Date(t.getTime() - 60 * 60_000);
      }
      return t;
    }
    t = new Date(t.getTime() + jump * 60_000);
  }
  return null;
}

/**
 * A steady spread of up to an hour, from an id, for sends held overnight so
 * they do not all go at 9:00. Deterministic, so a retry lands in the same slot.
 */
export function spreadMinutes(id: string, span = 60): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % span;
}

/**
 * When a send planned for `at` may go: `at` itself when allowed, else the
 * next allowed moment plus the spread (kept inside the window).
 */
export function sendTimeFor(at: Date, zones: string[], window: SendWindow = SEND_HOURS, spreadId?: string): Date {
  if (isAllowed(at, zones, window)) return at;
  const open = nextAllowed(at, zones, window);
  if (!spreadId) return open;
  const spread = new Date(open.getTime() + spreadMinutes(spreadId) * 60_000);
  return isAllowed(spread, zones, window) ? spread : open;
}
