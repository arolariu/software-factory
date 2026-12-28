import type { InformationStatusDto } from './schemas.js';

type Limit = NonNullable<InformationStatusDto['limit']>;
export class IndexLimit extends Error {
  readonly limit: Limit;
  constructor(limit: Limit) {
    super('LIMIT_EXCEEDED');
    this.limit = limit;
  }
}

export function bound(resource: Limit['resource'], unit: Limit['unit'], actual: number, maximum: number) {
  if (actual > maximum) throw new IndexLimit({ resource, unit, actual, maximum });
}
