// Fast save and load of a running 6502.ts machine.
//
// 6502.ts has no way to save its state. This module makes one without naming
// any of its private fields: it walks every object reachable from the board
// and records each one's own values, then puts them back into the same
// objects. The objects themselves stay in place, so the links between them
// (and the functions that hold on to them) stay right.
//
// The limit: a value held only inside a closure cannot be seen from outside.
// The tests compare a fast load against a full replay from power-on, which is
// always exact, to show that nothing that matters is missed.

type Plain = Record<string, unknown>;

interface ObjectRecord {
  target: Plain | unknown[];
  keys: string[] | null;
  values: unknown[];
}

interface BytesRecord {
  target: ArrayLike<number> & { set(a: ArrayLike<number>): void };
  data: ArrayLike<number>;
}

export interface FastState {
  objects: ObjectRecord[];
  bytes: BytesRecord[];
}

/**
 * Saves and restores one board. Records that did not change since the last
 * save are shared between states, so ROM is stored once, not once per save.
 */
export class FastStateStore {
  private lastObjects = new WeakMap<object, ObjectRecord>();
  private lastBytes = new WeakMap<object, BytesRecord>();

  /** `isPicture` picks out the picture buffers, which are large and which the machine only writes. */
  constructor(
    private root: object,
    private isPicture: (value: object) => boolean,
  ) {}

  /** Picture buffers are left out unless `keepPictures` is set. */
  save(keepPictures = false): FastState {
    const objects: ObjectRecord[] = [];
    const bytes: BytesRecord[] = [];
    const seen = new Set<object>([this.root]);
    const queue: object[] = [this.root];

    const visit = (v: unknown) => {
      if (typeof v !== 'object' || v === null || seen.has(v)) return;
      seen.add(v);
      queue.push(v);
    };

    for (let q = 0; q < queue.length; q++) {
      const obj = queue[q];
      if (!keepPictures && this.isPicture(obj)) continue;
      if (ArrayBuffer.isView(obj)) {
        bytes.push(this.bytesRecord(obj as unknown as BytesRecord['target'] & object));
        continue;
      }
      if (obj instanceof Map || obj instanceof Set) {
        throw new Error('fast state: the machine holds a Map or Set, which is not supported');
      }
      const rec = this.objectRecord(obj as Plain | unknown[]);
      objects.push(rec);
      for (const v of rec.values) visit(v);
    }
    return { objects, bytes };
  }

  restore(state: FastState): void {
    for (const rec of state.objects) {
      const { target, keys, values } = rec;
      if (keys === null) {
        const arr = target as unknown[];
        if (arr.length !== values.length) arr.length = values.length;
        for (let i = 0; i < values.length; i++) if (arr[i] !== values[i]) arr[i] = values[i];
      } else {
        const o = target as Plain;
        for (let i = 0; i < keys.length; i++) if (o[keys[i]] !== values[i]) o[keys[i]] = values[i];
      }
    }
    for (const rec of state.bytes) rec.target.set(rec.data);
  }

  private objectRecord(obj: Plain | unknown[]): ObjectRecord {
    const last = this.lastObjects.get(obj);
    const keys = Array.isArray(obj) ? null : Object.keys(obj);
    const values = keys === null ? (obj as unknown[]).slice() : keys.map((k) => (obj as Plain)[k]);
    if (last && last.values.length === values.length && sameKeys(last.keys, keys) && values.every((v, i) => v === last.values[i])) {
      return last;
    }
    const rec = { target: obj, keys, values };
    this.lastObjects.set(obj, rec);
    return rec;
  }

  private bytesRecord(arr: BytesRecord['target'] & object): BytesRecord {
    const last = this.lastBytes.get(arr);
    if (last) {
      let same = true;
      for (let i = 0; i < arr.length && same; i++) if (arr[i] !== last.data[i]) same = false;
      if (same) return last;
    }
    const rec = { target: arr, data: (arr as unknown as Uint8Array).slice() };
    this.lastBytes.set(arr, rec);
    return rec;
  }
}

function sameKeys(a: string[] | null, b: string[] | null): boolean {
  if (a === null || b === null) return a === b;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return a.length === b.length;
}
