/** The file every release publishes last. The server and the desktop updater read this same address. */
export const UPDATE_MANIFEST_URL = 'https://github.com/arolariu/software-factory/releases/latest/download/latest.json';

/** Where a release's page lives, once `v<version>` is added. */
export const RELEASE_URL_BASE = 'https://github.com/arolariu/software-factory/releases/tag/';

/** How an installation is updated: the desktop app by itself, a web checkout by a command, a container by a new image. */
export const UPDATE_KINDS = ['desktop', 'web', 'container'] as const;

/** One of {@link UPDATE_KINDS}. */
export type UpdateKind = (typeof UPDATE_KINDS)[number];
