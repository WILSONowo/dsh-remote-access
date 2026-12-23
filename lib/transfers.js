import { constants } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { DEVICE_ID, SECURE_CHANNEL, reply } from './security.js';
const MIB = 1024 * 1024;
export const MAX_UPLOAD = 64 * MIB;
export const MAX_DOWNLOAD = 512 * MIB;
const PREVIEW = 256 * 1024;
export const UPLOAD_ROUTE = '/api/remote-access/files/upload';
export const DELIVERY_ROUTE = '/api/remote-access/files/delivered';
class TransferError extends Error {
    status;
    constructor(status, code) {
        super(code);
        this.status = status;
    }
}
function validId(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f]/.test(value);
}
async function upload(req, res, signal, service) {
    if (!service?.uploadStream)
        throw new TransferError(501, 'session_upload_unavailable');
    const params = new URL(req.url, 'http://localhost').searchParams;
    const sessionId = params.get('sessionId'), name = params.get('name');
    if (req.headers['content-type']?.split(';')[0] !== 'application/octet-stream' ||
        !validId(sessionId) || !validId(name) || !name.trim() || /[\\/:\x7f]/.test(name) || name === '.' || name === '..') {
        throw new TransferError(400, 'invalid_upload');
    }
    const expected = req.headers['content-length'] === undefined ? null : Number(req.headers['content-length']);
    if (expected !== null && (!Number.isSafeInteger(expected) || expected < 0 || expected > MAX_UPLOAD)) {
        throw new TransferError(413, 'file_too_large');
    }
    let size = 0;
    async function* chunks() {
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            signal.throwIfAborted();
            size += chunk.length;
            if (size > MAX_UPLOAD)
                throw new TransferError(413, 'file_too_large');
            yield chunk;
        }
        signal.throwIfAborted();
        if (expected !== null && size !== expected)
            throw new TransferError(400, 'incomplete_upload');
    }
    const result = await service.uploadStream({ sessionId, name, data: chunks(), signal });
    signal.throwIfAborted();
    if (!validId(result?.receiptId) || size !== result?.file?.bytes || !req.complete) {
        throw new TransferError(502, 'invalid_upload_receipt');
    }
    reply(res, 200, { sessionId, receiptId: result.receiptId, name: result.file.name, bytes: size });
}
async function readPointer(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 4096)
            throw new TransferError(400, 'invalid_record');
        chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!validId(body?.sessionId) || !Number.isSafeInteger(body.seq) || body.seq < 0 ||
        !Number.isSafeInteger(body.index) || body.index < 0 || !['info', 'preview', 'download'].includes(body.mode) ||
        Object.keys(body).some(k => !['sessionId', 'seq', 'index', 'mode', 'version'].includes(k))) {
        throw new TransferError(400, 'invalid_record');
    }
    return body;
}
function below(root, target) {
    const rel = relative(root, target);
    return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}
/** Resolve only a host declaration. Never pass a path supplied by a phone or Markdown to fs. */
async function openPresented(cwd, path) {
    const denied = () => new TransferError(403, 'outside_workspace');
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || typeof path !== 'string' ||
        !path.trim() || /[\x00-\x1f]/.test(path) || /^[\\/]{2}/.test(path) || /^[\\/]{2}/.test(cwd))
        throw denied();
    const root = resolve(cwd), target = resolve(root, path);
    if (!below(root, target))
        throw denied();
    const base = await realpath(root);
    let file = base;
    for (const part of relative(root, target).split(sep)) {
        if (!part || part.includes(':') || part === '..')
            throw denied();
        file = resolve(file, part);
        if ((await lstat(file)).isSymbolicLink())
            throw denied();
    }
    const canonical = await realpath(file);
    if (!below(base, canonical))
        throw denied();
    const info = await stat(canonical, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n)
        throw denied();
    const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n || info.dev !== opened.dev || info.ino !== opened.ino ||
            (await realpath(file)) !== canonical)
            throw denied();
        const version = createHash('sha256').update([canonical, opened.dev, opened.ino, opened.size,
            opened.mtimeNs, opened.ctimeNs].join('\n')).digest('hex');
        return { handle, version, name: basename(target), size: Number(opened.size) };
    }
    catch (error) {
        await handle.close();
        throw error;
    }
}
async function deliver(req, res, signal, readRecord) {
    const pointer = await readPointer(req);
    const { cwd, event } = await readRecord(pointer, signal);
    signal.throwIfAborted();
    if (event?.type !== 'deliverables/presented' || event.seq !== pointer.seq ||
        (event.surfaceOp !== undefined && event.surfaceOp !== 'append') ||
        !Number.isSafeInteger(event.data?.turn) || event.data.turn < 1 || !validId(event.data.callId) ||
        !Array.isArray(event.data.files) || !event.data.files[pointer.index]) {
        throw new TransferError(404, 'not_presented');
    }
    const { handle, name, version, size } = await openPresented(cwd, event.data.files[pointer.index].path);
    try {
        signal.throwIfAborted();
        if (pointer.mode === 'info')
            return reply(res, 200, { name, version, size, maxDownload: MAX_DOWNLOAD });
        if (pointer.version !== version)
            throw new TransferError(409, 'file_changed');
        const length = pointer.mode === 'preview' ? Math.min(PREVIEW, size) : size;
        if (length > MAX_DOWNLOAD)
            throw new TransferError(413, 'file_too_large');
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': length,
            'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
        if (length === 0)
            return res.end();
        await pipeline(handle.createReadStream({ start: 0, end: length - 1, highWaterMark: 16384, autoClose: false }), res, { signal });
    }
    finally {
        await handle.close();
    }
}
export function registerTransfers(register, lifetime, uploader, readRecord) {
    for (const path of [UPLOAD_ROUTE, DELIVERY_ROUTE])
        register({
            kind: 'exact', path, handler: async (req, res) => {
                if (!req[SECURE_CHANNEL] || !req[DEVICE_ID])
                    return reply(res, 401, { error: 'device_token_required' });
                if (req.method !== 'POST')
                    return reply(res, 405, { error: 'method_not_allowed' });
                res.setHeader('Cache-Control', 'no-store');
                const control = new AbortController();
                const signal = AbortSignal.any([lifetime, control.signal]);
                const stop = () => control.abort();
                res.once('close', stop);
                req.once('aborted', stop);
                try {
                    if (path === UPLOAD_ROUTE)
                        await upload(req, res, signal, uploader());
                    else
                        await deliver(req, res, signal, readRecord);
                }
                catch (error) {
                    if (res.headersSent || signal.aborted) {
                        res.destroy();
                        return;
                    }
                    if (error instanceof TransferError)
                        reply(res, error.status, { error: error.message });
                    else if (error instanceof SyntaxError)
                        reply(res, 400, { error: 'invalid_record' });
                    else
                        reply(res, path === UPLOAD_ROUTE ? 422 : 404, { error: 'transfer_unavailable' });
                }
                finally {
                    req.removeListener('aborted', stop);
                    res.removeListener('close', stop);
                }
            },
        });
}
