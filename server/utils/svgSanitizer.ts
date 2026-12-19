/**
 * Deterministic SVG sanitizer preventing stored XSS in uploaded/embedded CAD/layout SVGs.
 * Strips scriptable elements, event handler attributes, dangerous URI schemes, and external resource imports.
 */
export function sanitizeSvgContent(rawSvg: string): string {
  if (!rawSvg || typeof rawSvg !== 'string') return '';

  let sanitized = rawSvg;

  // Remove XML processing instructions / DOCTYPE entities (prevents XXE & entity expansion)
  sanitized = sanitized.replace(/<!DOCTYPE[\s\S]*?>/gi, '');
  sanitized = sanitized.replace(/<!ENTITY[\s\S]*?>/gi, '');

  // Strip dangerous paired elements and their inner payloads
  const dangerousTags = [
    'script',
    'foreignObject',
    'iframe',
    'object',
    'embed',
    'applet',
    'meta',
    'link',
    'base',
    'audio',
    'video',
    'animate',
    'set',
  ];
  for (const tag of dangerousTags) {
    const pairedRe = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi');
    const selfClosingRe = new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi');
    sanitized = sanitized.replace(pairedRe, '').replace(selfClosingRe, '');
  }

  // Sanitize inline <style> blocks against CSS expression() / @import / javascript: / behavior:
  sanitized = sanitized.replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, (_m, css: string) => {
    const cleanCss = String(css || '')
      .replace(/@import[^;]*;?/gi, '')
      .replace(/expression\s*\(/gi, 'blocked(')
      .replace(/javascript\s*:/gi, 'blocked:')
      .replace(/vbscript\s*:/gi, 'blocked:')
      .replace(/url\s*\(\s*['"]?\s*(?:https?:|javascript:|data:text\/html)/gi, 'url(blocked:');
    return `<style>${cleanCss}</style>`;
  });

  // Remove inline event handlers: onload="...", onclick='...', onmouseover=...
  sanitized = sanitized.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Neutralize javascript:, vbscript:, data:text/html, and external href/xlink:href URLs
  sanitized = sanitized.replace(
    /\s+(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (match, dq, sq, bare) => {
      const val = String(dq ?? sq ?? bare ?? '').trim();
      // Only allow internal fragment references (#id) inside SVGs
      if (val.startsWith('#')) {
        return match;
      }
      return '';
    }
  );

  // Strip remaining javascript:/vbscript:/data:text/html in any attribute value
  sanitized = sanitized.replace(
    /=\s*(?:"[^"]*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'[^']*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*')/gi,
    '=""'
  );

  return sanitized.trim();
}
