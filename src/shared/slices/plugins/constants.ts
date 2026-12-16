/** Maximum character length for a plugin slug (`name`). */
export const MAX_PLUGIN_NAME_LENGTH = 64;

/** Maximum character length for optional version notes on plugin saves. */
export const MAX_PLUGIN_NOTE_LENGTH = 500;

/** Maximum character length for a plugin description. */
export const MAX_PLUGIN_DESCRIPTION_LENGTH = 2_000;

/** Anchored regex pattern forbidding NUL bytes in plugin descriptions and notes. */
export const PLUGIN_TEXT_NO_NUL_PATTERN = '^[^\\u0000]*$';

/** Anchored regex pattern matching a lowercase 64-hex-character SHA-256 tree or archive digest. */
export const PLUGIN_SHA256_PATTERN = '^[0-9a-f]{64}$';

/** Maximum `.zip` archive size accepted during plugin archive import (`10 MiB`). */
export const MAX_PLUGIN_ARCHIVE_BYTES = 10_485_760;

/** Maximum unpacked byte total permitted across all files in a plugin version (`25 MiB`). */
export const MAX_PLUGIN_UNPACKED_BYTES = 26_214_400;

/** Maximum number of files permitted in a single plugin version. */
export const MAX_PLUGIN_FILES = 500;

/** Maximum byte size permitted for a single file inside a plugin (`5 MiB`). */
export const MAX_PLUGIN_FILE_BYTES = 5_242_880;

/** Maximum UTF-8 byte length permitted for a relative file path inside a plugin. */
export const MAX_PLUGIN_PATH_BYTES = 200;

/** Maximum slash-separated path segment depth permitted inside a plugin. */
export const MAX_PLUGIN_PATH_SEGMENTS = 16;
