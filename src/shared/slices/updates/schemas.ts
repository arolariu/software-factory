import Type, { type Static } from 'typebox';
import { VERSION_PATTERN } from '../../core/constants.js';
import { at, names, nullable, strictObject, urlSchema } from '../../core/schemas.js';
import { UPDATE_KINDS } from './constants.js';

const version = Type.String({ pattern: VERSION_PATTERN.source });

/** What the owner is told about a newer release of the product they are running. */
export const UpdateSchema = strictObject({
  kind: names(...UPDATE_KINDS),
  current: version,
  latest: nullable(version),
  available: Type.Boolean(),
  releaseUrl: nullable(urlSchema),
  command: nullable(Type.String({ minLength: 1 })),
  checkedAt: nullable(at),
});

/** Wire type of {@link UpdateSchema}. */
export type UpdateDto = Static<typeof UpdateSchema>;
