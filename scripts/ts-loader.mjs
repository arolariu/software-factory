import { registerHooks } from 'node:module';

function isFromNodeModules(parentURL) {
  if (typeof parentURL !== 'string') return false;
  const normalized = parentURL.replaceAll('\\', '/');
  return normalized.includes('/node_modules/');
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'ERR_MODULE_NOT_FOUND' &&
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        specifier.endsWith('.js') &&
        !isFromNodeModules(context.parentURL)
      ) {
        return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
      }
      throw error;
    }
  },
});
