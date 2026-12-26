/** Whether `candidate` is a higher version than `current`. Both are `x.y.z`; the parts are compared as numbers. */
export function isNewer(candidate: string, current: string): boolean {
  const a = candidate.split('.').map(BigInt);
  const b = current.split('.').map(BigInt);
  for (let index = 0; index < 3; index += 1) {
    if (a[index]! !== b[index]!) return a[index]! > b[index]!;
  }
  return false;
}
