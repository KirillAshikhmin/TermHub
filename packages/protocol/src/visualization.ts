/** Политика только для статической sandbox-страницы, включая прямое открытие URL.
 * Приложение по-прежнему запрещает inline JS и сторонние скрипты. */
const CDNS = 'https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://esm.sh https://unpkg.com';
const FONTS = 'https://fonts.googleapis.com https://fonts.gstatic.com https://fonts.bunny.net';
export const VISUALIZATION_CSP =
  "default-src 'none'; sandbox allow-scripts; " +
  `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${CDNS} https://persistent.oaistatic.com/plugins/visualize/; ` +
  `style-src 'unsafe-inline' ${CDNS} ${FONTS}; img-src data: blob: ${CDNS}; font-src data: ${CDNS} ${FONTS}; ` +
  "media-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src blob:; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
