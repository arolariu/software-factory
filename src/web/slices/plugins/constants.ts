/** Base API endpoint for plugin catalog CRUD operations. */
export const PLUGINS_API_PATH = '/api/settings/plugins';

/** API endpoint for previewing or installing a `.zip` plugin archive. */
export const PLUGINS_IMPORT_ZIP_API_PATH = '/api/settings/plugins/import-zip';

/** Base API endpoint for managing plugin-owned MCP server secrets and tool listings. */
export const MCP_SERVERS_API_PATH = '/api/settings/mcp-servers';

/** Chunk size in bytes used when converting `Uint8Array` buffers into base64 strings. */
export const BASE64_ENCODE_CHUNK_BYTES = 0x8000;

/** User-facing problem messages mapped from top-level API problem codes on plugin actions. */
export const PLUGIN_PROBLEM_MESSAGES: Record<string, string> = {
  AUTH_REQUIRED: 'Signed out. Use Settings to sign in.',
  ACCESS_DENIED: 'Only the instance owner can manage plugins.',
  INVALID_PLUGIN: 'The plugin could not be saved. Fix the reported problems and try again.',
  PLUGIN_NAME_TAKEN: 'A plugin with this name already exists. Choose another name or update the existing plugin.',
  PLUGIN_CHANGED: 'This plugin changed while you were editing. Reload or inspect the latest version before saving.',
  PLUGIN_IN_USE:
    "One of this plugin's MCP servers is still in a default loadout. Remove it there before deleting.",
  SERVER_NAME_TAKEN: "One of this plugin's MCP server names is already used by another server.",
  INVALID_SERVER: 'The MCP secret or server setting is invalid. Fix the problem and try again.',
  SECRET_NOT_READY: 'Set and confirm all required secrets before listing tools.',
};

/** User-facing field-level validation guidance mapped from plugin parser and `.zip` reader codes. */
export const PLUGIN_FIELD_MESSAGES: Record<string, string> = {
  NAME_INVALID: 'Use lowercase letters, digits, and single hyphens (max 64 characters).',
  FILES_EMPTY: 'Add at least one file to the plugin.',
  TOO_MANY_FILES: 'Too many files in this plugin (maximum 500).',
  TOO_LARGE: 'Archive or unpacked files exceed size limits (10 MiB archive, 25 MiB unpacked, 5 MiB per file).',
  UNSAFE_PATH: 'File paths must be relative, valid UTF-8, without "..", backslashes, or leading slashes.',
  NAME_COLLISION: 'Two files share the same path when ignoring case or Unicode normalization.',
  LINK_NOT_ALLOWED: 'Symbolic links are not allowed inside plugin archives.',
  ENCRYPTED_NOT_ALLOWED: 'Encrypted ZIP entries are not supported.',
  COMPRESSION_UNSUPPORTED: 'Only standard Stored or Deflate ZIP compression is supported.',
  CRC_MISMATCH: 'Archive integrity check failed (CRC-32 mismatch).',
  ARCHIVE_INVALID: 'The uploaded file is not a valid .zip archive.',
  JSON_INVALID: 'JSON syntax is invalid.',
  NOT_UTF8: 'Text files must be valid UTF-8 without NUL bytes.',
};
