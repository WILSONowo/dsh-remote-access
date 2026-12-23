export declare const MAX_UPLOAD: number;
export declare const MAX_DOWNLOAD: number;
export declare const UPLOAD_ROUTE = "/api/remote-access/files/upload";
export declare const DELIVERY_ROUTE = "/api/remote-access/files/delivered";
interface FileService {
    uploadStream(request: {
        sessionId: string;
        data: AsyncIterable<Uint8Array>;
        name: string;
        signal: AbortSignal;
    }): Promise<{
        receiptId: string;
        file: {
            name: string;
            bytes: number;
        };
    }>;
}
type RecordPointer = {
    sessionId: string;
    seq: number;
    index: number;
};
type ReadRecord = (pointer: RecordPointer, signal: AbortSignal) => Promise<{
    cwd: string;
    event: any;
}>;
export declare function registerTransfers(register: (route: any) => void, lifetime: AbortSignal, uploader: () => FileService | undefined, readRecord: ReadRecord): void;
export {};
