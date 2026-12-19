/**
 * Client-side defense-in-depth SVG sanitizer before rendering stored layout SVGs.
 */
export function sanitizeSvgForRender(rawSvg: string | null | undefined): string {
  if (!rawSvg || typeof rawSvg !== 'string') return '';
  let out = rawSvg;
  out = out.replace(/<!DOCTYPE[\s\S]*?>/gi, '').replace(/<!ENTITY[\s\S]*?>/gi, '');
  const blocked = ['script', 'foreignObject', 'iframe', 'object', 'embed', 'meta', 'link', 'base'];
  for (const tag of blocked) {
    out = out
      .replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), '')
      .replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi'), '');
  }
  out = out.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  out = out.replace(/\s+(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (m, dq, sq, bare) => {
    const val = String(dq ?? sq ?? bare ?? '').trim();
    return val.startsWith('#') ? m : '';
  });
  out = out.replace(
    /=\s*(?:"[^"]*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'[^']*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*')/gi,
    '=""'
  );
  return out;
}
