// Keep the existing JSON array format on every write, including shard migration.
export class PackedVector extends Float32Array {
  toJSON(): number[] {
    const values = new Array<number>(this.length);
    for (let i = 0; i < this.length; i++) values[i] = this[i];
    return values;
  }
}

// Check precision during validation, not in a second pass over every shard.
export function checkedVector(vector: number[], compact: boolean): number[] | PackedVector | null {
  let packable = compact === true && vector.length >= 128;
  for (let i = 0; i < vector.length; i++) {
    const value = vector[i];
    if (!Number.isFinite(value)) return null;
    if (packable && Math.fround(value) !== value) packable = false;
  }
  return packable ? new PackedVector(vector) : vector;
}
