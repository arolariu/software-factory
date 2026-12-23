import regular from '@fontsource/selawik/files/selawik-latin-400-normal.woff2?url';
import semibold from '@fontsource/selawik/files/selawik-latin-600-normal.woff2?url';
import bold from '@fontsource/selawik/files/selawik-latin-700-normal.woff2?url';

// Selawik has Segoe UI's letter widths. Under that name it replaces whatever font the machine has.
for (const [weight, url] of [['400', regular], ['600', semibold], ['700', bold]] as const) {
  document.fonts.add(await new FontFace('Segoe UI', `url(${url})`, { weight }).load());
}
