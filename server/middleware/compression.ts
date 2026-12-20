import type { NextFunction, Request, Response } from 'express';
import zlib from 'zlib';

const COMPRESSIBLE_CONTENT_TYPE =
  /^(text\/|application\/(json|javascript|ecmascript|xml|xhtml\+xml|x-javascript|vnd\.api\+json)|image\/svg\+xml)/i;

const MIN_COMPRESS_BYTES = 1024;

/**
 * Native Node.js zlib HTTP compression middleware (Brotli preferred, Gzip fallback).
 * Zero external dependencies. Safe for streaming, binary downloads, SSE, and small payloads.
 */
export function createCompressionMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'HEAD' || req.method === 'OPTIONS') {
      return next();
    }
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    const encoding: 'br' | 'gzip' | null = /\bbr\b/i.test(acceptEncoding)
      ? 'br'
      : /\bgzip\b/i.test(acceptEncoding)
        ? 'gzip'
        : null;

    if (!encoding) {
      return next();
    }

    const originalEnd = res.end.bind(res);
    const originalWrite = res.write.bind(res);
    const chunks: Buffer[] = [];
    let bypassed = false;

    const shouldBypass = (): boolean => {
      if (res.headersSent) return true;
      if (res.statusCode === 204 || res.statusCode === 304) return true;
      if (res.getHeader('Content-Encoding')) return true;
      const cc = String(res.getHeader('Cache-Control') || '');
      if (cc.includes('no-transform')) return true;
      const ct = String(res.getHeader('Content-Type') || '');
      if (!ct || !COMPRESSIBLE_CONTENT_TYPE.test(ct)) return true;
      return false;
    };

    (res as any).write = (chunk: any, encOrCb?: any, cb?: any): boolean => {
      if (bypassed) {
        return originalWrite(chunk, encOrCb, cb);
      }
      if (chunk !== undefined && chunk !== null) {
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(String(chunk), typeof encOrCb === 'string' ? (encOrCb as BufferEncoding) : 'utf8');
        chunks.push(buf);
      }
      const callback = typeof encOrCb === 'function' ? encOrCb : cb;
      if (typeof callback === 'function') callback();
      return true;
    };

    (res as any).end = (chunk?: any, encOrCb?: any, cb?: any): Response => {
      if (bypassed) {
        return originalEnd(chunk, encOrCb, cb);
      }
      if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(String(chunk), typeof encOrCb === 'string' ? (encOrCb as BufferEncoding) : 'utf8');
        chunks.push(buf);
      }
      const callback = typeof chunk === 'function' ? chunk : typeof encOrCb === 'function' ? encOrCb : cb;
      const body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);

      if (body.length < MIN_COMPRESS_BYTES || shouldBypass()) {
        bypassed = true;
        return originalEnd(body, callback);
      }

      try {
        const compressed =
          encoding === 'br'
            ? zlib.brotliCompressSync(body, {
                params: {
                  [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
                },
              })
            : zlib.gzipSync(body, { level: 6 });

        // Only send compressed payload if it actually shrinks the response
        if (compressed.length >= body.length) {
          bypassed = true;
          return originalEnd(body, callback);
        }

        res.setHeader('Content-Encoding', encoding);
        res.setHeader('Content-Length', String(compressed.length));
        const existingVary = String(res.getHeader('Vary') || '');
        if (!existingVary) {
          res.setHeader('Vary', 'Accept-Encoding');
        } else if (!/\baccept-encoding\b/i.test(existingVary)) {
          res.setHeader('Vary', `${existingVary}, Accept-Encoding`);
        }
        res.removeHeader('ETag');
        bypassed = true;
        return originalEnd(compressed, callback);
      } catch {
        bypassed = true;
        return originalEnd(body, callback);
      }
    };

    next();
  };
}
